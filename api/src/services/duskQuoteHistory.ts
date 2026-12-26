import { timedClientQuery } from '../utils/dbQuery';
import { PublicKey } from '@solana/web3.js';
import { PoolClient } from 'pg';
import { analyticsRead, snapshotVersion } from './duskAnalytics';
import { canonicalJson, DuskPinnedProtocol, loadPinnedProtocol, sha256 } from '../config/duskProtocol';
import { StoredPriceCapture, verifyStoredPriceCapture } from './duskPrices';
import { QuoteCache } from './duskQuoteCache';
import { HistoryDeploymentQuery, historyDeploymentIdentities } from './duskHistoryDeployment';
import { validHistoryUntil } from './duskHistoryTime';

export interface QuoteHistoryQuery extends HistoryDeploymentQuery {
  market: string;
  side: 'base' | 'quote';
  since: string;
  until: string;
  resolutionSeconds: number;
}
const RESOLUTIONS = [60,300,900,3600,14400,86400];
const invalid = (): never => { throw Object.assign(new Error('Invalid native quote-history selection'),{ status: 400 }); };
export function quoteHistorySelection(query: QuoteHistoryQuery) {
  const since = Date.parse(query.since),until = Date.parse(query.until);
  if (!Number.isFinite(since) || !validHistoryUntil(until) || since<0 || since>=until
    || !RESOLUTIONS.includes(query.resolutionSeconds) || !['base','quote'].includes(query.side)
    || !/^[0-9a-f]{64}$/.test(query.deploymentIdentitySha256)
    || Math.ceil(until/1000/query.resolutionSeconds)-Math.floor(since/1000/query.resolutionSeconds)>2000) invalid();
  try { if (new PublicKey(query.market).toBase58() !== query.market) invalid(); } catch { invalid(); }
  return { market: query.market,side: query.side,since: new Date(since).toISOString(),until: new Date(until).toISOString(),
    resolutionSeconds: query.resolutionSeconds };
}
/** A positive NAD price as a decimal string. NAD prices are 1e18 prices
 * floored, so a quote-side price can exceed u64: up to u128. */
export function nadPrice(value: string): string {
  if (!/^(0|[1-9]\d{0,38})$/.test(value) || BigInt(value)>(1n<<128n)-1n || BigInt(value)===0n)
    throw new Error('Invalid positive program quote');
  const n = BigInt(value);
  return `${n/1_000_000_000n}.${(n%1_000_000_000n).toString().padStart(9,'0')}`.replace(/0+$/,'').replace(/\.$/,'');
}
/** A swap's pre-trade price on `side`, in NAD, from `SwapExecuted.start_price_e18`
 * (an earlier layout's `start_price_nad` arrives scaled to 1e18): the base
 * price the swap was quoted at. The quote side is its reciprocal at 1e18
 * (`PriceMath::invert`, never below one unit), floored to NAD only after
 * inverting. An absent or zero price is unavailable. */
export function sideStartPriceNad(baseStartE18: string | null, side: 'base' | 'quote'): string | null {
  if (baseStartE18 === null) return null;
  if (!/^(0|[1-9]\d{0,38})$/.test(baseStartE18) || BigInt(baseStartE18)>(1n<<128n)-1n)
    throw new Error('Invalid program start price');
  const base = BigInt(baseStartE18);
  if (base === 0n) return null;
  const inverted = 10n**36n/base;
  const price = (side === 'base' ? base : inverted > 0n ? inverted : 1n)/1_000_000_000n;
  return price === 0n ? null : price.toString();
}
type QuoteProjection = {
  base_mint: string; quote_mint: string; base_decimals: number; quote_decimals: number;
  base_spot_price_nad: string; quote_spot_price_nad: string;
};
type Bucket = {
  time: string; samples: string; first_slot: string; last_slot: string;
  open_id: string; close_id: string; high_id: string; low_id: string;
};

const protocolIdentity = (pin = loadPinnedProtocol()) => {
  return [pin.cluster,pin.dusk.programId,pin.dusk.idlCanonicalSha256,pin.revision];
};
export async function quoteHistoryState(client: PoolClient,market: string,pin = loadPinnedProtocol()) {
  const state = await client.query<{ revision: string; conflicted: boolean }>(
    `SELECT COALESCE((SELECT max(revision) FROM dusk_ingestion.quote_history_changes
       WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4 AND market=$5),0)::text AS revision,
       conflicted FROM dusk_ingestion.quote_history_state
     WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4`,[...protocolIdentity(pin),market]);
  if (state.rows[0]?.conflicted) throw Object.assign(new Error('FINALIZED_INVARIANT: contradictory finalized market price previews'),{ status:503 });
  return state.rows[0]?.revision ?? '0';
}
const verifiedSources = new QuoteCache<ReturnType<typeof verifyStoredPriceCapture>>(4096,10*60_000);
// Key all stored bytes and metadata, not merely the claimed content hash.
// A forged materialized projection must still match the verified decoded quote.
async function verifyWitness(row: StoredPriceCapture) {
  const key = sha256(canonicalJson({ ...row,block_time:row.block_time.toISOString(),
    observed_at:row.observed_at.toISOString(),raw_market:row.raw_market.toString('base64'),raw_preview:row.raw_preview.toString('base64') }));
  return verifiedSources.get(key,async () => verifyStoredPriceCapture(row));
}

/** Program spot quotes sampled after swaps. Never fill gaps or infer prices
 * from reserves. Each witness is the event observation's id and payload hash. */
export async function readQuoteHistory(client: PoolClient, query: QuoteHistoryQuery) {
  return buildQuoteHistory(client,query);
}

async function buildQuoteHistory(client: PoolClient, query: QuoteHistoryQuery,revision?: string) {
  const window = quoteHistorySelection(query),pin = loadPinnedProtocol();
  const witness = (value: { id: string; hash: string; price: string; time: string; slot: string }) =>
    ({ captureId: value.id,sourceHash: value.hash,price: nadPrice(value.price),time: new Date(value.time).toISOString(),sourceSlot: value.slot });
  // Resolve MarketCreated once. Inlining the market view in this join can
  // repeat its ordered lookup for every fill. OFFSET 0 keeps PostgreSQL
  // from pushing JSON predicates below the time filter and expanding the
  // normalization function at every use, without storing all the payloads.
  const selection = await timedClientQuery(client,'quotes.candles',`WITH market AS MATERIALIZED (
    SELECT market,base_mint,quote_mint,base_decimals,quote_decimals
    FROM dusk_ingestion.streamed_markets
    WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4 AND market=$5
  ), swaps AS (
    SELECT e.observation_id,e.slot,e.time AS block_time,e.payload_hash,e.payload
    FROM dusk_ingestion.streamed_events e
    WHERE e.cluster=$1 AND e.program_id=$2 AND e.idl_hash=$3 AND e.protocol_revision=$4
      AND e.time>=$7::timestamptz AND e.time<$8::timestamptz AND e.slot>=$9
      AND e.event_name='SwapExecuted'
    OFFSET 0
  ), selected AS MATERIALIZED (
    SELECT observation_id,slot,block_time,payload_hash,base_mint,quote_mint,base_decimals,quote_decimals,
      extract(epoch FROM dusk_ingestion.quote_bucket(block_time,$10::int))::bigint AS bucket,
      COALESCE(div((payload->$6::text->>'spot_price_e18')::numeric,1000000000),(payload->$6::text->>'spot_price_nad')::numeric) AS price,
      COALESCE(div((payload->$6::text->>'price_ema_e18')::numeric,1000000000),(payload->$6::text->>'price_ema_nad')::numeric) AS oracle,
      COALESCE(payload->>'start_price_e18',((payload->>'start_price_nad')::numeric*1000000000)::text) AS start_e18,
      CASE payload->>'asset_in_side'
        WHEN '0' THEN (payload->>CASE WHEN $6='base' THEN 'amount_in' ELSE 'amount_out' END)::numeric
        WHEN '1' THEN (payload->>CASE WHEN $6='quote' THEN 'amount_in' ELSE 'amount_out' END)::numeric
      END AS amount
    FROM swaps JOIN market m ON m.market=swaps.payload->>'market'
    WHERE payload ?& ARRAY['srlp_supply','base','quote']
  ), volumes AS (
    SELECT bucket AS time,
      CASE WHEN count(amount)=count(*) THEN sum(amount)::text END AS volume_raw
    FROM selected GROUP BY 1
  ), coverage AS (
    SELECT count(*)::text AS captures,min(slot)::text AS first_slot,max(slot)::text AS last_slot,
      min(block_time) AS first_time,max(block_time) AS last_time,COALESCE(max(observation_id),0)::text AS watermark,
      count(DISTINCT(base_mint,quote_mint,base_decimals,quote_decimals))::int AS bindings,
      (array_agg(json_build_object('baseMint',base_mint,'quoteMint',quote_mint,'baseDecimals',base_decimals,'quoteDecimals',quote_decimals)))[1] AS binding
    FROM selected
  ), samples AS MATERIALIZED (
    -- Two fills in one slot can be timestamped on opposite sides of a minute.
    -- Keep a price witness in each bucket so neither volume disappears.
    SELECT DISTINCT ON(bucket,slot) bucket,observation_id,slot,block_time,price,oracle,payload_hash,start_e18
    FROM selected ORDER BY bucket,slot,observation_id
  ), counts AS (
    SELECT count(*)::text AS samples,count(*) FILTER(WHERE price=0)::text AS unavailable FROM samples
  ), witnesses AS (
    SELECT *,json_build_object('id',observation_id::text,'hash',payload_hash,'price',price::text,'time',block_time,'slot',slot::text) AS spot,
      json_build_object('id',observation_id::text,'hash',payload_hash,'price',oracle::text,'time',block_time,'slot',slot::text) AS ema
    FROM samples WHERE price>0
  ), buckets AS (
    SELECT bucket AS time,
      count(*)::text AS samples,min(slot)::text AS first_slot,max(slot)::text AS last_slot,
      (array_agg(spot ORDER BY block_time,slot))[1] AS open,
      (array_agg(start_e18 ORDER BY block_time,slot))[1] AS open_start_e18,
      (array_agg(spot ORDER BY block_time DESC,slot DESC))[1] AS close,
      (array_agg(ema ORDER BY block_time DESC,slot DESC))[1] AS oracle_close,
      (array_agg(spot ORDER BY price DESC,block_time,slot))[1] AS high,
      (array_agg(spot ORDER BY price,block_time,slot))[1] AS low
    FROM witnesses GROUP BY 1
  ), candles AS (
    SELECT buckets.*,volumes.volume_raw FROM buckets JOIN volumes USING(time)
  ) SELECT row_to_json(coverage) AS coverage,row_to_json(counts) AS counts,
      COALESCE((SELECT json_agg(candles ORDER BY time) FROM candles),'[]'::json) AS buckets
    FROM coverage CROSS JOIN counts`,
    [pin.cluster,pin.dusk.programId,pin.dusk.idlCanonicalSha256,pin.revision,query.market,query.side,window.since,window.until,
      pin.historyFirstSlot,query.resolutionSeconds]);
  const { coverage,counts,buckets } = selection.rows[0];
  if (coverage.bindings>1) throw new Error('FINALIZED_INVARIANT: market quote bindings changed');
  const candles = (buckets as { time: string; samples: string; first_slot: string; last_slot: string; open: never; high: never;
    low: never; close: never; oracle_close: { price: string } & Parameters<typeof witness>[0]; open_start_e18: string | null;
    volume_raw: string | null }[]).map(row => {
    // openStart describes the same capture as open, at the swap's pre-trade price.
    const open = witness(row.open),start = sideStartPriceNad(row.open_start_e18,query.side);
    return { time: Number(row.time),samples: row.samples,firstSourceSlot: row.first_slot,lastSourceSlot: row.last_slot,
      volumeRaw: row.volume_raw,
      open,openStart: start === null ? null : { ...open,price: nadPrice(start) },
      high: witness(row.high),low: witness(row.low),close: witness(row.close),
      oracleClose: row.oracle_close.price !== '0' ? witness(row.oracle_close) : null };
  });
  const data = {
    schemaVersion: 'dusk-quote-history.v1',window,binding: coverage.bindings ? coverage.binding : null,candles,
    revision: revision ?? await observedQuoteRevision(client,query.market,pin),
    coverage: { cluster: pin.cluster,programId: pin.dusk.programId,idlSha256: pin.dusk.idlCanonicalSha256,
      protocolRevision: pin.revision,deploymentIdentitySha256: query.deploymentIdentitySha256,commitment: 'confirmed',
      basis: 'sampled-program-spot-quotes.v1',priceScale: 'decimal-normalized-nad',historyRangeComplete: false,
      tradeOhlcAvailable: false,gapsFilled: false,projectionComplete: true,
      captures: coverage.captures,projectedCaptures: coverage.captures,pendingCaptures: '0',
      samples: counts.samples,unavailableSamples: counts.unavailable,watermark: coverage.watermark,
      firstSourceSlot: coverage.first_slot,lastSourceSlot: coverage.last_slot,
      firstCaptureAt: coverage.first_time ? new Date(coverage.first_time).toISOString() : null,lastCaptureAt: coverage.last_time ? new Date(coverage.last_time).toISOString() : null },
  };
  return { ...data,selectionHash: sha256(canonicalJson(data)) };
}

/** Every observation arrival advances the revision, including a replayed
 * older one, so a client refresh can widen to its bucket. */
export async function observedQuoteRevision(client: PoolClient,market: string,pin = loadPinnedProtocol()) {
  // Walk observations newest first. Probe the canonical view for
  // each candidate so an orphan, missing stream row or incomplete payload
  // cannot advance the revision. A max over the joined view scans all fills.
  const result = await timedClientQuery<{ revision: string }>(client,'quotes.revision',`SELECT COALESCE((
    SELECT o.observation_id FROM dusk_ingestion.event_observations o
    CROSS JOIN LATERAL (
      SELECT 1 FROM dusk_ingestion.streamed_market_snapshots s
      WHERE s.cluster=$1 AND s.program_id=$2 AND s.idl_hash=$3 AND s.protocol_revision=$4
        AND s.market=$5 AND s.observation_id=o.observation_id LIMIT 1
    ) canonical
    WHERE o.cluster=$1 AND o.program_id=$2 AND o.idl_hash=$3 AND o.protocol_revision=$4
      AND o.event_name='SwapExecuted' AND o.decoded_payload->>'market'=$5
    ORDER BY o.observation_id DESC LIMIT 1
  ),0)::text AS revision`,[...protocolIdentity(pin),market]);
  return result.rows[0].revision;
}

/** Sampled program spot quotes from saved preview captures, for archived
 * releases. Never fill gaps or infer prices from reserves. */
export async function readCapturedQuoteHistory(client: PoolClient, query: QuoteHistoryQuery, context?: { revision: string; deployments: string[]; archive?: {pin: DuskPinnedProtocol; lastSlot: number; verify: typeof verifyStoredPriceCapture} }) {
  const window = quoteHistorySelection(query),pin = context?.archive?.pin ?? loadPinnedProtocol();
  const identity = [pin.cluster,pin.dusk.programId,pin.dusk.idlCanonicalSha256,pin.revision];
  const revision = context?.revision ?? await quoteHistoryState(client,query.market);
  const deployments = context?.deployments ?? await historyDeploymentIdentities(client,query);
  const values = [...identity,deployments,query.market,window.since,window.until,pin.historyFirstSlot,query.resolutionSeconds,context?.archive?.lastSlot ?? Number.MAX_SAFE_INTEGER];
  const column = query.side === 'base' ? 'base_spot_price_nad' : 'quote_spot_price_nad';
  // One bounded scan of the compact hypertable serves coverage, deduplication
  // and OHLC selection. Binary evidence is fetched only for the chosen witnesses.
  const selection = await client.query(`WITH selected AS MATERIALIZED (
    SELECT *,time AS block_time,${column} AS price FROM dusk_ingestion.quote_series
    WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4
      AND deployment_identity_sha256=ANY($5::text[]) AND market=$6
      AND time>=$7::timestamptz AND time<$8::timestamptz AND slot>=$9 AND slot<=$11
  ), coverage AS (
    SELECT count(*)::text AS captures,count(base_mint)::text AS projected,
      min(slot)::text AS first_slot,max(slot)::text AS last_slot,
      min(block_time) AS first_time,max(block_time) AS last_time,
      COALESCE(max(capture_id),0)::text AS watermark,
      count(DISTINCT(base_mint,quote_mint,base_decimals,quote_decimals)) FILTER(WHERE base_mint IS NOT NULL)::int AS bindings
    FROM selected
  ), samples AS MATERIALIZED (
    SELECT DISTINCT ON(slot) capture_id,slot,block_time,price FROM selected
    WHERE base_mint IS NOT NULL ORDER BY slot,capture_id
  ), counts AS (
    SELECT count(*)::text AS samples,count(*) FILTER(WHERE price=0)::text AS unavailable FROM samples
  ), buckets AS (
    SELECT extract(epoch FROM dusk_ingestion.quote_bucket(block_time,$10::int))::bigint AS time,
      count(*)::text AS samples,min(slot)::text AS first_slot,max(slot)::text AS last_slot,
      (array_agg(capture_id ORDER BY block_time,slot))[1]::text AS open_id,
      (array_agg(capture_id ORDER BY block_time DESC,slot DESC))[1]::text AS close_id,
      (array_agg(capture_id ORDER BY price DESC,block_time,slot))[1]::text AS high_id,
      (array_agg(capture_id ORDER BY price,block_time,slot))[1]::text AS low_id
    FROM samples WHERE price>0 GROUP BY 1
  ) SELECT row_to_json(coverage) AS coverage,row_to_json(counts) AS counts,
      COALESCE((SELECT json_agg(buckets ORDER BY time) FROM buckets),'[]'::json) AS buckets
    FROM coverage CROSS JOIN counts`,values);
  const { coverage,counts } = selection.rows[0];
  const buckets: { rows: Bucket[] } = { rows: selection.rows[0].buckets };
  if (coverage.bindings>1) throw new Error('FINALIZED_INVARIANT: market quote bindings changed');
  // Return prices rebuilt from saved, hashed Borsh bytes. SQL selects the four
  // witnesses for each bar; the response never trusts a selected materialized
  // price without checking its source and market bindings.
  const ids = [...new Set(buckets.rows.flatMap(row => [row.open_id,row.close_id,row.high_id,row.low_id]))];
  const witnesses = ids.length ? await client.query<StoredPriceCapture & QuoteProjection>(`SELECT o.*,o.capture_id::text,o.slot::text,o.market_slot::text,
      q.base_mint,q.quote_mint,q.base_decimals,q.quote_decimals,q.base_spot_price_nad::text,q.quote_spot_price_nad::text
    FROM dusk_ingestion.price_capture_observations o JOIN dusk_ingestion.market_quote_projections q USING(capture_id)
    WHERE o.capture_id=ANY($1::bigint[])`,[ids]) : { rows: [] };
  const verified = new Map<string,{ nad: string; oracle: string; sourceHash: string; time: string; sourceSlot: string }>();
  let binding: { baseMint: string; quoteMint: string; baseDecimals: number; quoteDecimals: number } | null = null;
  for (const row of witnesses.rows) {
    const { source,projected,oraclePrices } = context?.archive ? context.archive.verify(row) : await verifyWitness(row),bound = projected.bound;
    if (source.market !== query.market || !deployments.includes(source.deploymentIdentitySha256)
      || source.slot<pin.historyFirstSlot || source.slot>(context?.archive?.lastSlot ?? Number.MAX_SAFE_INTEGER) || source.blockTime<window.since || source.blockTime>=window.until
      || row.base_mint !== bound.baseMint || row.quote_mint !== bound.quoteMint
      || row.base_decimals !== bound.baseDecimals || row.quote_decimals !== bound.quoteDecimals
      || row.base_spot_price_nad !== projected.spotPrices.base || row.quote_spot_price_nad !== projected.spotPrices.quote
      || binding && canonicalJson(binding) !== canonicalJson(bound))
      throw new Error('FINALIZED_INVARIANT: quote-history projection differs from its source');
    binding = bound;
    verified.set(row.capture_id,{ nad: projected.spotPrices[query.side],oracle: oraclePrices[query.side],sourceHash: row.content_hash,
      time: source.blockTime,sourceSlot: String(source.slot) });
  }
  const witness = (id: string, oracle = false) => {
    const value = verified.get(id);
    if (!value) throw new Error('FINALIZED_INVARIANT: quote-history source disappeared');
    return { captureId: id,sourceHash: value.sourceHash,price: nadPrice(oracle ? value.oracle : value.nad),time: value.time,sourceSlot: value.sourceSlot };
  };
  // Saved preview captures carry no swap start price.
  const candles = buckets.rows.map(row => ({ time: Number(row.time),samples: row.samples,
    firstSourceSlot: row.first_slot,lastSourceSlot: row.last_slot,
    open: witness(row.open_id),openStart: null,high: witness(row.high_id),low: witness(row.low_id),close: witness(row.close_id),
    oracleClose: verified.get(row.close_id)?.oracle !== '0' ? witness(row.close_id, true) : null }));
  const pending = (BigInt(coverage.captures)-BigInt(coverage.projected)).toString();
  const data = {
    schemaVersion: 'dusk-quote-history.v1',window,binding,candles,revision,
    coverage: { cluster: pin.cluster,programId: pin.dusk.programId,idlSha256: pin.dusk.idlCanonicalSha256,
      protocolRevision: pin.revision,deploymentIdentitySha256: query.deploymentIdentitySha256,commitment: 'finalized',
      basis: 'sampled-program-spot-quotes.v1',priceScale: 'decimal-normalized-nad',historyRangeComplete: false,
      tradeOhlcAvailable: false,gapsFilled: false,projectionComplete: pending==='0',
      captures: coverage.captures,projectedCaptures: coverage.projected,pendingCaptures: pending,
      samples: counts.samples,unavailableSamples: counts.unavailable,watermark: coverage.watermark,
      firstSourceSlot: coverage.first_slot,lastSourceSlot: coverage.last_slot,
      firstCaptureAt: coverage.first_time ? new Date(coverage.first_time).toISOString() : null,lastCaptureAt: coverage.last_time ? new Date(coverage.last_time).toISOString() : null },
  };
  return { ...data,selectionHash: sha256(canonicalJson(data)) };
}

type QuoteHistory = Awaited<ReturnType<typeof readQuoteHistory>>;
const historyCache = new QuoteCache<QuoteHistory>(32,15_000);
const revisions = new QuoteCache<string>(128,15_000);
export function clearQuoteHistoryCache() { revisions.clear(); historyCache.clear(); verifiedSources.clear(); }
// A refused request (400, or 429 while analytics are busy) says nothing about
// the cached history; clearing on it would empty the cache exactly under load.
export function quoteHistoryFailureClearsCache(error: unknown): boolean {
  // A statement timeout or a full pool is load, not a sign of stale data.
  if ((error as { code?: unknown } | null)?.code === '57014') return false;
  if (error instanceof Error && /timeout exceeded when trying to connect/i.test(error.message)) return false;
  const status = Number((error as { status?: unknown; statusCode?: unknown } | null)?.status
    ?? (error as { statusCode?: unknown } | null)?.statusCode);
  return !(Number.isInteger(status) && status >= 400 && status < 500);
}

export interface QuoteHistoryRefresh { afterRevision: string; afterUntil: string }
export async function readQuoteHistoryRequest(client: PoolClient,query: QuoteHistoryQuery,refresh?: QuoteHistoryRefresh,useCache=false) {
  const requested = quoteHistorySelection(query);
  if (refresh && (!/^(0|[1-9]\d{0,18})$/.test(refresh.afterRevision)
    || !Number.isFinite(Date.parse(refresh.afterUntil)) || Date.parse(refresh.afterUntil)<=Date.parse(requested.since)
    || Date.parse(refresh.afterUntil)>Date.parse(requested.until))) invalid();
  {
    const version = useCache ? await snapshotVersion(client,protocolIdentity()) : undefined;
    const readRevision = () => observedQuoteRevision(client,query.market);
    const revision = version ? await revisions.get(JSON.stringify([version,query.market]),readRevision) : await readRevision();
    let since = requested.since;
    if (refresh) {
      if (BigInt(refresh.afterRevision)>BigInt(revision)) throw Object.assign(new Error('Quote history revision regressed'),{ status:409 });
      const changes = refresh.afterRevision === revision ? null : await client.query<{ earliest: Date | null }>(`
        SELECT min(time) AS earliest FROM dusk_ingestion.streamed_market_snapshots
        WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4
          AND market=$5 AND observation_id>$6 AND time<$8::timestamptz AND time>=$7::timestamptz`,
        [...protocolIdentity(),query.market,refresh.afterRevision,requested.since,requested.until]);
      // Always include the previously partial last bucket. This covers samples
      // already ingested beyond the previous exclusive `until`, even with no
      // revision change. Late backfills widen this suffix to their oldest bucket.
      const earliest = Math.min(Date.parse(refresh.afterUntil)-1,changes?.rows[0].earliest?.getTime() ?? Infinity);
      since = new Date(Math.max(Date.parse(requested.since),
        Math.floor(earliest/1000/query.resolutionSeconds)*query.resolutionSeconds*1000)).toISOString();
    }
    const selection = { ...query,since };
    const key = canonicalJson([version ?? null,query.deploymentIdentitySha256,revision,quoteHistorySelection(selection)]);
    const load = () => buildQuoteHistory(client,selection,revision);
    const data = version ? await historyCache.get(key,load) : await load();
    return refresh ? { schemaVersion:'dusk-quote-history-update.v1',request:requested,
      afterRevision:refresh.afterRevision,afterUntil:new Date(refresh.afterUntil).toISOString(),revision,history:data } : data;
  }
}

// Share only the wait for a connection and BEGIN. Once the first read can
// take its snapshot, later callers must check for intervening commits.
const pendingQuotes = new Map<string,ReturnType<typeof readQuoteHistoryRequest>>();
export async function listQuoteHistory(query: QuoteHistoryQuery,refresh?: QuoteHistoryRefresh) {
  const key = JSON.stringify([protocolIdentity(),query.deploymentIdentitySha256,quoteHistorySelection(query),
    refresh ? [refresh.afterRevision,refresh.afterUntil] : null]);
  const existing = pendingQuotes.get(key);
  if (existing) return existing;
  const operation = analyticsRead(client => {
    pendingQuotes.delete(key);
    return readQuoteHistoryRequest(client,query,refresh,true);
  });
  pendingQuotes.set(key,operation);
  try { return await operation; }
  finally { if (pendingQuotes.get(key) === operation) pendingQuotes.delete(key); }
}
