import { readPortfolioRetirementWithdrawals } from './duskPortfolioRetirement';
import { BorshCoder } from '@coral-xyz/anchor';
import { AccountInfo, PublicKey, SystemProgram } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_2022_PROGRAM_ID, unpackAccount } from '@solana/spl-token';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PoolClient } from 'pg';
import pool from '../config/database';
import { canonicalJson, loadPinnedProtocol, sha256 } from '../config/duskProtocol';
import type { DuskPinnedProtocol } from '../config/duskProtocol';
import { checkedPortfolioHistoryRevisions,portfolioHistoryRevisions,portfolioRevisionIdentity } from './duskPortfolioHistoryRevisions';
import { captureMarketCatalogEvidence,storeMarketCatalogEvidence,validateMarketCatalogEvidence,verifyEmptyCatalogStored,assertMarketCatalogConsistency } from './duskEmptyPortfolio';
import type { EmptyMarketEvidence } from './duskEmptyPortfolio';
import { deploymentEnvelope } from './duskDeploymentService';
import { captureMarketSimulation, duskRawIdl, MarketSimulationSnapshot, SnapshotAccount } from './duskMarketSimulation';
import { nativeFields, nativeKey, PortfolioKind, projectPortfolioComponent, totalPortfolioComponents } from './duskPortfolioMath';
import { parsePriceReferences, priceMarketBindings } from './duskPriceMath';
import { readStreamCursor } from './duskHistoryCoverage';
import { readProviderPriceObservations, DisplayPriceObservation } from './duskDisplayPrices';
import { assertRetiredHlpCohort, hlpCohortAddress } from './duskHlpCohort';
import { readPortfolioIncomeItems,incomeAddresses,projectPortfolioIncome } from './duskPortfolioIncome';
import type { PortfolioIncomeItem,PortfolioIncomeEvidence,PortfolioIncomeProjection } from './duskPortfolioIncome';

const identity = () => {
  const pin = loadPinnedProtocol();
  return [pin.cluster,pin.dusk.programId,pin.dusk.idlCanonicalSha256,pin.revision];
};
export interface PortfolioCatalogItem { address: string; market: string; owner: string; kind: PortfolioKind; sourceSlot: number; lpMint?: string }
interface PortfolioMarketSnapshot extends MarketSimulationSnapshot { hlpCohorts?: MarketSimulationSnapshot['accounts']; juniorCohorts?: MarketSimulationSnapshot['accounts']; displayPriceObservations?: DisplayPriceObservation[]; incomeEvidence?:PortfolioIncomeEvidence }
interface PortfolioCandidateIdentity { cluster: string; programId: string; idlHash: string; protocolRevision: string }
/** Archived events supply addresses only. Current-bank accounts decide their state and value. */
export interface PortfolioCatalog {
  basis: 'streamed-events.v1' | 'streamed-event-candidates.v2' | 'rpc-empty-markets.v1'; throughSlot: number; streamTime: string; sourceFloor: number;
  markets: string[]; items: PortfolioCatalogItem[]; knownOwners: string[];
  incomeItems?:PortfolioIncomeItem[];
  candidateIdentities?: PortfolioCandidateIdentity[];
}
export interface PortfolioCaptureSource {
  schemaVersion: 'dusk-portfolio-capture.v2'|'dusk-portfolio-capture.v3'|'dusk-portfolio-capture.v4'; catalog: PortfolioCatalog; groups: PortfolioMarketSnapshot[];
  references: unknown; observedAt: string; deploymentIdentitySha256: string; maxCatalogAgeSeconds: number;
  emptyCatalog?:{observationId:string;evidence:EmptyMarketEvidence};
}
const checkedSlot = (value: number) => {
  if (!Number.isSafeInteger(value) || value<0) throw new Error('Invalid portfolio source slot');
  return value;
};
const sourceHash = (source: PortfolioCaptureSource) => {
  const { observedAt: _observedAt,groups,...durable } = source;
  return sha256(canonicalJson([identity(),{ ...durable,groups: groups.map(({ observedAt: _time,...group }) => group) }]));
};
function coordinates(source: PortfolioCaptureSource) {
  if(source.schemaVersion==='dusk-portfolio-capture.v4'){
    const proof=source.emptyCatalog;
    if(!proof||!/^[1-9]\d*$/.test(proof.observationId))throw new Error('Missing empty-catalog observation');
    validateMarketCatalogEvidence(proof.evidence);
    if(source.catalog.knownOwners.length>100000||proof.evidence.markets.length||source.groups.length||source.catalog.markets.length||source.catalog.items.length
      ||(source.catalog.incomeItems??[]).length||source.deploymentIdentitySha256!==proof.evidence.deploymentIdentitySha256
      ||source.catalog.sourceFloor!==proof.evidence.slot||source.catalog.streamTime!==proof.evidence.observedAt
      ||Date.parse(source.observedAt)<Date.parse(proof.evidence.observedAt))throw new Error('Portfolio source is not a verified empty market catalog');
    return {minSlot:proof.evidence.slot,maxSlot:proof.evidence.slot,captureTime:proof.evidence.blockTime};
  }
  if(source.emptyCatalog||source.catalog.basis==='rpc-empty-markets.v1')throw new Error('Empty catalog evidence requires capture v4');
  if (!source.groups.length || source.groups.length>5000) throw new Error('Invalid bounded portfolio market groups');
  const slots = source.groups.map((group) => checkedSlot(group.slot));
  const times = source.groups.map((group) => Date.parse(group.blockTime));
  if (times.some((time) => !Number.isFinite(time)) || !Number.isFinite(Date.parse(source.observedAt))) throw new Error('Invalid portfolio capture time');
  return { minSlot: Math.min(...slots),maxSlot: Math.max(...slots),captureTime: new Date(Math.max(...times)).toISOString() };
}

/** Current-release discovery only; retired devnet events are not candidates for
 * the current account decoder. LP holders use canonical Token-2022 accounts. */
export async function readPortfolioCatalog(client: PoolClient,allowEmpty=false,revisions:readonly DuskPinnedProtocol[]=portfolioHistoryRevisions()): Promise<PortfolioCatalog> {
  const active = identity(),stream = await readStreamCursor(client);
  if (!stream) throw new Error('Portfolio capture needs a started Dusk stream');
  const programFilter = 'cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4';
  const markets = await client.query<{ market: string; idl_hash: string; protocol_revision: string }>(`
    SELECT market,idl_hash,protocol_revision FROM dusk_ingestion.streamed_markets
    WHERE ${programFilter} ORDER BY market,protocol_revision`,active);
  const found = await client.query<{ address: string; market: string; owner: string; kind: PortfolioKind; last_slot: string;
    lp_mint: string | null; idl_hash: string; protocol_revision: string }>(`
    SELECT position AS address,market,owner,'borrow' AS kind,last_slot::text,NULL AS lp_mint,idl_hash,protocol_revision
      FROM dusk_ingestion.streamed_borrow_positions WHERE ${programFilter} AND open
        AND position IS NOT NULL AND owner IS NOT NULL AND market IS NOT NULL
    UNION ALL SELECT position,market,owner,'leverage',last_slot::text,NULL,idl_hash,protocol_revision
      FROM dusk_ingestion.streamed_leverage_positions WHERE ${programFilter} AND open
        AND position IS NOT NULL AND owner IS NOT NULL AND market IS NOT NULL
    -- A closed position still holding a parked payout keeps its account and value.
    UNION ALL SELECT p.position,p.market,p.owner,'leverage',p.last_slot::text,NULL,p.idl_hash,p.protocol_revision
      FROM dusk_ingestion.streamed_parked_payouts p WHERE p.cluster=$1 AND p.program_id=$2 AND p.idl_hash=$3 AND p.protocol_revision=$4
        AND p.position IS NOT NULL AND p.owner IS NOT NULL AND p.market IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM dusk_ingestion.streamed_leverage_positions l WHERE l.cluster=p.cluster
          AND l.program_id=p.program_id AND l.idl_hash=p.idl_hash AND l.protocol_revision=p.protocol_revision
          AND l.position=p.position AND l.open)
    UNION ALL SELECT NULL,market,owner,kind,last_slot::text,lp_mint,idl_hash,protocol_revision
      FROM dusk_ingestion.streamed_lp_balances WHERE ${programFilter} AND amount>0
        AND lp_mint IS NOT NULL AND owner IS NOT NULL AND market IS NOT NULL`,active);
  const selectedMarkets = new Set([
    ...markets.rows.filter((row) => row.idl_hash === active[2] && row.protocol_revision === active[3]).map((row) => row.market),
    ...found.rows.map((row) => row.market),
  ]);
  if (!selectedMarkets.size&&!allowEmpty) throw new Error('Portfolio capture has no discovered markets');
  const marketAddresses = [...selectedMarkets].map(nativeKey).sort();
  const marketCandidates = markets.rows.filter((row) => selectedMarkets.has(row.market));
  if (new Set(marketCandidates.map((row) => row.market)).size !== selectedMarkets.size)
    throw new Error('Position catalog has a market without a creation event');
  const candidateIdentities = new Map<string,PortfolioCandidateIdentity>();
  for (const row of [...marketCandidates,...found.rows]) {
    const key = `${row.idl_hash}:${row.protocol_revision}`;
    candidateIdentities.set(key,{ cluster: active[0],programId: active[1],idlHash: row.idl_hash,protocolRevision: row.protocol_revision });
  }
  const activeCandidate = { cluster: active[0],programId: active[1],idlHash: active[2],protocolRevision: active[3] };
  candidateIdentities.set(`${active[2]}:${active[3]}`,activeCandidate);
  const candidates = [...candidateIdentities.values()].sort((a,b) => a.protocolRevision.localeCompare(b.protocolRevision) || a.idlHash.localeCompare(b.idlHash));
  const itemsByAddress = new Map<string,PortfolioCatalogItem>();
  for (const row of found.rows) {
    if (!selectedMarkets.has(row.market)) throw new Error('Position catalog is incomplete');
    const owner = nativeKey(row.owner);
    const address = row.lp_mint === null ? nativeKey(row.address)
      : getAssociatedTokenAddressSync(new PublicKey(row.lp_mint),new PublicKey(owner),true,TOKEN_2022_PROGRAM_ID).toBase58();
    const item = { address,owner,market: row.market,kind: row.kind,sourceSlot: checkedSlot(Number(row.last_slot)),
      ...(row.lp_mint === null ? {} : { lpMint: row.lp_mint }) };
    const previous = itemsByAddress.get(address);
    if (previous && (previous.market !== item.market || previous.kind !== item.kind))
      throw new Error('Archived portfolio candidate has conflicting market or kind');
    if (!previous || item.sourceSlot>previous.sourceSlot) itemsByAddress.set(address,item);
  }
  const items = [...itemsByAddress.values()];
  // Preserve previous owners after closure, a full withdrawal or a transfer.
  const pastOwners = await client.query<{ owner: string }>(`
    SELECT owner FROM dusk_ingestion.portfolio_checkpoints WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4
    UNION SELECT owner FROM dusk_ingestion.streamed_borrow_positions WHERE ${programFilter} AND owner IS NOT NULL
    UNION SELECT owner FROM dusk_ingestion.streamed_leverage_positions WHERE ${programFilter} AND owner IS NOT NULL
    UNION SELECT owner FROM dusk_ingestion.streamed_lp_balances WHERE ${programFilter} AND owner IS NOT NULL`,active);
  const incomeItems=await readPortfolioIncomeItems(client);
  // A permissionless replacement market may exist before the first empty
  // capture. Preserve approved archived wallet addresses in that case too;
  // all position discovery/decoding still belongs to the current identity.
  const history=checkedPortfolioHistoryRevisions(loadPinnedProtocol(),revisions);
  const archivedOwners=history.length>1?await readEmptyPortfolioOwners(client,history):[];
  const knownOwners = [...new Set([...found.rows.map((row) => nativeKey(row.owner)),...pastOwners.rows.map((row) => nativeKey(row.owner)),...incomeItems.map(item=>item.owner),...archivedOwners])].sort();
  if (items.length>100000 || knownOwners.length>100000) throw new Error('Portfolio catalog exceeds the bounded capture capacity');
  const throughSlot = checkedSlot(Number(stream.throughSlot));
  const hasArchivedCandidates = candidates.some((candidate) => candidate.idlHash !== active[2] || candidate.protocolRevision !== active[3]);
  return { basis: hasArchivedCandidates ? 'streamed-event-candidates.v2' : 'streamed-events.v1',
    ...(hasArchivedCandidates ? { candidateIdentities: candidates } : {}),
    throughSlot,streamTime: stream.time.toISOString(),sourceFloor: throughSlot,
    markets: marketAddresses,items: items.sort((a,b) => a.address.localeCompare(b.address)),knownOwners,incomeItems };
}

/** Verified historical identities supply wallet addresses only. Current-bank
 * captures or a full absence proof determine value; old balances are never decoded or relabeled. */
export async function readEmptyPortfolioOwners(client:PoolClient,revisions:readonly DuskPinnedProtocol[]=portfolioHistoryRevisions()):Promise<string[]>{
  const pins=checkedPortfolioHistoryRevisions(loadPinnedProtocol(),revisions),values:unknown[]=[];
  const filter=pins.map(pin=>portfolioRevisionFilter(pin,values)).join(' OR ');
  const owners=await client.query<{owner:string}>(`SELECT DISTINCT owner FROM (
    SELECT cluster,program_id,idl_hash,protocol_revision,owner FROM dusk_ingestion.portfolio_checkpoints
    UNION ALL SELECT cluster,program_id,idl_hash,protocol_revision,owner FROM dusk_ingestion.streamed_borrow_positions
    UNION ALL SELECT cluster,program_id,idl_hash,protocol_revision,owner FROM dusk_ingestion.streamed_leverage_positions
    UNION ALL SELECT cluster,program_id,idl_hash,protocol_revision,owner FROM dusk_ingestion.streamed_lp_balances
    ) candidates WHERE (${filter}) AND owner IS NOT NULL ORDER BY owner LIMIT 100001`,values);
  if(owners.rows.length>100000)throw new Error('Portfolio owner catalog exceeds bounded capture capacity');
  return owners.rows.map(row=>nativeKey(row.owner));
}

function rawAccount(value: SnapshotAccount,program: string): AccountInfo<Buffer> {
  const data = Buffer.from(value.data,'base64');
  if (value.owner !== program || value.executable || !data.length || data.toString('base64') !== value.data) throw new Error('Invalid portfolio raw account owner/bytes');
  return { owner: new PublicKey(program),executable: false,data,lamports: 0,rentEpoch: 0 };
}

/** Pure replay: saved discovery, account bytes and dated references are the inputs. */
export function projectPortfolioSource(source: PortfolioCaptureSource) {
  const pin = loadPinnedProtocol(),decoder = new BorshCoder(duskRawIdl()),catalog = source.catalog,coords = coordinates(source);
  const catalogAge = Date.parse(source.observedAt)-Date.parse(catalog.streamTime);
  if (!['dusk-portfolio-capture.v2','dusk-portfolio-capture.v3','dusk-portfolio-capture.v4'].includes(source.schemaVersion)
    || !['streamed-events.v1','streamed-event-candidates.v2','rpc-empty-markets.v1'].includes(catalog.basis)
    || (source.schemaVersion==='dusk-portfolio-capture.v4')!==(catalog.basis==='rpc-empty-markets.v1')
    || catalogAge<0
    || !Number.isSafeInteger(source.maxCatalogAgeSeconds) || source.maxCatalogAgeSeconds<1 || source.maxCatalogAgeSeconds>600
    || !Number.isFinite(catalogAge) || catalogAge>source.maxCatalogAgeSeconds*1000
    || catalog.sourceFloor !== checkedSlot(catalog.throughSlot) || coords.minSlot<catalog.sourceFloor)
    throw new Error('Portfolio catalog is stale or has invalid coordinates');
  if (catalog.basis === 'streamed-event-candidates.v2' && (!Array.isArray(catalog.candidateIdentities)
    || !catalog.candidateIdentities.some((candidate) => candidate.cluster === pin.cluster && candidate.programId === pin.dusk.programId
      && candidate.idlHash === pin.dusk.idlCanonicalSha256 && candidate.protocolRevision === pin.revision)
    || catalog.candidateIdentities.some((candidate) => candidate.cluster !== pin.cluster || candidate.programId !== pin.dusk.programId
      || !candidate.idlHash || !candidate.protocolRevision))) throw new Error('Portfolio candidate identity differs');
  parsePriceReferences(source.references,pin);
  const expected = new Map(catalog.items.map((item) => [nativeKey(item.address),item]));
  if (expected.size !== catalog.items.length || new Set(catalog.markets).size !== catalog.markets.length) throw new Error('Duplicate portfolio discovery addresses');
  const seen = new Set<string>(),markets = new Set<string>(),owners = new Map<string,ReturnType<typeof projectPortfolioComponent>[]>();
  const expectedIncome=new Map((catalog.incomeItems??[]).map(item=>[item.address,item]));
  const seenIncome=new Set<string>(),income:PortfolioIncomeProjection={streams:[],unavailable:[]};
  if(source.schemaVersion==='dusk-portfolio-capture.v3'&&(!catalog.incomeItems||expectedIncome.size!==catalog.incomeItems.length))throw new Error('Incomplete portfolio income catalog');
  for (const owner of catalog.knownOwners) owners.set(nativeKey(owner),[]);
  for (const item of catalog.items) {
    if (!catalog.markets.includes(item.market) || item.sourceSlot>catalog.sourceFloor || !owners.has(item.owner)
      || !['borrow','leverage','srlp','junior','base_hlp','quote_hlp'].includes(item.kind)) throw new Error('Portfolio catalog bindings are incomplete');
    checkedSlot(item.sourceSlot);
  }
  const closed: string[] = [],moved: { address: string; previousOwner: string; owner: string }[] = [];
  for (const group of source.groups) {
    const captured = [...group.accounts,...(group.hlpCohorts ?? []),...(group.juniorCohorts ?? []),...(group.incomeEvidence?.accounts??[])];
    if ((group.commitment !== undefined && group.commitment !== 'finalized') || !catalog.markets.includes(group.market) || group.accounts.length>20 || group.deploymentIdentitySha256 !== source.deploymentIdentitySha256
      || captured.length>20
      || group.previewUnavailable !== (group.preview === null) || (group.preview === null ? group.basis !== 'rpc-account' : group.basis !== 'simulation-post-state'))
      throw new Error('Portfolio group identity or state basis differs');
    if (new Set(captured.map((entry) => entry.address)).size !== captured.length)
      throw new Error('Portfolio snapshot duplicates captured accounts');
    markets.add(group.market);
    const market = decoder.accounts.decode('Market',rawAccount(group.marketAccount,pin.dusk.programId).data);
    priceMarketBindings(pin.dusk.programId,group.market,market);
    const preview = group.preview === null ? null : decoder.types.decode('MarketPreview',Buffer.from(group.preview,'base64'));
    if(source.schemaVersion==='dusk-portfolio-capture.v3'){
      if(!group.incomeEvidence)throw new Error('Missing same-bank income evidence');
      for(const item of group.incomeEvidence.items){
        if(seenIncome.has(item.address)||canonicalJson(item)!==canonicalJson(expectedIncome.get(item.address))||!owners.has(item.owner))throw new Error('Portfolio income catalog binding differs');
        seenIncome.add(item.address);
      }
      const projected=projectPortfolioIncome(group,group.incomeEvidence,[...(group.hlpCohorts??[]),...(group.juniorCohorts??[])]);
      income.streams.push(...projected.streams);income.unavailable.push(...projected.unavailable);
    }
    for (const entry of group.accounts) {
      const item = expected.get(entry.address);
      if (!item || seen.has(entry.address) || item.market !== group.market) throw new Error('Portfolio snapshot omits or duplicates its discovery set');
      seen.add(entry.address);
      // Simulation can materialize an absent read-only account as an empty
      // System Program account instead of null. Either form has no remaining
      // protocol/token state. Interpret it during replay so saved evidence and
      // its content hash remain unchanged, including captures made before this fix.
      if (!entry.account || (entry.account.owner === SystemProgram.programId.toBase58()
        && entry.account.executable === false && entry.account.data === '')) {
        closed.push(entry.address); continue;
      }
      let state: unknown;
      let retiredHlp = false,retiredJunior = false;
      if (item.kind === 'borrow' || item.kind === 'leverage') {
        state = decoder.accounts.decode(item.kind === 'borrow' ? 'BorrowPosition' : 'LeveragePosition',rawAccount(entry.account,pin.dusk.programId).data);
      } else {
        const token = unpackAccount(new PublicKey(entry.address),rawAccount(entry.account,TOKEN_2022_PROGRAM_ID.toBase58()),TOKEN_2022_PROGRAM_ID);
        if (!token.isInitialized) throw new Error('Portfolio LP account is not initialized');
        if (item.lpMint && token.mint.toBase58() !== item.lpMint) throw new Error('Portfolio LP discovery mint changed');
        state = { mint: token.mint,owner: token.owner,amount: token.amount };
        if (item.kind === 'junior' && token.mint.toBase58() !== nativeKey(nativeFields(market).junior_mint)) {
          const [address,bump] = PublicKey.findProgramAddressSync([Buffer.from('junior_cohort'),new PublicKey(group.market).toBuffer(),token.mint.toBuffer()],new PublicKey(pin.dusk.programId));
          const proof = group.juniorCohorts?.find((entry) => entry.address === address.toBase58())?.account;
          if (!proof) throw new Error('Retired junior receipt has no cohort evidence');
          const cohort = decoder.accounts.decode('JuniorCohort',rawAccount(proof,pin.dusk.programId).data) as Record<string,unknown>;
          if (nativeKey(cohort.market) !== group.market || nativeKey(cohort.mint) !== token.mint.toBase58() || cohort.retired !== true || Number(cohort.bump) !== bump)
            throw new Error('Invalid retired junior cohort');
          retiredJunior = true;
        }
        if (item.kind === 'base_hlp' || item.kind === 'quote_hlp') {
          const target = item.kind === 'base_hlp' ? 'base' : 'quote';
          const currentMint = nativeKey(nativeFields(nativeFields(market)[`${target}_side`]).hlp_mint);
          if (token.mint.toBase58() !== currentMint) {
            const address = hlpCohortAddress(new PublicKey(group.market),token.mint,new PublicKey(pin.dusk.programId))[0].toBase58();
            const proof = group.hlpCohorts?.find((entry) => entry.address === address)?.account;
            if (!proof) throw new Error('Retired portfolio receipt has no cohort evidence');
            const cohort = decoder.accounts.decode('HlpCohort',rawAccount(proof,pin.dusk.programId).data) as Record<string,unknown>;
            assertRetiredHlpCohort({ market: new PublicKey(nativeKey(cohort.market)),mint: new PublicKey(nativeKey(cohort.mint)),
              targetAsset: Number(cohort.target_asset),retired: cohort.retired === true,bump: Number(cohort.bump) },
              new PublicKey(group.market),token.mint,new PublicKey(pin.dusk.programId),target === 'base' ? 0 : 1);
            retiredHlp = true;
          }
        }
      }
      const component = { ...projectPortfolioComponent({ pin,kind: item.kind,address: entry.address,marketAddress: group.market,market,preview,state,
        retiredHlp,retiredJunior,slot: group.slot,blockTime: group.blockTime,references: source.references,
        displayPriceObservations: group.displayPriceObservations,deploymentIdentitySha256: group.deploymentIdentitySha256 }),sourceBlockhash: group.blockhash,stateBasis: group.basis };
      if (component.owner !== item.owner) moved.push({ address: entry.address,previousOwner: item.owner,owner: component.owner });
      if (!owners.has(component.owner)) owners.set(component.owner,[]);
      owners.get(component.owner)!.push(component);
    }
  }
  if (seen.size !== expected.size || markets.size !== catalog.markets.length) throw new Error('Portfolio capture does not cover its complete catalog');
  if(source.schemaVersion==='dusk-portfolio-capture.v3'&&seenIncome.size!==expectedIncome.size)throw new Error('Portfolio income capture is incomplete');
  const referenceHash = sha256(canonicalJson(parsePriceReferences(source.references,pin)));
  return { ...coords,income,owners: [...owners].sort(([a],[b]) => a.localeCompare(b)).map(([owner,components]) => ({ owner,
    components: components.sort((a,b) => a.address.localeCompare(b.address)),valuations: totalPortfolioComponents(components) })),
    coverage: { basis: 'sampled-native-positions.v1',catalogComplete: true,atomicAcrossMarkets: false,historyComplete: false,
      discoveryAtomicWithValuation: false,completeAtValuationSlot: false,
      catalogBasis: catalog.basis,catalogThroughSlot: String(catalog.throughSlot),catalogStreamTime: catalog.streamTime,
      ...(catalog.candidateIdentities ? { catalogCandidateIdentities: catalog.candidateIdentities } : {}),
      catalogMaxAgeSeconds: source.maxCatalogAgeSeconds,referenceHash,
      marketCount: markets.size,capturedAccountCount: seen.size,closedAccounts: closed.sort(),ownerChanges: moved,
      previewUnavailableMarkets: [...new Set(source.groups.filter((group) => group.previewUnavailable).map((group) => group.market))].sort(),
      includesWalletBalances: false,includesUnclaimedYield: false,currentTransactionQuote: false } };
}

/** Caller owns the transaction. Commit this evidence before attempting replay. */
export async function storePortfolioCapture(client: PoolClient,source: PortfolioCaptureSource): Promise<string> {
  const coords = coordinates(source),active = identity(),hash = sourceHash(source);
  const inserted = await client.query(`INSERT INTO dusk_ingestion.portfolio_capture_observations
    (cluster,program_id,idl_hash,protocol_revision,source_min_slot,source_max_slot,capture_time,observed_at,deployment_identity_sha256,source,content_hash)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(cluster,program_id,idl_hash,protocol_revision,content_hash) DO NOTHING RETURNING capture_id::text`,
    [...active,coords.minSlot,coords.maxSlot,coords.captureTime,source.observedAt,source.deploymentIdentitySha256,JSON.stringify(source),hash]);
  if (!inserted.rows[0]) {
    const previous = await client.query('SELECT capture_id::text FROM dusk_ingestion.portfolio_capture_observations WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4 AND content_hash=$5',[...active,hash]);
    if (!previous.rows[0]) throw new Error('FINALIZED_INVARIANT: saved portfolio source disappeared');
    return previous.rows[0].capture_id;
  }
  const id = inserted.rows[0].capture_id;
  const evidence = source.groups.flatMap(group => {
    const facts = [{ address: group.market,basis: group.basis,state: [group.marketAccount,group.preview] },
      ...[...group.accounts,...(group.hlpCohorts ?? []),...(group.juniorCohorts ?? []),...(group.incomeEvidence?.accounts??[])].map((entry) => ({ address: entry.address,basis: 'rpc-account',state: entry.account }))];
    return facts.map(fact => ({ account: fact.address,slot: group.slot,basis: fact.basis,
      blockhash: group.blockhash,state_hash: sha256(canonicalJson([group.blockhash,fact.state])) }));
  });
  if (evidence.length) await client.query(`INSERT INTO dusk_ingestion.portfolio_account_evidence
    (capture_id,account,slot,basis,blockhash,state_hash)
    SELECT $1::bigint,account,slot,basis,blockhash,state_hash FROM jsonb_to_recordset($2::jsonb)
      AS e(account text,slot bigint,basis text,blockhash text,state_hash text)
    ON CONFLICT DO NOTHING`,[id,JSON.stringify(evidence)]);
  return id;
}
function portfolioRevisionFilter(pin:DuskPinnedProtocol,values:unknown[]) {
  const offset=values.length;
  values.push(...portfolioRevisionIdentity(pin));
  return `(cluster=$${offset+1} AND program_id=$${offset+2} AND idl_hash=$${offset+3} AND protocol_revision=$${offset+4})`;
}
export async function assertNoPortfolioConflict(client: PoolClient,revisions:readonly DuskPinnedProtocol[]=[loadPinnedProtocol()]) {
  await assertMarketCatalogConsistency(client,revisions);
  const values:unknown[]=[],scope=revisions.map(pin=>portfolioRevisionFilter(pin,values)).join(' OR ');
  // Migration 063 backfills existing disagreements and maintains this index
  // atomically on every evidence insert. It has no TTL or process-local cache;
  // immutable source identities and monotonic flags preserve the full scan's
  // per-revision/account/bank/basis halt condition, including late backfills.
  const conflicts = await client.query(`SELECT 1 FROM dusk_ingestion.portfolio_evidence_banks
    WHERE (${scope}) AND conflicted LIMIT 1`,values);
  if (conflicts.rowCount) throw Object.assign(new Error('FINALIZED_INVARIANT: contradictory finalized portfolio account evidence'),{ status: 503 });
}
/** Verify immutable evidence before either original projection or a price repair. */
export function verifyStoredPortfolioCapture(row: Record<string,any>) {
  const source = row.source as PortfolioCaptureSource,coords = coordinates(source);
  if (JSON.stringify([row.cluster,row.program_id,row.idl_hash,row.protocol_revision]) !== JSON.stringify(identity())
    || sourceHash(source) !== row.content_hash || source.deploymentIdentitySha256 !== row.deployment_identity_sha256
    || coords.minSlot !== Number(row.source_min_slot) || coords.maxSlot !== Number(row.source_max_slot)
    || coords.captureTime !== new Date(row.capture_time).toISOString()
    || new Date(source.observedAt).toISOString() !== new Date(row.observed_at).toISOString())
    throw new Error('FINALIZED_INVARIANT: saved portfolio identity/hash mismatch');
  return projectPortfolioSource(source);
}
export async function projectPortfolioCapture(client: PoolClient,captureId: string): Promise<number> {
  const active = identity();
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`dusk:portfolio:${JSON.stringify(active)}`]);
  await assertNoPortfolioConflict(client);
  const result = await client.query(`SELECT * FROM dusk_ingestion.portfolio_capture_observations WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4 AND capture_id=$5`,[...active,captureId]);
  const row = result.rows[0];
  if (!row) throw new Error('FINALIZED_INVARIANT: saved portfolio identity/hash mismatch');
  const projected = verifyStoredPortfolioCapture(row);
  const empty=(row.source as PortfolioCaptureSource).emptyCatalog;
  if(empty)await verifyEmptyCatalogStored(client,empty.observationId,empty.evidence);
  const previous = await client.query('SELECT owner_count FROM dusk_ingestion.portfolio_capture_projections WHERE capture_id=$1',[captureId]);
  if (previous.rows[0]) return previous.rows[0].owner_count;
  const coverage = { ...projected.coverage,sourceHash: row.content_hash,deploymentIdentitySha256: row.deployment_identity_sha256 };
  if (projected.owners.length) await client.query(`INSERT INTO dusk_ingestion.portfolio_checkpoints
    (cluster,program_id,idl_hash,protocol_revision,owner,bucket,observed_at,source_min_slot,source_max_slot,components,coverage,valuations,capture_id)
    SELECT $1,$2,$3,$4,p.owner,$5::timestamptz,$6::timestamptz,$7::bigint,$8::bigint,p.components,$9::jsonb,p.valuations,$10::bigint
    FROM jsonb_to_recordset($11::jsonb) AS p(owner text,components jsonb,valuations jsonb)`,
    [...active,projected.captureTime,row.observed_at,projected.minSlot,projected.maxSlot,JSON.stringify(coverage),captureId,JSON.stringify(projected.owners)]);
  if (projected.owners.length && ['dusk-portfolio-capture.v3','dusk-portfolio-capture.v4'].includes((row.source as PortfolioCaptureSource).schemaVersion)) {
    const income = projected.owners.map(owner => {
      const value = { streams: projected.income.streams.filter(stream=>stream.owner===owner.owner),unavailable: projected.income.unavailable.filter(entry=>entry.owner===owner.owner) };
      return { owner: owner.owner,income: value,content_hash: sha256(canonicalJson([captureId,owner.owner,row.content_hash,value])) };
    });
    await client.query(`INSERT INTO dusk_ingestion.portfolio_income_checkpoints(capture_id,owner,source_hash,income,content_hash)
      SELECT $1::bigint,p.owner,$2,p.income,p.content_hash
      FROM jsonb_to_recordset($3::jsonb) AS p(owner text,income jsonb,content_hash text)`,[captureId,row.content_hash,JSON.stringify(income)]);
  }
  await client.query('INSERT INTO dusk_ingestion.portfolio_capture_projections(capture_id,owner_count) VALUES($1,$2)',[captureId,projected.owners.length]);
  return projected.owners.length;
}
export async function projectPortfolioCaptureBatch(client: PoolClient,limit = 10): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit<1 || limit>10) throw new Error('Invalid portfolio replay batch size');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`dusk:portfolio:${JSON.stringify(identity())}`]);
  await assertNoPortfolioConflict(client);
  const rows = await client.query(`SELECT o.capture_id::text FROM dusk_ingestion.portfolio_capture_observations o
    WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4
      AND NOT EXISTS(SELECT 1 FROM dusk_ingestion.portfolio_capture_projections p WHERE p.capture_id=o.capture_id)
    ORDER BY source_max_slot,capture_id LIMIT $5`,[...identity(),limit]);
  for (const row of rows.rows) await projectPortfolioCapture(client,row.capture_id);
  return rows.rows.length;
}
export async function replayPortfolioCaptures(): Promise<number> {
  const client = await pool.connect();
  try { await client.query('BEGIN'); const count = await projectPortfolioCaptureBatch(client); await client.query('COMMIT'); return count; }
  catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}

export async function captureDuskPortfolioSnapshots(dependencies?: {
  envelope?: typeof deploymentEnvelope; capture?: typeof captureMarketSimulation;
  captureCatalog?:typeof captureMarketCatalogEvidence;
}) {
  const before = await (dependencies?.envelope ?? deploymentEnvelope)(0),client = await pool.connect();
  let catalog: PortfolioCatalog;
  try { await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); catalog = await readPortfolioCatalog(client,true); await client.query('COMMIT'); }
  catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  // The stream heartbeats while live, so a recent stream time means discovery
  // is current however long ago the last transaction landed.
  const maxCatalogAgeSeconds = Number(process.env.DUSK_PORTFOLIO_MAX_CATALOG_AGE_SECONDS ?? 60);
  if (!Number.isSafeInteger(maxCatalogAgeSeconds) || maxCatalogAgeSeconds<1 || maxCatalogAgeSeconds>600
    || Date.now()-Date.parse(catalog.streamTime)>maxCatalogAgeSeconds*1000) throw new Error('The Dusk stream is stale; portfolio discovery is not current');
  const root = process.env.DUSK_PROTOCOL_DIR?.trim() || resolve(__dirname,'../../../protocol');
  const references = parsePriceReferences(JSON.parse(readFileSync(process.env.DUSK_PRICE_REFERENCES_FILE?.trim()
    || resolve(root,'mainnet-price-references.json'),'utf8')),loadPinnedProtocol());
  const groups: PortfolioMarketSnapshot[] = [];
  // Valuations read finalized banks at or after the stream's slot, so every
  // discovered position exists at its valuation bank.
  const readFloor = Math.max(catalog.sourceFloor,checkedSlot(Number(before.programDataSlot)),checkedSlot(Number(before.leverageDelegateProgramDataSlot)));
  let emptyCatalog:PortfolioCaptureSource['emptyCatalog'];
  if(!catalog.markets.length){
    const evidence=await (dependencies?.captureCatalog??captureMarketCatalogEvidence)(readFloor);
    const observationId=await storeMarketCatalogEvidence(evidence);
    // Store contradictory/nonempty observations too; a lagging stream never
    // turns an existing on-chain market into a zero-valued portfolio.
    if(evidence.markets.length)throw new Error('On-chain markets await stream discovery; refusing empty portfolios');
    if(evidence.slot<readFloor||evidence.deploymentIdentitySha256!==before.deploymentIdentitySha256)throw new Error('Deployment changed during portfolio capture');
    const ownerClient=await pool.connect();
    try{
      await ownerClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const owners=await readEmptyPortfolioOwners(ownerClient);
      await ownerClient.query('COMMIT');
      if(new Set([...catalog.knownOwners,...owners]).size>100000)throw new Error('Portfolio owner catalog exceeds bounded capture capacity');
      catalog={basis:'rpc-empty-markets.v1',throughSlot:evidence.slot,sourceFloor:evidence.slot,streamTime:evidence.observedAt,
        markets:[],items:[],incomeItems:[],knownOwners:[...new Set([...catalog.knownOwners,...owners])].sort()};
      emptyCatalog={observationId,evidence};
    }catch(error){await ownerClient.query('ROLLBACK');throw error;}finally{ownerClient.release();}
  }
  const jobs: { market: string; addresses: string[]; cohorts: string[]; juniorCohorts: string[]; incomeItems:PortfolioIncomeItem[]; incomeAddresses:string[] }[] = [];
  for (const market of catalog.markets) {
    const units=new Map<string,{item?:PortfolioCatalogItem;income?:PortfolioIncomeItem}>();
    for(const item of catalog.items.filter(item=>item.market===market))units.set(item.address,{item});
    for(const income of (catalog.incomeItems??[]).filter(item=>item.market===market))units.set(income.address,{...units.get(income.address),income});
    const values=[...units.values()];
    // At most three LP holdings + six yield accounts + three cohort proofs.
    for (let offset=0; offset<Math.max(values.length,1); offset+=3) {
      const batch = values.slice(offset,offset+3);
      const cohorts = [...new Set(batch.filter(({item,income}) => income?.kind==='hlp'||item?.kind === 'base_hlp' || item?.kind === 'quote_hlp').map(({item,income}) => {
        const mint=income?.lpMint??item?.lpMint;
        if (!mint) throw new Error('hLP portfolio discovery omitted its mint');
        return hlpCohortAddress(new PublicKey(market),new PublicKey(mint),new PublicKey(loadPinnedProtocol().dusk.programId))[0].toBase58();
      }))];
      const juniorCohorts = [...new Set(batch.filter(({item,income}) => income?.kind==='junior'||item?.kind === 'junior').map(({item,income}) => {
        const mint=income?.lpMint??item?.lpMint;
        if (!mint) throw new Error('Junior portfolio discovery omitted its mint');
        return PublicKey.findProgramAddressSync([Buffer.from('junior_cohort'),new PublicKey(market).toBuffer(),new PublicKey(mint).toBuffer()],new PublicKey(loadPinnedProtocol().dusk.programId))[0].toBase58();
      }))];
      const addresses=batch.flatMap(({item})=>item?[item.address]:[]);
      const incomeItems=batch.flatMap(({income})=>income?[income]:[]);
      const extra=[...new Set(incomeItems.flatMap(incomeAddresses))].filter(address=>!addresses.includes(address));
      jobs.push({ market,addresses,cohorts,juniorCohorts,incomeItems,incomeAddresses:extra });
    }
  }
  for (let offset=0; offset<jobs.length; offset+=4) {
    const captured = await Promise.all(jobs.slice(offset,offset+4).map((job) =>
      (dependencies?.capture ?? captureMarketSimulation)(job.market,readFloor,[...job.addresses,...job.cohorts,...job.juniorCohorts,...job.incomeAddresses])));
    for (const [index,group] of captured.entries()) {
      if (group.deploymentIdentitySha256 !== before.deploymentIdentitySha256) throw new Error('Deployment changed during portfolio capture');
      const { addresses,cohorts,juniorCohorts,incomeItems,incomeAddresses:extra } = jobs[offset+index];
      const decoded = new BorshCoder(duskRawIdl()).accounts.decode('Market',rawAccount(group.marketAccount,loadPinnedProtocol().dusk.programId).data);
      const bound = priceMarketBindings(loadPinnedProtocol().dusk.programId,group.market,decoded);
      const displayPriceObservations = await readProviderPriceObservations({ ...bound,
        state: { previewStatus: group.preview === null ? 'unavailable' : 'available' },
        displayPrices: { observedAt: group.blockTime } },[group.deploymentIdentitySha256]);
      const incomeEvidence:PortfolioIncomeEvidence={items:incomeItems,accounts:group.accounts.filter(entry=>extra.includes(entry.address))};
      groups.push({ ...group,incomeEvidence,...(displayPriceObservations.length ? { displayPriceObservations } : {}),accounts: group.accounts.filter((entry) => addresses.includes(entry.address)),
        ...(cohorts.length ? { hlpCohorts: group.accounts.filter((entry) => cohorts.includes(entry.address)) } : {}),
        ...(juniorCohorts.length ? { juniorCohorts: group.accounts.filter((entry) => juniorCohorts.includes(entry.address)) } : {}) });
    }
  }
  const source: PortfolioCaptureSource = { schemaVersion: emptyCatalog?'dusk-portfolio-capture.v4':'dusk-portfolio-capture.v3',catalog,groups,references,
    ...(emptyCatalog?{emptyCatalog}:{}),
    observedAt: new Date().toISOString(),deploymentIdentitySha256: before.deploymentIdentitySha256,maxCatalogAgeSeconds };
  if (Date.parse(source.observedAt)-Date.parse(catalog.streamTime)>maxCatalogAgeSeconds*1000)
    throw new Error('Portfolio catalog aged out during capture; retry');
  const writer = await pool.connect();
  try {
    await writer.query('BEGIN'); const id = await storePortfolioCapture(writer,source); await writer.query('COMMIT');
    await writer.query('BEGIN'); const owners = await projectPortfolioCapture(writer,id); await writer.query('COMMIT');
    return { captureId: id,owners,markets: catalog.markets.length,accounts: catalog.items.length,...coordinates(source) };
  } catch (error) { await writer.query('ROLLBACK'); throw error; } finally { writer.release(); }
}

export function portfolioSampleSeconds(value: unknown): number {
  if (value === undefined) return 0;
  const seconds = typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value) ? Number(value) : value;
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || (seconds !== 0 && (seconds<60 || seconds>604800)))
    throw Object.assign(new Error('Invalid portfolio history sampling interval'),{ status: 400 });
  return seconds;
}
export interface PortfolioHistoryQuery { owner: string; since?: string; until?: string; sampleSeconds?: number; limit: number; offset: number }
/** Reads persisted checkpoints across verified revisions without re-decoding
 * old accounts, running a quote or relabelling a historical observation. */
export async function readPortfolioHistory(client: PoolClient,options: PortfolioHistoryQuery,
  historyPins:readonly DuskPinnedProtocol[]=portfolioHistoryRevisions()) {
  const revisions=checkedPortfolioHistoryRevisions(loadPinnedProtocol(),historyPins);
  const active = identity(),values: unknown[] = [...active,nativeKey(options.owner)];
  const archived=revisions.filter(pin=>canonicalJson(portfolioRevisionIdentity(pin))!==canonicalJson(active));
  const filters = archived.length
    ? [`((cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4) OR ${archived.map(pin=>portfolioRevisionFilter(pin,values)).join(' OR ')})`,'owner=$5']
    : ['cluster=$1','program_id=$2','idl_hash=$3','protocol_revision=$4','owner=$5'];
  for (const [name,operator] of [['since','>='],['until','<=']] as const) if (options[name]) {
    const time = new Date(options[name]!).toISOString(); values.push(time); filters.push(`bucket${operator}$${values.length}`);
  }
  await assertNoPortfolioConflict(client,revisions);
  const seconds = portfolioSampleSeconds(options.sampleSeconds);
  // Materialize metadata only: copying every component, coverage and valuation
  // document into the sampling CTE spills large histories to temporary storage.
  // Hydrate complete immutable checkpoints only after selecting the page.
  const filtered = `filtered AS MATERIALIZED (SELECT capture_id,bucket,source_max_slot,valuation_revision,
    (valuations->>'unvaluedComponents')::int>0 AS missing,
    (valuations->>'quality' NOT IN ('reference-valued','empty') OR valuations->>'netPositionValueUsd' IS NULL
      OR (valuations->>'unvaluedComponents')::int>0) AS unvalued
    FROM dusk_ingestion.portfolio_effective_checkpoints WHERE ${filters.join(' AND ')})`;
  // Keep both sides of each availability transition before downsampling.
  // Otherwise an unavailable interval inside one display bucket disappears.
  const selection = seconds === 0 ? `${filtered},selected AS (SELECT * FROM filtered)` : `${filtered},
    bucket_latest AS (SELECT DISTINCT ON (floor(extract(epoch FROM bucket)/$${values.length+1})) capture_id
      FROM filtered ORDER BY floor(extract(epoch FROM bucket)/$${values.length+1}),bucket DESC,source_max_slot DESC,capture_id DESC),
    availability AS (SELECT capture_id,missing,
      lag(missing) OVER chronology AS previous_missing,
      lead(missing) OVER chronology AS next_missing
      FROM filtered WINDOW chronology AS (ORDER BY bucket,source_max_slot,capture_id)),
    boundaries AS (SELECT capture_id FROM availability
      WHERE missing IS DISTINCT FROM previous_missing OR missing IS DISTINCT FROM next_missing),
    selected AS (SELECT * FROM filtered WHERE capture_id IN
      (SELECT capture_id FROM bucket_latest UNION SELECT capture_id FROM boundaries))`;
  if (seconds !== 0) values.push(seconds);
  const result = await client.query(`WITH ${selection},summary AS (SELECT count(*)::text AS total,min(bucket) AS first_time,max(bucket) AS last_time,
    max(source_max_slot)::text AS last_slot,
    encode(sha256(convert_to(coalesce(string_agg(capture_id::text||':'||valuation_revision,',' ORDER BY capture_id),''),'UTF8')),'hex') AS selection_hash,
    (SELECT count(*)::text FROM filtered) AS raw_total,
    (SELECT count(*)::text FROM filtered WHERE valuation_revision<>'original') AS repaired_snapshots,
    (SELECT count(*)::text FROM filtered WHERE unvalued) AS unvalued_snapshots FROM selected),
    page AS (SELECT capture_id FROM selected ORDER BY bucket DESC,source_max_slot DESC,capture_id DESC
      LIMIT $${values.length+1} OFFSET $${values.length+2})
    SELECT summary.*,c.capture_id::text,c.owner,c.bucket,c.observed_at,c.source_min_slot::text,c.source_max_slot::text,c.components,c.coverage,c.valuations,
      c.cluster,c.program_id,c.idl_hash,c.protocol_revision
    FROM summary LEFT JOIN (page JOIN dusk_ingestion.portfolio_effective_checkpoints c ON c.capture_id=page.capture_id AND c.owner=$5) ON true
    ORDER BY c.bucket DESC,c.source_max_slot DESC,c.capture_id DESC`,[...values,options.limit,options.offset]);
  const summary = result.rows[0];
  const rows = result.rows.filter(row => row.capture_id !== null);
  const pendingValues:unknown[]=[],pendingScope=revisions.map(pin=>portfolioRevisionFilter(pin,pendingValues)).join(' OR ');
  const pending = await client.query(`SELECT count(*)::text AS count FROM dusk_ingestion.portfolio_capture_observations o
    WHERE (${pendingScope})
      AND NOT EXISTS(SELECT 1 FROM dusk_ingestion.portfolio_capture_projections p WHERE p.capture_id=o.capture_id)`,pendingValues);
  const withdrawals=await readPortfolioRetirementWithdrawals(client,options,revisions);
  return { ...(withdrawals.length?{withdrawals}:{}),snapshots: rows.map((row) => ({ captureId: row.capture_id,owner: row.owner,capturedAt: row.bucket.toISOString(),
    components: row.components,valuations: row.valuations,coverage: row.coverage,provenance: {
      cluster:row.cluster,programId:row.program_id,idlSha256:row.idl_hash,protocolRevision:row.protocol_revision,commitment:'finalized' as const,
      sourceMinSlot: row.source_min_slot,sourceMaxSlot: row.source_max_slot,observedAt: row.observed_at.toISOString(),
      deploymentIdentitySha256: row.coverage.deploymentIdentitySha256 } })),
    pagination: { limit: options.limit,offset: options.offset,total: Number(summary.total) },
    coverage: { available: rows.length>0,historyComplete: false,atomicAcrossMarkets: false,basis: 'sampled-native-positions.v1',
      sampleSeconds: seconds,selectionHash: summary.selection_hash as string,gapBoundariesRetained: true,
      rawTotal: Number(summary.raw_total),unvaluedSnapshots: Number(summary.unvalued_snapshots),
      repairedSnapshots: Number(summary.repaired_snapshots),
      firstSnapshotAt: summary.first_time?.toISOString() ?? null,lastSnapshotAt: summary.last_time?.toISOString() ?? null,
      lastSourceSlot: summary.last_slot as string | null,pendingCaptures: pending.rows[0].count as string } };
}
export async function listPortfolioHistory(options: PortfolioHistoryQuery) {
  const client = await pool.connect();
  try { await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); const result = await readPortfolioHistory(client,options);
    await client.query('COMMIT'); return result; } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}
