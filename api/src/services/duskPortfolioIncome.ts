/** Replayable credited LP income from the same finalized banks as portfolio
 * value. Interest is credited at accrual, so each holder's income comes from
 * the lane indexes and its yield account in that bank alone. */
import { BorshCoder } from '@coral-xyz/anchor';
import { PublicKey,SystemProgram } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID,unpackAccount,getAssociatedTokenAddressSync } from '@solana/spl-token';
import type { PoolClient } from 'pg';
import { deriveYieldAccountAddress } from '@omnipair/dusk-sdk';
import { loadPinnedProtocol } from '../config/duskProtocol';
import { duskRawIdl } from './duskMarketSimulation';
import { marketLayoutVersion } from './duskProtocolSchema';
import type { MarketSimulationSnapshot,SnapshotAccount } from './duskMarketSimulation';
import { nativeFields,nativeKey } from './duskPortfolioMath';
import { projectLiveYield,unsigned } from './duskYieldAccounting';

export interface PortfolioIncomeItem {
  address: string; holder: string; owner: string; market: string; lpMint: string;
  kind: 'srlp'|'hlp'|'junior'; baseMint: string; quoteMint: string;
}
export interface PortfolioIncomeStream {
  owner: string; holder: string; market: string; lpMint: string; assetMint: string;
  assetDecimals: number; swapFeeAmount: string; interestAmount: string;
  sourceSlot: string; sourceTime: string;
}
export interface PortfolioIncomeEvidence {
  items: PortfolioIncomeItem[];
  accounts: MarketSimulationSnapshot['accounts'];
}

/** Include zero holdings and settled escrows: their earned rights can outlive shares. */
export async function readPortfolioIncomeItems(client:PoolClient,owner?:string):Promise<PortfolioIncomeItem[]> {
  const pin=loadPinnedProtocol(),active=[pin.cluster,pin.dusk.programId,pin.dusk.idlCanonicalSha256,pin.revision];
  const rows=await client.query<{holder:string;owner:string;market:string;lp_mint:string;kind:string;base_mint:string;quote_mint:string}>(`
    WITH escrows AS (
      SELECT DISTINCT order_address,owner_address,market_address,payload->'accounts'->'named'->>'target_hlp_mint' AS lp_mint
      FROM dusk_ingestion.order_instruction_observations
      WHERE cluster=$1 AND program_id=$5 AND idl_hash=$6 AND protocol_revision=$4 AND instruction_name='create_hlp_order'
    ), holdings AS (
      SELECT b.owner AS holder,coalesce(e.owner_address,b.owner) AS owner,b.market,b.lp_mint,b.kind
      FROM dusk_ingestion.streamed_lp_balances b LEFT JOIN escrows e ON e.order_address=b.owner AND e.market_address=b.market AND e.lp_mint=b.lp_mint
      WHERE b.cluster=$1 AND b.program_id=$2 AND b.idl_hash=$3 AND b.protocol_revision=$4
      UNION SELECT order_address,owner_address,market_address,lp_mint,'hlp' FROM escrows
    )
    SELECT h.*,m.base_mint,m.quote_mint FROM holdings h JOIN dusk_ingestion.streamed_markets m ON m.market=h.market
      AND m.cluster=$1 AND m.program_id=$2 AND m.idl_hash=$3 AND m.protocol_revision=$4
    WHERE ($7::text IS NULL OR h.owner=$7)
    ORDER BY h.market,h.holder,h.lp_mint LIMIT 100001`,[...active,pin.leverageDelegate.programId,pin.leverageDelegate.idlCanonicalSha256,owner??null]);
  if(rows.rows.length>100000)throw new Error('Portfolio income catalog exceeds the bounded capture');
  const result=new Map<string,PortfolioIncomeItem>();
  for(const row of rows.rows){
    const item:PortfolioIncomeItem={address:getAssociatedTokenAddressSync(new PublicKey(row.lp_mint),new PublicKey(row.holder),true,TOKEN_2022_PROGRAM_ID).toBase58(),
      holder:nativeKey(row.holder),owner:nativeKey(row.owner),market:nativeKey(row.market),lpMint:nativeKey(row.lp_mint),
      kind:row.kind==='srlp'?'srlp':row.kind==='junior'?'junior':'hlp',baseMint:nativeKey(row.base_mint),quoteMint:nativeKey(row.quote_mint)};
    const previous=result.get(item.address);
    if(previous&&JSON.stringify(previous)!==JSON.stringify(item))throw new Error('Portfolio income ownership conflicts');
    result.set(item.address,item);
  }
  return [...result.values()];
}
export interface PortfolioIncomeProjection {
  streams: PortfolioIncomeStream[];
  unavailable: { owner: string; market: string; lpMint: string; reason: string }[];
}

/** Borsh's original IDL names and the SDK's camelCase describe the same bytes. */
export function incomeCamel(value: any): any {
  if (Array.isArray(value)) return value.map(incomeCamel);
  if (!value || typeof value!=='object' || value instanceof PublicKey || typeof value.toArrayLike==='function') return value;
  return Object.fromEntries(Object.entries(value).map(([key,entry])=>[
    key.replace(/_([a-z])/g,(_match,letter:string)=>letter.toUpperCase()),incomeCamel(entry)]));
}
function accountBytes(account: SnapshotAccount | null | undefined,owner: string): Buffer | null {
  if (!account || account.owner===SystemProgram.programId.toBase58() && !account.executable && account.data==='') return null;
  const bytes=Buffer.from(account.data,'base64');
  if(account.owner!==owner||account.executable||!bytes.length||bytes.toString('base64')!==account.data)
    throw new Error('Invalid recorded income account');
  return bytes;
}
export function incomeAddresses(item: PortfolioIncomeItem): string[] {
  const program=new PublicKey(loadPinnedProtocol().dusk.programId);
  return [item.address,...[item.baseMint,item.quoteMint].map(mint=>deriveYieldAccountAddress(
    new PublicKey(item.market),new PublicKey(item.holder),new PublicKey(item.lpMint),new PublicKey(mint),item.kind,program)[0].toBase58())];
}
function decodedIncome(group: MarketSimulationSnapshot,evidence: PortfolioIncomeEvidence,item: PortfolioIncomeItem) {
  const pin=loadPinnedProtocol(),coder=new BorshCoder(duskRawIdl());
  const market=incomeCamel(coder.accounts.decode('Market',accountBytes(group.marketAccount,pin.dusk.programId)!));
  if(Number(market.version)!==marketLayoutVersion()||item.market!==group.market||nativeKey(market.baseSide.assetMint)!==item.baseMint||nativeKey(market.quoteSide.assetMint)!==item.quoteMint)
    throw new Error('Recorded income market binding differs');
  if(item.kind==='srlp'&&nativeKey(market.srlpMint)!==item.lpMint)throw new Error('Recorded srLP mint differs');
  const expected=incomeAddresses(item);
  const entries=expected.map(address=>{
    const matches=[...group.accounts,...evidence.accounts].filter(entry=>entry.address===address);
    if(matches.length!==1)throw new Error('Recorded income source is incomplete or duplicated');
    return matches[0].account;
  });
  const tokenBytes=accountBytes(entries[0],TOKEN_2022_PROGRAM_ID.toBase58());
  const token=tokenBytes?unpackAccount(new PublicKey(item.address),{owner:TOKEN_2022_PROGRAM_ID,executable:false,data:tokenBytes,lamports:0},TOKEN_2022_PROGRAM_ID):null;
  if(token&&(!token.isInitialized||token.owner.toBase58()!==item.holder||token.mint.toBase58()!==item.lpMint))throw new Error('Recorded income holding differs');
  const accounts=entries.slice(1).map((entry,index)=>{
    const bytes=accountBytes(entry,pin.dusk.programId);
    const account=bytes?incomeCamel(coder.accounts.decode('YieldAccount',bytes)):null;
    const [,bump]=deriveYieldAccountAddress(new PublicKey(item.market),new PublicKey(item.holder),new PublicKey(item.lpMint),
      new PublicKey([item.baseMint,item.quoteMint][index]),item.kind,new PublicKey(pin.dusk.programId));
    if(account&&(nativeKey(account.owner)!==item.holder||nativeKey(account.market)!==item.market
      ||nativeKey(account.lpMint)!==item.lpMint||nativeKey(account.assetMint)!==[item.baseMint,item.quoteMint][index]
      ||Number(account.tokenKind)!=={srlp:0,hlp:1,junior:2}[item.kind]||Number(account.bump)!==bump
      ||nativeKey(account.recipient)===PublicKey.default.toBase58()))throw new Error('Recorded yield account binding differs');
    return account;
  });
  return {market,accounts,balance:token?.amount??0n,coder};
}

export function projectPortfolioIncome(group: MarketSimulationSnapshot,evidence: PortfolioIncomeEvidence,
  cohorts: MarketSimulationSnapshot['accounts'] = []): PortfolioIncomeProjection {
  const streams:PortfolioIncomeStream[]=[],unavailable:PortfolioIncomeProjection['unavailable']=[];
  const program=new PublicKey(loadPinnedProtocol().dusk.programId);
  for(const item of evidence.items){
    if(group.preview===null){unavailable.push({owner:item.owner,market:item.market,lpMint:item.lpMint,reason:'market-preview-unavailable'});continue;}
    const {market,accounts,balance,coder}=decodedIncome(group,evidence,item);
    let cohort:any;
    const retired=item.kind==='junior'?!market.juniorMint.equals(new PublicKey(item.lpMint))
      :item.kind==='hlp'&&!market.baseSide.hlpMint.equals(new PublicKey(item.lpMint))&&!market.quoteSide.hlpMint.equals(new PublicKey(item.lpMint));
    if(retired){
      const seed=item.kind==='junior'?'junior_cohort':'hlp_cohort';
      const [address,bump]=PublicKey.findProgramAddressSync([Buffer.from(seed),new PublicKey(item.market).toBuffer(),new PublicKey(item.lpMint).toBuffer()],program);
      const entry=cohorts.find(entry=>entry.address===address.toBase58());
      cohort=incomeCamel(coder.accounts.decode(item.kind==='junior'?'JuniorCohort':'HlpCohort',accountBytes(entry?.account,program.toBase58())!));
      if(nativeKey(cohort.market)!==item.market||nativeKey(cohort.mint)!==item.lpMint||!cohort.retired||Number(cohort.bump)!==bump)
        throw new Error('Recorded income cohort differs');
    }
    for(const [asset,account] of accounts.entries()){
      let amounts={swapFeeAmount:0n,interestAmount:0n};
      if(account){
        const retiredLedger=cohort?(item.kind==='junior'?cohort.finalIncome[asset]:cohort.finalVault):undefined;
        amounts=projectLiveYield(market,account,balance,retiredLedger);
      }
      streams.push({owner:item.owner,holder:item.holder,market:item.market,lpMint:item.lpMint,assetMint:[item.baseMint,item.quoteMint][asset],
        assetDecimals:Number([market.baseSide,market.quoteSide][asset].assetDecimals),swapFeeAmount:amounts.swapFeeAmount.toString(),
        interestAmount:amounts.interestAmount.toString(),sourceSlot:String(group.slot),sourceTime:group.blockTime});
    }
  }
  return {streams,unavailable};
}

/** Prove a zero anchor using the verified schema's own income accounting.
 * Layout 17 carries receivable books; layouts 19 and 25 carry credited ledgers.
 * Absence of the new ledger in an older capture never establishes zero. */
export function zeroIncomeSource(source:{groups:MarketSimulationSnapshot[]}) {
  const idl=duskRawIdl(),version=marketLayoutVersion(idl),coder=new BorshCoder(idl);
  if(version!==17&&version!==19&&version!==25)return false;
  const credited=version!==17;
  return source.groups.length>0&&source.groups.every(group=>{
    if(group.preview===null)return false;
    const market=nativeFields(coder.accounts.decode('Market',Buffer.from(group.marketAccount.data,'base64')));
    if(Number(market.version)!==version)throw new Error('Recorded zero-income market layout differs');
    for(const side of ['base','quote']){
      const fees=nativeFields(nativeFields(market[`${side}_side`]).fees);
      for(const field of ['swap_fee_growth_index_q64','interest_growth_index_q64','unallocated_swap_fee_liability'])
        if(unsigned(fees[field])!==0n)return false;
      if(credited){
        if(unsigned(nativeFields(fees.ledger).credited)!==0n)return false;
      }else if(unsigned(fees.unallocated_interest_liability)!==0n)return false;
      const junior=nativeFields(fees.junior);
      if(unsigned(junior.swap_growth_q64)!==0n||unsigned(junior.interest_growth_q64)!==0n)return false;
      for(const vault of ['base_hlp_vault','quote_hlp_vault'])
        for(const index of ['swap_fee_growth_index_q64','interest_growth_index_q64'])
          if(unsigned(nativeFields(market[vault])[`${side}_${index}`])!==0n)return false;
    }
    if(credited)return true;
    const books=nativeFields(market.income).books;
    return Array.isArray(books)&&books.length===4&&books.every(book=>{
      const value=nativeFields(book);
      return ['epoch','unpaid','units','paid_per_unit_q64'].every(key=>unsigned(value[key])===0n)
        &&Array.isArray(value.growth)&&value.growth.every(growth=>{
          const entry=nativeFields(growth);
          return unsigned(entry.units_q64)===0n&&Array.isArray(entry.weighted_paid_q128)&&entry.weighted_paid_q128.length===4
            &&entry.weighted_paid_q128.every(limb=>unsigned(limb)===0n);
        });
    });
  });
}
