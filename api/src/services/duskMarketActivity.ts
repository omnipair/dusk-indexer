import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { PoolClient } from 'pg';
import { PublicKey } from '@solana/web3.js';
import pool from '../config/database';
import { loadPinnedProtocol } from '../config/duskProtocol';
import { ACTIVITY_EVENTS, ACTIVITY_METRICS, ActivityMetric, ActivityPriceBasis, ActivityExternalPrice, activityPriceBasis, parseActivityEvent, swapVolumeBasis, valueActivityAmounts } from './duskActivityMath';
import { formatUsd, usdUnits } from './duskPortfolioMath';
import { activePriceReferences, projectObservedPrices, projectReferencePrices } from './duskPriceMath';
import { HistoryDeploymentQuery, historyDeploymentIdentities } from './duskHistoryDeployment';
import { historyScanCovers, marketCreationCovers, readHistoryScan } from './duskHistoryCoverage';

const identity = (pin = loadPinnedProtocol()) => {
  return [pin.cluster,pin.dusk.programId,pin.dusk.idlCanonicalSha256,pin.revision];
};
function activeSwapBasis() {
  loadPinnedProtocol(); // Verifies the IDL hash before choosing its event contract.
  return swapVolumeBasis(JSON.parse(readFileSync(resolve(process.env.DUSK_PROTOCOL_DIR?.trim()
    || resolve(__dirname,'../../../protocol'),'idl/dusk.json'),'utf8')));
}
interface ActivitySource {
  event_key: string; observation_id: string; signature: string; slot: string;
  event_name: string; market: string; blockhash: string; block_time: Date; block_time_exact: string; payload: unknown;
}

/** Replay and live ingestion share this source-keyed, replica-serialized path. */
export async function projectMarketActivityBatch(client: PoolClient,limit = 500): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit<1 || limit>500) throw new Error('Invalid activity batch limit');
  const pin = loadPinnedProtocol(),active = identity(pin),swapBasis = activeSwapBasis();
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`dusk:market-activity:${JSON.stringify(active)}`]);
  const result = await client.query<ActivitySource & { stream_count: string; matching_count: string }>(`
    SELECT c.event_key,o.observation_id::text,o.event_name,o.transaction_signature AS signature,o.slot::text,
      o.blockhash,o.decoded_payload AS payload,o.decoded_payload->>'market' AS market,
      history.block_time,history.block_time::text AS block_time_exact,history.stream_count,history.matching_count
    FROM dusk_ingestion.canonical_events c
    JOIN dusk_ingestion.event_observations o USING(cluster,program_id,idl_hash,protocol_revision,event_key,observation_id)
    LEFT JOIN LATERAL (SELECT min(s.time) AS block_time,count(*)::text AS stream_count,
      count(*) FILTER(WHERE s.event_name=o.event_name AND s.slot=o.slot AND s.transaction_signature=o.transaction_signature
        AND s.market=o.decoded_payload->>'market' AND s.payload=o.decoded_payload)::text AS matching_count
      FROM dusk_ingestion.event_stream s WHERE
        (s.cluster,s.program_id,s.idl_hash,s.protocol_revision,s.event_key)=(c.cluster,c.program_id,c.idl_hash,c.protocol_revision,c.event_key)) history ON true
    WHERE c.cluster=$1 AND c.program_id=$2 AND c.idl_hash=$3 AND c.protocol_revision=$4
      AND c.commitment IN ('confirmed','finalized') AND o.commitment=c.commitment
      AND o.slot >= $5 AND o.event_name=ANY($6::text[])
      AND NOT EXISTS(SELECT 1 FROM dusk_ingestion.market_activity_events a WHERE
        (a.cluster,a.program_id,a.idl_hash,a.protocol_revision,a.event_key)=(c.cluster,c.program_id,c.idl_hash,c.protocol_revision,c.event_key))
    ORDER BY o.slot,c.event_key LIMIT $7`,[...active,pin.historyFirstSlot,ACTIVITY_EVENTS,limit]);
  const events = result.rows.map(row => {
    if (row.stream_count !== '1' || row.matching_count !== '1' || !(row.block_time instanceof Date) || !Number.isFinite(row.block_time.getTime()) || typeof row.block_time_exact !== 'string')
      throw new Error('FINALIZED_INVARIANT: activity event lacks one matching event-time record');
    const parsed = parseActivityEvent(row.event_name,row.payload,row.slot,swapBasis);
    return { event_key: row.event_key,observation_id: row.observation_id,event_name: row.event_name,
      market: parsed.market,signature: row.signature,slot: row.slot,blockhash: row.blockhash,
      block_time: row.block_time_exact,payload: row.payload };
  });
  // Validate the entire page before writing; PostgreSQL source guards still
  // authenticate every inserted row. Keep timestamp text at native precision.
  if (events.length) await client.query(`INSERT INTO dusk_ingestion.market_activity_events
    (cluster,program_id,idl_hash,protocol_revision,event_key,observation_id,event_name,market,signature,slot,blockhash,block_time,payload)
    SELECT $1,$2,$3,$4,e.event_key,e.observation_id,e.event_name,e.market,e.signature,e.slot,e.blockhash,e.block_time,e.payload
    FROM jsonb_to_recordset($5::jsonb) AS e(event_key text,observation_id bigint,event_name text,market text,
      signature text,slot bigint,blockhash text,block_time timestamptz,payload jsonb)`,[...active,JSON.stringify(events)]);
  return result.rows.length;
}
export async function projectFinalizedMarketActivity(limit = 500) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const count = await projectMarketActivityBatch(client,limit);
    await client.query('COMMIT');
    return count;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

export interface MarketActivityQuery extends HistoryDeploymentQuery { since?: string; until: string; market?: string }
type MetricAccumulator = { valued: bigint; unpriced: number; observations: number; estimated: number };
function emptyMetrics() {
  return Object.fromEntries(ACTIVITY_METRICS.map((metric) => [metric,{ valued: 0n,unpriced: 0,observations: 0,estimated: 0 }])) as Record<ActivityMetric,MetricAccumulator>;
}
function metricResponse(metrics: ReturnType<typeof emptyMetrics>) {
  return Object.fromEntries(ACTIVITY_METRICS.map((metric) => {
    const amount = metrics[metric];
    return [metric,{ observedUsd: amount.unpriced ? null : formatUsd(amount.valued),valuedUsd: formatUsd(amount.valued),
      unpricedObservations: amount.unpriced,observations: amount.observations,estimatedObservations: amount.estimated }];
  })) as Record<ActivityMetric,{ observedUsd: string | null; valuedUsd: string; unpricedObservations: number; observations: number; estimatedObservations: number }>;
}

function volumeResponse(metrics: ReturnType<typeof emptyMetrics>) {
  const response = metricResponse(metrics);
  return { spot: response.volume,credit: response.creditVolume,margin: response.marginVolume };
}

type PricedActivity = Omit<ActivitySource,'signature' | 'block_time_exact'> & {
  price_key: string | null; price_slot: string | null; price_time: Date | null;
  price_payload: unknown; market_created: unknown; external_prices: ActivityExternalPrice[];
};

// Sort and price the selection once. A LIMIT on the joined query used to
// value the entire remaining history before sorting each 500-row page.
const activityCursor = `
  DECLARE activity_rows NO SCROLL CURSOR FOR
  WITH selected AS MATERIALIZED (
    SELECT event_key,market,slot,block_time FROM dusk_ingestion.market_activity_events
    WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4
      AND slot >= $5 AND ($6::timestamptz IS NULL OR block_time>=$6) AND block_time<=$7
      AND ($8::text IS NULL OR market=$8)
  ), bounds AS MATERIALIZED (
    -- A bounded window still needs a price before its first event. Keep the
    -- last slot eligible for every event, plus all later slots in case of replay.
    SELECT w.market,w.last_slot,CASE WHEN $6::timestamptz IS NOT NULL THEN (
      SELECT s.slot FROM dusk_ingestion.streamed_market_snapshots s
      WHERE s.cluster=$1 AND s.program_id=$2 AND s.idl_hash=$3 AND s.protocol_revision=$4
        AND s.market=w.market AND s.slot<w.first_slot AND s.time<=w.first_time
      ORDER BY s.slot DESC LIMIT 1
    ) END AS seed_slot
    FROM (SELECT market,min(slot) AS first_slot,max(slot) AS last_slot,min(block_time) AS first_time
      FROM selected GROUP BY market) w
  ), snapshots AS MATERIALIZED (
    -- One unique sequence across markets lets both joins use just seq.
    SELECT s.market,s.slot,s.time,s.event_key,s.payload,
      row_number() OVER (ORDER BY s.market,s.slot,s.observation_id) AS seq
    FROM bounds b JOIN dusk_ingestion.streamed_market_snapshots s ON s.market=b.market
    WHERE s.cluster=$1 AND s.program_id=$2 AND s.idl_hash=$3 AND s.protocol_revision=$4
      AND s.slot>=COALESCE(b.seed_slot,0) AND s.slot<b.last_slot AND s.time<=$7
  ), timeline AS (
    SELECT market,slot,event_key,block_time,NULL::bigint AS seq FROM selected
    UNION ALL
    SELECT market,slot,NULL,NULL,seq FROM snapshots
  ), prior AS (
    -- All events in the same slot see the same strictly earlier swaps.
    SELECT *,max(seq) OVER (PARTITION BY market ORDER BY slot
      RANGE BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_seq
    FROM timeline
  ), matched AS MATERIALIZED (
    -- Replay can put an earlier slot after the event in wall-clock time.
    -- Only then search back for the last eligible price, at native precision.
    SELECT e.event_key,CASE WHEN p.time>e.block_time THEN (
      SELECT max(s.seq) FROM snapshots s
      WHERE s.market=e.market AND s.seq<e.prior_seq AND s.time<=e.block_time
    ) ELSE e.prior_seq END AS price_seq
    FROM prior e LEFT JOIN snapshots p ON p.seq=e.prior_seq
    WHERE e.event_key IS NOT NULL
  )
    SELECT a.event_key,a.observation_id::text,a.slot::text,a.blockhash,a.event_name,a.market,a.block_time,a.payload,
      p.event_key AS price_key,p.slot::text AS price_slot,p.time AS price_time,
      p.payload AS price_payload,m.payload AS market_created,COALESCE(external.quotes,'[]'::jsonb) AS external_prices
    FROM matched e
    JOIN dusk_ingestion.market_activity_events a ON a.event_key=e.event_key
      AND a.cluster=$1 AND a.program_id=$2 AND a.idl_hash=$3 AND a.protocol_revision=$4
    LEFT JOIN snapshots p ON p.seq=e.price_seq
    LEFT JOIN dusk_ingestion.streamed_markets m
      ON (m.cluster,m.program_id,m.idl_hash,m.protocol_revision,m.market)=(a.cluster,a.program_id,a.idl_hash,a.protocol_revision,a.market)
    LEFT JOIN LATERAL (SELECT jsonb_agg(prices) AS quotes FROM (
      SELECT latest.* FROM (SELECT DISTINCT unnest(ARRAY[m.base_mint,m.quote_mint]) AS mint) assets
      CROSS JOIN LATERAL (
      SELECT x.observation_id::text AS "observationId",x.mint,x.decimals,x.price_usd::text AS "priceUsd",
        (x.cluster<>'mainnet-beta') AS estimated,
        to_char(x.source_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "sourceTime",
        to_char(x.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "observedAt"
      FROM dusk_ingestion.price_observations x
      WHERE (x.cluster,x.program_id,x.idl_hash,x.protocol_revision)=(a.cluster,a.program_id,a.idl_hash,a.protocol_revision)
        AND x.mint=assets.mint AND x.quality='external-observation'
        AND (x.source LIKE 'dusk-provider.v1:jupiter:%' OR x.source LIKE 'dusk-provider.v1:birdeye:%')
        AND x.source_evidence->>'basis'='dusk-provider.v1' AND x.source_evidence->>'sourceCluster'='mainnet-beta'
        AND x.source_evidence->>'deploymentIdentitySha256'=ANY($9::text[])
        AND x.source_time<=a.block_time AND x.observed_at<=a.block_time
      ORDER BY x.source_time DESC,x.observation_id DESC LIMIT 1) latest) prices) external ON true
    ORDER BY a.slot,a.event_key`;

/** Caller owns a repeatable-read transaction. Range coverage is the stream's cursor. */
export async function readMarketActivity(client: PoolClient,options: MarketActivityQuery,signal?: AbortSignal) {
  signal?.throwIfAborted();
  const pin = loadPinnedProtocol(),active = identity(pin),swapBasis = activeSwapBasis();
  if (!/^[0-9a-f]{64}$/.test(options.deploymentIdentitySha256) || !Number.isFinite(Date.parse(options.until)) || options.since && (!Number.isFinite(Date.parse(options.since)) || Date.parse(options.since)>Date.parse(options.until)))
    throw new Error('Invalid native activity time range');
  if (options.market !== undefined && new PublicKey(options.market).toBase58() !== options.market)
    throw new Error('Invalid native activity market');
  const deployments = await historyDeploymentIdentities(client,options,pin);
  const historyScan = await readHistoryScan(client);
  const changedSource = await client.query(`SELECT 1 FROM dusk_ingestion.market_activity_events a
    WHERE a.cluster=$1 AND a.program_id=$2 AND a.idl_hash=$3 AND a.protocol_revision=$4 AND a.slot >= $5 AND (
      NOT EXISTS(SELECT 1 FROM dusk_ingestion.canonical_events c WHERE
        (c.cluster,c.program_id,c.idl_hash,c.protocol_revision,c.event_key,c.observation_id)=
        (a.cluster,a.program_id,a.idl_hash,a.protocol_revision,a.event_key,a.observation_id) AND c.commitment IN ('confirmed','finalized'))
      OR (SELECT count(*) FROM dusk_ingestion.event_stream s WHERE
        (s.cluster,s.program_id,s.idl_hash,s.protocol_revision,s.event_key)=
        (a.cluster,a.program_id,a.idl_hash,a.protocol_revision,a.event_key))<>1
      OR NOT EXISTS(SELECT 1 FROM dusk_ingestion.event_stream s WHERE
        (s.cluster,s.program_id,s.idl_hash,s.protocol_revision,s.event_key,s.slot,s.time,s.payload)=
        (a.cluster,a.program_id,a.idl_hash,a.protocol_revision,a.event_key,a.slot,a.block_time,a.payload)
        AND s.event_name=a.event_name AND s.transaction_signature=a.signature AND s.market=a.market)
    ) LIMIT 1`,[...active,pin.historyFirstSlot]);
  if (changedSource.rowCount) throw new Error('FINALIZED_INVARIANT: recorded activity source changed');
  const coverage = await client.query<{ indexed: string; projected: string; first_slot: string | null; last_slot: string | null }>(`
    SELECT count(*)::text AS indexed,count(a.event_key)::text AS projected,min(o.slot)::text AS first_slot,max(o.slot)::text AS last_slot
    FROM dusk_ingestion.canonical_events c
    JOIN dusk_ingestion.event_observations o USING(cluster,program_id,idl_hash,protocol_revision,event_key,observation_id)
    LEFT JOIN dusk_ingestion.market_activity_events a USING(cluster,program_id,idl_hash,protocol_revision,event_key,observation_id)
    WHERE c.cluster=$1 AND c.program_id=$2 AND c.idl_hash=$3 AND c.protocol_revision=$4
      AND c.commitment IN ('confirmed','finalized') AND o.commitment=c.commitment
      AND o.slot >= $5 AND o.event_name=ANY($6::text[])`,[...active,pin.historyFirstSlot,ACTIVITY_EVENTS]);
  const all = emptyMetrics(),byMarket = new Map<string,{ metrics: ReturnType<typeof emptyMetrics>; swaps: number; events: number }>();
  const prices = new Map<string,ActivityPriceBasis>();
  const digest = createHash('sha256').update(JSON.stringify([active,options.deploymentIdentitySha256,
    options.since ? new Date(options.since).toISOString() : null,new Date(options.until).toISOString(),options.market ?? null]));
  let count = 0,swaps = 0,firstSourceSlot: string | null = null,lastSourceSlot: string | null = null;
  const references = activePriceReferences();
  signal?.throwIfAborted();
  await client.query(activityCursor,[...active,pin.historyFirstSlot,options.since ?? null,options.until,options.market ?? null,deployments]);
  // The caller rolls back this transaction (and the cursor) on errors.
  while (!signal?.aborted) {
    const page = await client.query<PricedActivity>('FETCH FORWARD 500 FROM activity_rows');
    if (!page.rows.length || signal?.aborted) break;
    for (const row of page.rows) {
      let basis: ActivityPriceBasis | null = null;
      if (row.price_key && row.price_time && row.price_slot) {
        basis = prices.get(row.price_key) ?? null;
        if (!basis) {
          const projected = projectObservedPrices({ pin: loadPinnedProtocol(),observation: row.price_payload,
            blockTime: row.price_time.toISOString(),references });
          basis = { capture: { id: row.price_key,slot: Number(row.price_slot),blockTime: row.price_time.toISOString() },
            bound: projected.bound,prices: projected.prices,spotPrices: projected.spotPrices,
            spotPricesE18: projected.spotPricesE18,stablecoins: projected.stablecoins };
          prices.set(row.price_key,basis);
        }
      } else if (row.market_created) {
        // Before a market's first swap no snapshot quotes its spot price, but
        // its mints' own references and provider quotes still apply.
        const projected = projectReferencePrices({ pin: loadPinnedProtocol(),market: row.market_created,
          blockTime: row.block_time.toISOString(),references });
        basis = { capture: null,bound: projected.bound,prices: projected.prices,stablecoins: projected.stablecoins };
      }
      const parsed = parseActivityEvent(row.event_name,row.payload,row.slot,swapBasis);
      if (parsed.market !== row.market) throw new Error('FINALIZED_INVARIANT: activity market changed');
      if (basis) basis = activityPriceBasis(basis,row.external_prices,row.block_time.toISOString());
      const metrics = valueActivityAmounts(parsed.amounts,basis,Number(row.slot),row.block_time.toISOString());
      const market = byMarket.get(row.market) ?? { metrics: emptyMetrics(),swaps: 0,events: 0 };
      byMarket.set(row.market,market);
      for (const value of metrics) {
        for (const target of [all[value.metric],market.metrics[value.metric]]) {
          target.observations++;
          if (value.usd === null) target.unpriced++;
          else { target.valued += usdUnits(value.usd); if (value.priceQuality && value.priceQuality !== 'external-observation') target.estimated++; }
        }
      }
      market.events++; count++;
      if (parsed.hasSwap) { market.swaps++; swaps++; }
      firstSourceSlot ??= row.slot; lastSourceSlot = row.slot;
      digest.update(JSON.stringify([row.event_key,row.observation_id,row.blockhash,row.block_time.toISOString(),metrics]));
    }
    if (page.rows.length<500) break;
    prices.clear();
  }
  await client.query('CLOSE activity_rows');
  signal?.throwIfAborted();
  const created = await client.query<{ market: string; createdAt: string; createdSlot: string }>(`
    SELECT market,created_slot::text AS "createdSlot",
      to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
    FROM dusk_ingestion.streamed_markets WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4
      AND market=ANY($5::text[]) AND created_at<=$6::timestamptz ORDER BY market`,[...active,[...byMarket.keys()],options.until]);
  const creations = new Map(created.rows.map(row => [row.market,{ createdAt: row.createdAt,createdSlot: row.createdSlot }]));
  const summary = coverage.rows[0];
  digest.update(JSON.stringify(historyScan));
  digest.update(JSON.stringify(created.rows));
  return {
    schemaVersion: 'dusk-market-activity.v1' as const,
    window: { since: options.since ? new Date(options.since).toISOString() : null,until: new Date(options.until).toISOString() },
    metrics: metricResponse(all),volumes: volumeResponse(all),events: count,swaps,
    markets: [...byMarket].sort(([a],[b]) => a.localeCompare(b)).map(([market,value]) => ({ market,metrics: metricResponse(value.metrics),volumes: volumeResponse(value.metrics),events: value.events,swaps: value.swaps,
      ...(creations.has(market) ? { history: { ...creations.get(market)!,
        completeFromCreation: summary.indexed === summary.projected && marketCreationCovers(historyScan,creations.get(market),options.until) } } : {}) })),
    coverage: { cluster: active[0],programId: active[1],idlSha256: active[2],protocolRevision: active[3],commitment: 'confirmed' as const,
      deploymentIdentitySha256: options.deploymentIdentitySha256,basis: 'recorded-economic-events.v1' as const,
      historyRangeComplete: summary.indexed === summary.projected && historyScanCovers(historyScan,options.since,options.until),historyScan,
      totalInterestAccrualAvailable: false as const,feeAllocationAvailable: false as const,
      priceBasis: 'latest-observed-prior-slot.v1' as const,volumeBasis: 'product-volumes.v1' as const,valuationBasis: 'provider-then-onchain.v1' as const,swapVolumeBasis: swapBasis,
      indexedEvents: summary.indexed,projectedEvents: summary.projected,pendingEvents: (BigInt(summary.indexed)-BigInt(summary.projected)).toString(),
      projectionComplete: summary.indexed === summary.projected,firstSourceSlot,lastSourceSlot,
      selectionHash: digest.digest('hex') },
  };
}

export async function listMarketActivity(options: MarketActivityQuery,signal?: AbortSignal) {
  signal?.throwIfAborted();
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await readMarketActivity(client,options,signal);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
