/** Disposable PostgreSQL only: all event, projection and price fixtures roll back. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { PoolClient } from 'pg';
import pool from '../config/database';
import { loadPinnedProtocol } from '../config/duskProtocol';
import { projectMarketActivityBatch, readMarketActivity } from '../services/duskMarketActivity';
import { fixtureMarket, key, streamedMarket, streamedSwapSnapshot, useFixtureReferences } from './duskStreamedFixtures';
import { activityMarket, activityPayload, activitySlot, activityTime } from './duskActivityFixtures';
import { priceFixture } from './duskPriceFixtures';
import { fixtureKey } from './duskYieldCheckpointFixtures';
import { storeExternalPrices } from '../services/duskExternalPrices';
import { deploymentIdentityFingerprint } from '../services/duskDeploymentService';
import { historyDeploymentFixture } from './duskHistoryDeploymentFixtures';

if (process.env.DUSK_ALLOW_DISPOSABLE_DB_TESTS !== 'true' || !process.env.DATABASE_URL)
  throw new Error('Set DUSK_ALLOW_DISPOSABLE_DB_TESTS=true and a disposable DATABASE_URL');
after(() => pool.end());
// The second market mirrors devnet META/USDC: a configured demo price for the
// base and a USD stablecoin quote.
useFixtureReferences([{ mint: key(113),priceUsd: '1',note: 'Explicit fixture reference' },
  { mint: fixtureMarket.baseMint,priceUsd: '1',note: 'Configured demo value' },
  { mint: fixtureMarket.quoteMint,priceUsd: '1',usdStablecoin: true,note: 'USD stablecoin' }]);
const pin = loadPinnedProtocol(),active = [pin.cluster,pin.dusk.programId,pin.dusk.idlCanonicalSha256,pin.revision];
const query = { market: activityMarket,since: '2026-09-02T00:00:00Z',until: '2026-09-02T00:01:00Z',
  deploymentIdentitySha256: 'b'.repeat(64) };

async function source(client: PoolClient,options: {
  slot?: number; name?: string; commitment?: string; revision?: string; fields?: Record<string,unknown>; time?: string; omitStream?: boolean;
} = {}) {
  const slot = options.slot ?? activitySlot,name = options.name ?? 'SwapExecuted';
  const id = [...active.slice(0,3),options.revision ?? active[3]];
  const fields = options.fields ?? activityPayload(name,slot),commitment = options.commitment ?? 'finalized';
  const eventKey = createHash('sha256').update(randomUUID()).digest('hex'),signature = `fixture-${eventKey}`;
  await client.query(`INSERT INTO dusk_ingestion.protocol_identities(cluster,program_id,idl_hash,protocol_revision)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,id);
  const inserted = await client.query(`INSERT INTO dusk_ingestion.event_observations
    (cluster,program_id,idl_hash,protocol_revision,event_key,transaction_signature,instruction_path,event_ordinal,
      slot,blockhash,commitment,event_name,payload_hash,decoded_payload,source)
    VALUES($1,$2,$3,$4,$5,$6,'{0,1}',0,$7,$8,$9,$10,$11,$12,'disposable-integration-fixture') RETURNING observation_id`,
    [...id,eventKey,signature,slot,fixtureKey(130).toBase58(),commitment,name,
      createHash('sha256').update(JSON.stringify(fields)).digest('hex'),JSON.stringify(fields)]);
  await client.query(`INSERT INTO dusk_ingestion.canonical_events
    (cluster,program_id,idl_hash,protocol_revision,event_key,observation_id,commitment) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [...id,eventKey,inserted.rows[0].observation_id,commitment]);
  if (!options.omitStream) await client.query(`INSERT INTO dusk_ingestion.event_stream
    (time,cluster,program_id,event_name,market,transaction_signature,event_key,slot,payload,idl_hash,protocol_revision)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [options.time ?? activityTime,id[0],id[1],name,fields.market,signature,eventKey,slot,JSON.stringify(fields),id[2],id[3]]);
  return eventKey;
}
async function transaction(work: (client: PoolClient) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await client.query(`INSERT INTO dusk_ingestion.protocol_identities(cluster,program_id,idl_hash,protocol_revision)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,active);
    while (await projectMarketActivityBatch(client) === 500) { /* drain existing sources inside the rollback */ }
    await work(client);
  } finally { await client.query('ROLLBACK'); client.release(); }
}
async function rejectsAtSavepoint(client: PoolClient,operation: () => Promise<unknown>,message = /FINALIZED_INVARIANT/) {
  await client.query('SAVEPOINT expected_failure');
  await assert.rejects(operation(),message);
  await client.query('ROLLBACK TO SAVEPOINT expected_failure');
}
/** A swap snapshot before the activity window: one base quotes 2.5 quote,
 * and the quote mint is referenced at $1. The swap is projected but excluded
 * from the requested window's activity totals. */
async function priced(client: PoolClient,options: { slot?: number; time?: string; baseSpotNad?: bigint } = {}) {
  await streamedSwapSnapshot(client,{ slot: options.slot ?? 900000001,time: options.time ?? '2026-09-01T23:59:59.000Z',
    baseSpotNad: options.baseSpotNad ?? 2_500_000_000n });
  await projectMarketActivityBatch(client);
}
test('native trades project once, exclude other revisions and processed observations, and retain late backfills',() => transaction(async (client) => {
  await priced(client);
  await source(client);
  await source(client,{ commitment: 'processed' });
  await source(client,{ revision: `fixture-other-${randomUUID()}` });
  await source(client,{ name: 'YieldClaimed' });
  assert.equal(await projectMarketActivityBatch(client),1);
  assert.equal(await projectMarketActivityBatch(client),0);
  const before = await readMarketActivity(client,query);
  assert.equal(before.events,1); assert.equal(before.swaps,1);
  assert.equal(before.metrics.volume.observedUsd,'5');
  assert.equal(before.metrics.swapFees.observedUsd,'0.13');
  assert.equal(before.coverage.projectionComplete,true);
  assert.equal(before.coverage.historyRangeComplete,false);
  assert.equal(before.coverage.totalInterestAccrualAvailable,false);
  assert.equal(before.coverage.feeAllocationAvailable,false);
  assert.equal(before.coverage.priceBasis,'latest-observed-prior-slot.v1');
  await source(client,{ slot: activitySlot-1,time: '2026-09-02T00:00:05Z' });
  assert.equal(await projectMarketActivityBatch(client),1);
  const after = await readMarketActivity(client,query);
  assert.equal(after.events,2); assert.equal(after.metrics.volume.observedUsd,'10');
  assert.equal(after.coverage.firstSourceSlot,String(activitySlot-1));
  assert.notEqual(after.coverage.selectionHash,before.coverage.selectionHash);
  assert.equal((await readMarketActivity(client,{ ...query,since: activityTime })).events,1);
  assert.equal((await readMarketActivity(client,query)).coverage.selectionHash,after.coverage.selectionHash);
}));

test('microsecond event time survives the projection and exact source guard',() => transaction(async client => {
  const key = await source(client,{ time: '2026-09-02T00:00:10.123456Z' });
  assert.equal(await projectMarketActivityBatch(client),1);
  const saved = await client.query(`SELECT to_char(block_time AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') AS exact_time
    FROM dusk_ingestion.market_activity_events WHERE event_key=$1`,[key]);
  assert.equal(saved.rows[0].exact_time,'2026-09-02 00:00:10.123456');
}));

test('a price-bearing swap inside the selected window is also activity',() => transaction(async client => {
  await priced(client);
  await streamedSwapSnapshot(client,{ slot: activitySlot-1,time: '2026-09-02T00:00:05Z' });
  assert.equal(await projectMarketActivityBatch(client),1);
  const result = await readMarketActivity(client,query);
  assert.equal(result.events,1);
  assert.equal(result.swaps,1);
}));

test('leverage swaps, margin-only changes and reported interest are distinct economic observations',() => transaction(async (client) => {
  await priced(client);
  for (const name of ['LeveragePositionOpened','LeveragePositionUpdated','LeveragePositionClosed','LeveragePositionLiquidated','MarketDebtUpdated','HlpClosed','HlpTerminalLiquidated'])
    await source(client,{ name,fields: name === 'LeveragePositionUpdated' ? { ...activityPayload(name),swap: null } : undefined });
  for (let swap = 0; swap < 3; swap++) await source(client,{ name: 'SwapExecuted' });
  assert.equal(await projectMarketActivityBatch(client),10);
  const view = await readMarketActivity(client,query);
  assert.equal(view.events,10); assert.equal(view.swaps,3);
  assert.equal(view.metrics.volume.observedUsd,'15');
  assert.equal(view.metrics.swapFees.observedUsd,'0.39');
  assert.equal(view.metrics.reportedInterest.observedUsd,'1.25');
  assert.equal(view.metrics.reportedInterest.observations,5);
}));

test('product totals survive replay and distinguish exposure, new credit and repayments',() => transaction(async client => {
  await priced(client);
  await source(client,{ name: 'LeveragePositionOpened' });
  await source(client,{ name: 'SwapExecuted' });
  await source(client,{ name: 'MarketDebtUpdated' });
  await source(client,{ name: 'MarketDebtUpdated',fields: { ...activityPayload('MarketDebtUpdated'),debt_delta: '-2000000' } });
  await source(client,{ name: 'LeveragePositionUpdated',fields: { ...activityPayload('LeveragePositionUpdated'),swap: null,borrowed_amount: '0' } });
  assert.equal(await projectMarketActivityBatch(client),5);
  assert.equal(await projectMarketActivityBatch(client),0);
  const view = await readMarketActivity(client,query);
  assert.equal(view.volumes.spot.observedUsd,'5');
  assert.equal(view.volumes.credit.observedUsd,'2');
  assert.equal(view.volumes.margin.observedUsd,'7.5');
  assert.equal(view.volumes.credit.observations,1);
  assert.equal(view.volumes.margin.observations,1);
  assert.deepEqual(view.markets[0].volumes,view.volumes);
  assert.equal(view.volumes.spot.estimatedObservations,1);
}));

test('event-time provider prices precede native references without leaking future or other-deployment observations',() => transaction(async client => {
  await priced(client); await source(client); await projectMarketActivityBatch(client);
  assert.equal((await readMarketActivity(client,query)).volumes.spot.observedUsd,'5');
  const quote = { mint: priceFixture().baseMint,externalMint: priceFixture().baseMint,decimals: 9,
    priceUsd: '3',provider: 'jupiter' as const,sourceTime: '2026-09-02T00:00:06Z',observedAt: '2026-09-02T00:00:06Z' };
  await storeExternalPrices(client,[quote],'c'.repeat(64));
  assert.equal((await readMarketActivity(client,query)).volumes.spot.observedUsd,'5');
  await storeExternalPrices(client,[{ ...quote,sourceTime: '2026-09-01T22:00:00Z',observedAt: '2026-09-01T22:00:00Z' }],query.deploymentIdentitySha256);
  const pricedView = await readMarketActivity(client,query);
  assert.equal(pricedView.volumes.spot.observedUsd,'6');
  assert.equal(pricedView.volumes.spot.estimatedObservations,pin.cluster === 'mainnet-beta' ? 0 : 1); // Mapping a mainnet provider price into devnet is estimated.
  await storeExternalPrices(client,[{ ...quote,priceUsd: '99',sourceTime: '2026-09-02T00:00:11Z',observedAt: '2026-09-02T00:00:11Z' }],query.deploymentIdentitySha256);
  const historical = await readMarketActivity(client,query);
  assert.equal(historical.volumes.spot.observedUsd,'6');
  assert.equal(historical.coverage.selectionHash,pricedView.coverage.selectionHash);
}));

test('latest eligible provider quotes are selected independently per mint with deterministic ties',() => transaction(async client => {
  await priced(client);
  await source(client);
  await source(client,{ fields: { ...activityPayload('SwapExecuted'),asset_in_side: '1',amount_in: '2000000',amount_in_after_fee: '2000000' } });
  await projectMarketActivityBatch(client);
  const quote = { mint: key(112),externalMint: key(112),decimals: 9,priceUsd: '3',provider: 'jupiter' as const,
    sourceTime: '2026-09-02T00:00:06Z',observedAt: '2026-09-02T00:00:06Z' };
  await storeExternalPrices(client,[quote,{ ...quote,provider: 'birdeye',priceUsd: '4' },
    { ...quote,mint: key(113),externalMint: key(113),decimals: 6,priceUsd: '5' },
    { ...quote,sourceTime: '2026-09-02T00:00:08Z',observedAt: '2026-09-02T00:00:11Z',priceUsd: '999' },
  ],query.deploymentIdentitySha256);
  const view = await readMarketActivity(client,query);
  assert.equal(view.swaps,2);
  assert.equal(view.volumes.spot.observedUsd,'18'); // 2 base at $4 plus 2 quote at $5.
  assert.equal(view.volumes.spot.unpricedObservations,0);
}));

test('missing event-time evidence reports a backlog and a bad source rolls back the entire batch',() => transaction(async (client) => {
  await source(client);
  await source(client,{ slot: activitySlot+1,omitStream: true });
  const before = await readMarketActivity(client,query);
  assert.equal(before.coverage.pendingEvents,'2'); assert.equal(before.coverage.projectionComplete,false);
  await rejectsAtSavepoint(client,() => projectMarketActivityBatch(client));
  assert.equal((await readMarketActivity(client,query)).events,0);
}));

test('pre-release captures and activity stay outside the active deployment epoch',() => transaction(async client => {
  const staleBase = { ...historyDeploymentFixture(`fixture-stale-${randomUUID()}`),sourceSlot: pin.historyFirstSlot-1 };
  const stale = { ...staleBase,deploymentIdentitySha256: deploymentIdentityFingerprint(staleBase) };
  await client.query(`INSERT INTO dusk_ingestion.capture_deployments
    (cluster,program_id,idl_hash,protocol_revision,deployment_identity_sha256,envelope)
    VALUES($1,$2,$3,$4,$5,$6)`,[...active,stale.deploymentIdentitySha256,JSON.stringify(stale)]);
  const key = await source(client,{ slot: pin.historyFirstSlot-1 });
  await client.query(`INSERT INTO dusk_ingestion.market_activity_events
    (cluster,program_id,idl_hash,protocol_revision,event_key,observation_id,event_name,market,signature,slot,blockhash,block_time,payload)
    SELECT c.cluster,c.program_id,c.idl_hash,c.protocol_revision,c.event_key,c.observation_id,o.event_name,
      o.decoded_payload->>'market',o.transaction_signature,o.slot,o.blockhash,s.time,o.decoded_payload
    FROM dusk_ingestion.canonical_events c
    JOIN dusk_ingestion.event_observations o USING(cluster,program_id,idl_hash,protocol_revision,event_key,observation_id)
    JOIN dusk_ingestion.event_stream s USING(cluster,program_id,idl_hash,protocol_revision,event_key)
    WHERE c.event_key=$1`,[key]);
  await client.query('DELETE FROM dusk_ingestion.event_stream WHERE event_key=$1',[key]);
  assert.equal(await projectMarketActivityBatch(client),0);
  const deployment = historyDeploymentFixture(`fixture-current-${randomUUID()}`);
  const view = await readMarketActivity(client,{ ...query,deployment,
    deploymentIdentitySha256: deployment.deploymentIdentitySha256 });
  assert.equal(view.events,0); assert.equal(view.coverage.indexedEvents,'0');
  assert.equal(view.coverage.pendingEvents,'0');
}));

test('contradictory event timestamps stop both projection and reads of a previously projected event',() => transaction(async (client) => {
  const key = await source(client);
  assert.equal(await projectMarketActivityBatch(client),1);
  await client.query(`INSERT INTO dusk_ingestion.event_stream
    (time,cluster,program_id,event_name,market,transaction_signature,event_key,slot,payload,idl_hash,protocol_revision)
    SELECT time+interval '1 second',cluster,program_id,event_name,market,transaction_signature,event_key,slot,payload,idl_hash,protocol_revision
    FROM dusk_ingestion.event_stream WHERE event_key=$1`,[key]);
  await assert.rejects(readMarketActivity(client,query),/recorded activity source changed/);
  await rejectsAtSavepoint(client,() => client.query(`INSERT INTO dusk_ingestion.market_activity_events
    SELECT * FROM dusk_ingestion.market_activity_events WHERE event_key=$1`,[key]));
}));

test('the database rejects substituted activity fields and keeps projected records immutable',() => transaction(async (client) => {
  const key = await source(client);
  await rejectsAtSavepoint(client,() => client.query(`INSERT INTO dusk_ingestion.market_activity_events
    (cluster,program_id,idl_hash,protocol_revision,event_key,observation_id,event_name,market,signature,slot,blockhash,block_time,payload)
    SELECT c.cluster,c.program_id,c.idl_hash,c.protocol_revision,c.event_key,c.observation_id,o.event_name,$2,
      o.transaction_signature,o.slot,o.blockhash,s.time,o.decoded_payload
    FROM dusk_ingestion.canonical_events c
    JOIN dusk_ingestion.event_observations o USING(cluster,program_id,idl_hash,protocol_revision,event_key,observation_id)
    JOIN dusk_ingestion.event_stream s USING(cluster,program_id,idl_hash,protocol_revision,event_key)
    WHERE c.event_key=$1`,[key,fixtureKey(1).toBase58()]));
  await projectMarketActivityBatch(client);
  await rejectsAtSavepoint(client,() => client.query('UPDATE dusk_ingestion.market_activity_events SET slot=slot+1 WHERE event_key=$1',[key]));
  await rejectsAtSavepoint(client,() => client.query('DELETE FROM dusk_ingestion.market_activity_events WHERE event_key=$1',[key]));
}));

test('an unpriced trade makes the observed total unknown while retaining the separately labelled valued subtotal',() => transaction(async (client) => {
  await priced(client);
  await source(client,{ slot: activitySlot-10 }); // before the first price capture
  await source(client);
  await projectMarketActivityBatch(client);
  const view = await readMarketActivity(client,query);
  assert.equal(view.metrics.volume.observedUsd,null);
  assert.equal(view.metrics.volume.valuedUsd,'5');
  assert.equal(view.metrics.volume.unpricedObservations,1);
  assert.equal(view.metrics.volume.observations,2);
  assert.equal(view.markets[0].metrics.volume.observedUsd,null);
}));

/** Devnet META/USDC (ogZU): a leverage open is the market's first swap, and
 * its post-swap state prices a later spot sale of the base for the stablecoin.
 * The sale's fee is in the base, so the curve (1.01903572 USDC) prices it
 * ahead of the base's configured $1. */
test('a market\'s first trade needs no earlier snapshot, and a stablecoin leg values each swap',() => transaction(async (client) => {
  const market = fixtureMarket.market,opened = activitySlot-2,openedAt = '2026-09-02T00:00:05Z',trader = fixtureKey(121).toBase58();
  const side = (spot: string) => ({ spot_price_nad: spot,price_ema_nad: '1000000000',swap_fee_growth_index_q64: '0',interest_growth_index_q64: '0' });
  await streamedMarket(client,fixtureMarket,activitySlot-3); // Base has 9 decimals, quote 6.
  await source(client,{ slot: opened,time: openedAt,fields: { market,trader,slot: String(opened),
    asset_in_side: '1',fee_asset_side: '1',amount_in: '912000000',amount_out: '902294590000',gross_amount_out: '902294590000',
    amount_in_after_fee: '909712799',base_fee: '2280000',divergence_fee: '7201',volatility_fee: '0',retained_fee: '0',compounded_fee: '1143600',
    srlp_supply: '20000000000',base_live_reserve: '19097705410000',quote_live_reserve: '20910856399',base: side('1019035720'),quote: side('981319869') } });
  await source(client,{ slot: opened,time: openedAt,name: 'LeveragePositionOpened',fields: { ...activityPayload('LeveragePositionOpened',opened),
    market,metadata: { market,slot: String(opened),signer: trader },collateral_asset_mint: fixtureMarket.baseMint,
    debt_asset_mint: fixtureMarket.quoteMint,collateral_amount: '902294590000' } });
  await source(client,{ fields: { market,trader,asset_in_side: '0',fee_asset_side: '0',amount_in: '5000000000000',amount_out: '4552392015',
    gross_amount_out: '4552392015',amount_in_after_fee: '4986747516000',base_fee: '12500000000',divergence_fee: '565812000',
    volatility_fee: '186672000',retained_fee: '0',compounded_fee: '6626242000' } });
  assert.equal(await projectMarketActivityBatch(client),3);
  const view = await readMarketActivity(client,{ ...query,market });
  assert.equal(view.events,3); assert.equal(view.swaps,2);
  assert.deepEqual(view.metrics.volume,{ observedUsd: '5464.392015',valuedUsd: '5464.392015',unpricedObservations: 0,observations: 2,estimatedObservations: 2 });
  assert.equal(view.metrics.swapFees.observedUsd,'15.79195557472848');
  // No snapshot precedes the open, so its collateral keeps the configured $1.
  assert.equal(view.volumes.margin.observedUsd,'902.29459');
  // A base quote recorded before the open also prices it without a snapshot,
  // while the stablecoin keeps its peg instead of that quote times the curve.
  await storeExternalPrices(client,[{ mint: fixtureMarket.baseMint,externalMint: fixtureMarket.baseMint,decimals: 9,priceUsd: '2',
    provider: 'jupiter' as const,sourceTime: '2026-09-02T00:00:01Z',observedAt: '2026-09-02T00:00:01Z' }],query.deploymentIdentitySha256);
  const quoted = await readMarketActivity(client,{ ...query,market });
  assert.equal(quoted.volumes.margin.observedUsd,'1804.58918');
  assert.equal(quoted.metrics.swapFees.observedUsd,'28.792169');
  assert.equal(quoted.metrics.volume.observedUsd,'5464.392015');
}));

/** Devnet META/USDC (3A9o): the curve quotes the base at 0.258440303 USDC,
 * well below its configured $1. */
test('a stablecoin-quoted curve values margin and fees in the base ahead of its configured demo price',() => transaction(async (client) => {
  const market = fixtureMarket.market,trader = fixtureKey(121).toBase58();
  await streamedMarket(client,fixtureMarket,activitySlot-10);
  await streamedSwapSnapshot(client,{ market,slot: activitySlot-9,time: '2026-09-01T23:59:59.000Z',
    baseSpotNad: 258_440_303n,quoteSpotNad: 3_869_365_530n });
  await source(client,{ name: 'LeveragePositionClosed',fields: { ...activityPayload('LeveragePositionClosed'),market,
    metadata: { market,slot: String(activitySlot),signer: trader },collateral_asset_mint: fixtureMarket.baseMint,
    debt_asset_mint: fixtureMarket.quoteMint,collateral_sold: '1000000000000' } });
  // A sale of two base for five USDC, paying one base in fees.
  await source(client,{ fields: { ...activityPayload(),market,fee_asset_side: '0',amount_in_after_fee: '1000000000',
    base_fee: '1000000000',divergence_fee: '0',volatility_fee: '0',retained_fee: '0',compounded_fee: '0' } });
  await projectMarketActivityBatch(client);
  const view = await readMarketActivity(client,{ ...query,market });
  assert.equal(view.events,2);
  assert.deepEqual(view.volumes.margin,{ observedUsd: '258.440303',valuedUsd: '258.440303',unpricedObservations: 0,observations: 1,estimatedObservations: 1 });
  assert.equal(view.metrics.swapFees.observedUsd,'0.258440303');
  assert.equal(view.metrics.volume.observedUsd,'5');
  assert.equal(view.metrics.reportedInterest.observedUsd,'0.25');
}));

test('prior swaps can use the ordered stream index and exclude processed observations',() => transaction(async client => {
  await source(client,{ slot: activitySlot-3,commitment: 'finalized' });
  const confirmed = await source(client,{ slot: activitySlot-2,commitment: 'confirmed' });
  await source(client,{ slot: activitySlot-1,commitment: 'processed' });
  // Isolate the swap side of streamed_market_snapshots. A plan for the full
  // view can mention the same index just for the MarketCreated lookup.
  const prior = `SELECT event_key FROM dusk_ingestion.streamed_events
    WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4
      AND event_name='SwapExecuted' AND slot<$5 AND time<=$6
    ORDER BY slot DESC,observation_id DESC LIMIT 1`;
  const params = [...active,activitySlot,activityTime];
  assert.deepEqual((await client.query(prior,params)).rows,[{ event_key: confirmed }]);
  // Check availability of the ordered path independently of fixture size.
  await client.query('SET LOCAL enable_sort=off; SET LOCAL enable_incremental_sort=off');
  const plan = await client.query('EXPLAIN (COSTS OFF, FORMAT JSON) '+prior,params);
  assert.match(JSON.stringify(plan.rows),/dusk_streamed_state_events/);
}));

test('old prior-slot snapshots value quiet markets, while same-slot and future-time snapshots cannot',() => transaction(async (client) => {
  await priced(client);
  await source(client); await projectMarketActivityBatch(client);
  await streamedSwapSnapshot(client,{ slot: activitySlot,time: '2026-09-02T00:00:09Z',baseSpotNad: 5_000_000_000n });
  await streamedSwapSnapshot(client,{ slot: activitySlot-2,time: '2026-09-02T00:00:11Z',baseSpotNad: 10_000_000_000n });
  assert.equal((await readMarketActivity(client,query)).metrics.volume.observedUsd,'5');
}));

test('a prior-slot native snapshot remains usable after more than one quiet hour',() => transaction(async client => {
  await priced(client,{ time: '2026-09-01T22:00:00Z' });
  await source(client); await projectMarketActivityBatch(client);
  assert.equal((await readMarketActivity(client,query)).metrics.volume.observedUsd,'5');
}));

test('all-time and bounded activity resolve replayed prices per market at microsecond precision',() => transaction(async client => {
  const other = key(125),at = (us: number) => `2026-09-02T00:00:10.12345${us}Z`;
  await source(client,{ time: at(6) });
  await source(client,{ slot: activitySlot+1,time: at(7) });
  await source(client,{ time: at(6),fields: { ...activityPayload(),market: other } });
  assert.equal(await projectMarketActivityBatch(client),3);
  // These snapshots are canonical even while their activity projection is pending.
  // The first trade can use the second observation but not the third, one µs later.
  for (const [us,price] of [[5,1],[6,3],[7,8]]) {
    await streamedSwapSnapshot(client,{ slot: activitySlot-2,time: at(us),baseSpotNad: BigInt(price)*1_000_000_000n });
  }
  await streamedSwapSnapshot(client,{ slot: activitySlot-1,market: other,time: at(5),baseSpotNad: 4_000_000_000n });
  for (const since of [undefined,at(6)]) {
    const view = await readMarketActivity(client,{ ...query,market: undefined,since });
    assert.equal(view.events,3);
    assert.equal(view.coverage.pendingEvents,'4');
    assert.equal(view.markets.find(m => m.market===activityMarket)?.metrics.volume.observedUsd,'22');
    assert.equal(view.markets.find(m => m.market===other)?.metrics.volume.observedUsd,'8');
    assert.equal(view.metrics.volume.observedUsd,'30');
  }
}));

test('500-row pages price one selection and retain same-slot events and partial coverage',() => transaction(async (client) => {
  await priced(client);
  for (let i=0;i<503;i++) await source(client);
  assert.equal(await projectMarketActivityBatch(client),500);
  const partial = await readMarketActivity(client,query);
  assert.equal(partial.events,500); assert.equal(partial.coverage.projectionComplete,false);
  assert.equal(partial.coverage.pendingEvents,'3');
  assert.equal(await projectMarketActivityBatch(client),3);
  assert.equal(await projectMarketActivityBatch(client),0);
  const view = await readMarketActivity(client,query);
  assert.equal(view.events,503); assert.equal(view.swaps,503);
  assert.equal(view.metrics.volume.observedUsd,'2515');
  assert.equal(view.metrics.swapFees.observedUsd,'65.39');
  assert.equal(view.coverage.projectionComplete,true);

  const original = client.query.bind(client);
  let valuationQueries = 0;
  client.query = (async (text: string,values?: unknown[]) => {
    if (text.includes('dusk_ingestion.price_observations')) valuationQueries++;
    return original(text,values);
  }) as typeof client.query;
  try {
    const all = await readMarketActivity(client,{ until: query.until,deploymentIdentitySha256: query.deploymentIdentitySha256 });
    assert.equal(all.events,504); // includes the opening snapshot
    assert.equal(valuationQueries,1);
  } finally { client.query = original; }
}));

test('a cancelled statistics read closes its cursor without returning partial totals',() => transaction(async client => {
  await source(client);
  await projectMarketActivityBatch(client);
  const original = client.query.bind(client),controller = new AbortController();
  client.query = (async (text: string,values?: unknown[]) => {
    const result = await original(text,values);
    if (text.startsWith('FETCH')) controller.abort();
    return result;
  }) as typeof client.query;
  try {
    await assert.rejects(readMarketActivity(client,query,controller.signal),{ name: 'AbortError' });
  } finally { client.query = original; }
  assert.equal((await readMarketActivity(client,query)).events,1);
}));

/** Register the release as the daemon does and return its registration time. */
async function registerRelease(client: PoolClient) {
  const body = JSON.stringify({ revision: pin.revision,cluster: { name: pin.cluster,genesisHash: pin.genesisHash },
    programs: [pin.dusk,pin.leverageDelegate].map(p => ({ name: p.name,programId: p.programId,binary: { sha256: p.binarySha256 },
      idl: { canonicalSha256: p.idlCanonicalSha256 },deployment: p.deployment })) });
  await client.query('SELECT dusk_ingestion.record_deployment_interval($1,$2,$3,$4,$5,$6)',
    [pin.cluster,pin.revision,pin.historyFirstSlot,pin.historyFirstSlot+100,createHash('sha256').update(body).digest('hex'),body]);
  return (await client.query<{ registered_at: Date }>('SELECT registered_at FROM dusk_ingestion.deployment_intervals WHERE cluster=$1 AND protocol_revision=$2',
    [pin.cluster,pin.revision])).rows[0].registered_at;
}
async function cursor(client: PoolClient,stream: string,time: Date) {
  await client.query(`INSERT INTO dusk_ingestion.ingestion_cursors(cluster,program_id,idl_hash,protocol_revision,stream_name,commitment,next_slot,updated_at)
    VALUES($1,$2,$3,$4,$5,'confirmed',$6,$7)`,[...active,stream,pin.historyFirstSlot,time]);
}

test('the stream cursor covers windows from the release registration to its time',() => transaction(async client => {
  const registered = await registerRelease(client),at = (ms: number) => new Date(registered.getTime()+ms).toISOString();
  const window = { ...query,since: at(1),until: at(19) };
  assert.equal((await readMarketActivity(client,window)).coverage.historyScan,null);
  // A retired poller's cursor is not coverage, however recent.
  await cursor(client,'finalized-signature-poll',new Date(registered.getTime()+10));
  assert.equal((await readMarketActivity(client,window)).coverage.historyScan,null);
  await new Promise(resolve => setTimeout(resolve,30));
  await cursor(client,'helius-atlas-ws',new Date(registered.getTime()+20));
  const covered = await readMarketActivity(client,window);
  assert.deepEqual(covered.coverage.historyScan,{ basis: 'confirmed-stream.v1',firstSlot: String(pin.historyFirstSlot),
    throughSlot: String(pin.historyFirstSlot),releaseBlockTime: registered.toISOString(),throughBlockTime: at(20),completedAt: at(20) });
  assert.equal(covered.coverage.historyRangeComplete,true);
  assert.equal((await readMarketActivity(client,{ ...window,until: at(20) })).coverage.historyRangeComplete,false);
  assert.equal((await readMarketActivity(client,{ ...window,since: at(0) })).coverage.historyRangeComplete,false);
  // A cursor ahead of this host's clock claims no more than now.
  await client.query(`UPDATE dusk_ingestion.ingestion_cursors SET updated_at=now()+interval '1 minute' WHERE stream_name='helius-atlas-ws'`);
  const skewed = await readMarketActivity(client,window);
  assert.ok(Date.parse(skewed.coverage.historyScan!.throughBlockTime)<=Date.now());
}));

test('selection identity binds market and normalized time filters, including empty windows',() => transaction(async (client) => {
  const first = await readMarketActivity(client,query);
  const equivalent = await readMarketActivity(client,{ ...query,since: '2026-09-02T00:00:00.000Z' });
  assert.equal(first.coverage.selectionHash,equivalent.coverage.selectionHash);
  const other = await readMarketActivity(client,{ ...query,market: fixtureKey(1).toBase58() });
  assert.notEqual(first.coverage.selectionHash,other.coverage.selectionHash);
  assert.equal(first.events,0); assert.equal(first.coverage.historyRangeComplete,false);
  await assert.rejects(readMarketActivity(client,{ ...query,since: '2026-09-03T00:00:00Z' }),/time range/);
  await assert.rejects(readMarketActivity(client,{ ...query,deploymentIdentitySha256: '' }),/time range/);
  await assert.rejects(readMarketActivity(client,{ ...query,market: 'invalid' }));
}));


test('a captured market creation proves its trailing-day totals before the first complete release day',() => transaction(async client => {
  const registered = await registerRelease(client),at = (ms: number) => new Date(registered.getTime()+ms).toISOString();
  await source(client,{ name: 'MarketCreated',slot: activitySlot-1,time: at(2),fields: { market: activityMarket,
    base_mint: key(112),quote_mint: key(113),base_decimals: '9',quote_decimals: '6',
    srlp_mint: key(114),base_hlp_mint: key(115),quote_hlp_mint: key(116),config: {} } });
  await source(client,{ time: at(5) }); await projectMarketActivityBatch(client);
  await new Promise(resolve => setTimeout(resolve,30));
  await cursor(client,'helius-atlas-ws',new Date(registered.getTime()+20));
  await client.query(`UPDATE dusk_ingestion.ingestion_cursors SET next_slot=$1,last_observed_slot=$2
    WHERE cluster=$3 AND protocol_revision=$4 AND stream_name='helius-atlas-ws'`,[activitySlot+2,activitySlot+1,pin.cluster,pin.revision]);
  const request = { ...query,since: at(-86400_000),until: at(19) };
  const result = await readMarketActivity(client,request);
  assert.equal(result.coverage.historyRangeComplete,false);
  assert.deepEqual(result.markets[0].history,{ createdSlot: String(activitySlot-1),createdAt: at(2),completeFromCreation: true });
  assert.equal((await readMarketActivity(client,{ ...request,until: at(20) })).markets[0].history?.completeFromCreation,false);
}));

test('a full activity batch uses one insert and retains every exact source',()=>transaction(async client=>{
  for(let i=0;i<500;i++)await source(client,{slot:activitySlot+i,time:'2026-09-02T00:00:10.123456Z'});
  const original=client.query.bind(client);let writes=0;
  client.query=(async(text:string,values?:any[])=>{if(/^INSERT INTO dusk_ingestion\.market_activity_events/.test(text))writes++;return original(text,values);}) as typeof client.query;
  const began=performance.now();
  try {
    const count=await projectMarketActivityBatch(client);
    console.log(JSON.stringify({activityBatch:count,insertStatements:writes,persistenceMs:Math.round(performance.now()-began)}));
    assert.equal(count,500);assert.equal(writes,1);
    const result=await original(`SELECT count(*)::int AS n,count(*) FILTER(WHERE to_char(block_time AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US')='2026-09-02 00:00:10.123456')::int AS precise
      FROM dusk_ingestion.market_activity_events WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4 AND slot BETWEEN $5 AND $6`,[...active,activitySlot,activitySlot+499]);
    assert.deepEqual(result.rows[0],{n:500,precise:500});assert.equal(await projectMarketActivityBatch(client),0);
  } finally {client.query=original;}
}));

test('an invalid later source rejects the page before any activity insert',()=>transaction(async client=>{
  await source(client);await source(client,{slot:activitySlot+1,omitStream:true});
  await assert.rejects(projectMarketActivityBatch(client),/FINALIZED_INVARIANT/);
  assert.equal((await client.query('SELECT count(*)::int AS n FROM dusk_ingestion.market_activity_events WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4',active)).rows[0].n,0);
}));
