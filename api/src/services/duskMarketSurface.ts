import { randomUUID } from 'node:crypto';
import { duskApiConfig, loadPinnedProtocol } from '../config/duskProtocol';
import { deploymentEnvelope, DuskDeploymentEnvelope } from './duskDeploymentService';
import { subscribeDuskReadChanges } from './duskChangeBus';
import { discoverMarkets, marketPayload, marketPayloadSourceSlot } from './duskMarketService';
import { marketCreations, withMarketCreation } from './duskReadModel';
import { cache } from '../utils/cache';
import { perfMetrics } from '../utils/perfMetrics';

/**
 * The deployment's market surface, as the read boundary expects it: the
 * configuration describes the primary market and lists every market, and the
 * list endpoint returns all of them in one page.
 */
async function deploymentPayload(deployment: DuskDeploymentEnvelope) {
  const pinned = loadPinnedProtocol();
  const config = duskApiConfig();
  const { markets, sourceSlot } = await discoverMarkets();
  const [payloads, creations] = await Promise.all([
    Promise.all(
      markets.map((market) =>
        marketPayload(market.address, market.account, sourceSlot, deployment),
      ),
    ),
    marketCreations(
      pinned.cluster,
      markets.map((market) => market.address.toBase58()),
    ),
  ]);
  const projected = payloads.map((payload) =>
    withMarketCreation(payload, creations.get(String(payload.marketAddress))),
  );
  // Deterministic ordering first: getProgramAccounts has none, so without
  // this the list reshuffles as markets are created and `primary` moves with
  // it. DUSK_PRIMARY_MARKET pins the choice; otherwise the lowest address
  // wins, which at least does not change under an unrelated deployment.
  projected.sort((left, right) =>
    String(left.marketAddress).localeCompare(String(right.marketAddress)),
  );
  const pinnedPrimary = config.primaryMarket
    ? projected.find(
        (market) => String(market.marketAddress) === config.primaryMarket,
      )
    : undefined;
  const primary = pinnedPrimary ?? projected[0];

  const observedSlot = projected.reduce(
    (highest, market) => Math.max(highest, marketPayloadSourceSlot(market)),
    sourceSlot,
  );

  return {
    projected,
    sourceSlot: observedSlot,
    config: {
      network: config.network,
      protocolRevision: pinned.revision,
      programId: pinned.dusk.programId,
      leverageDelegateProgramId: pinned.leverageDelegate.programId,
      // The surrounding read brackets this authority with fresh observations.
      payer: deployment.programUpgradeAuthority,
      markets: projected.map((market) => ({
        label: market.label,
        market: market.marketAddress,
        marketKind: market.marketKind,
        baseMint: market.baseMint,
        quoteMint: market.quoteMint,
        baseDecimals: market.baseDecimals,
        quoteDecimals: market.quoteDecimals,
        srlpMint: market.srlpMint,
        juniorMint: market.juniorMint,
        baseHlpMint: market.baseHlpMint,
        quoteHlpMint: market.quoteHlpMint,
        paramsHash: market.paramsHash,
        seededLiquidity: true,
      })),
      ...(primary
        ? {
            primaryMarket: primary.marketAddress,
            market: primary.marketAddress,
            label: primary.label,
            marketKind: primary.marketKind,
            baseMint: primary.baseMint,
            quoteMint: primary.quoteMint,
            baseDecimals: primary.baseDecimals,
            quoteDecimals: primary.quoteDecimals,
            baseTokenProgram: primary.baseTokenProgram,
            quoteTokenProgram: primary.quoteTokenProgram,
            srlpMint: primary.srlpMint,
            juniorMint: primary.juniorMint,
            baseHlpMint: primary.baseHlpMint,
            quoteHlpMint: primary.quoteHlpMint,
            seededLiquidity: true,
            transferHookValidationAccounts: {
              srlp: primary.srlpMint,
              junior: primary.juniorMint,
              baseHlp: primary.baseHlpMint,
              quoteHlp: primary.quoteHlpMint,
            },
          }
        : {}),
      parameterTimelockSeconds: '0',
      parameterExecutionWindowSeconds: '0',
    },
  };
}

const REFRESH_MS = 2_000;
const IDLE_AFTER_MS = 30_000;
const IDLE_REFRESH_MS = 10_000;
const STOP_AFTER_MS = 120_000;
const REUSE_MS = 5_000;
const PREFIX = 'dusk:deployment_surface:';
type DeploymentSnapshot = Awaited<ReturnType<typeof deploymentPayload>> & {
  observedAt: number;
  revision: string;
};

/** One producer per API process. The existing invalidation listener evicts
 * this prefix on committed changes, detaching any pre-change capture too. */
export function createMarketSnapshots(
  capture = deploymentPayload,
  envelope: typeof deploymentEnvelope = floor => deploymentEnvelope(floor),
) {
  let ready = false;
  let timer: NodeJS.Timeout | undefined;
  let unsubscribe: (() => void) | undefined;
  let running = false;
  let lastDemand = -Infinity;

  const key = (deployment: DuskDeploymentEnvelope) => PREFIX + deployment.deploymentIdentitySha256;

  async function load(deployment: DuskDeploymentEnvelope, refresh: boolean): Promise<DeploymentSnapshot> {
    // SimpleCache deducts capture time from the reuse window. A slow read
    // can finish for its original callers without starting a fresh TTL.
    const result = await cache.getOrSetWithMeta(key(deployment), ready ? REUSE_MS : 0,
      () => perfMetrics.measure('markets.capture', async () => {
        const observedAt = Date.now();
        const snapshot = await capture(deployment);
        // A background capture has no enclosing HTTP read. Verify the whole
        // assembly before publishing, including the highest capacity slot.
        const after = await envelope(Math.max(deployment.sourceSlot, snapshot.sourceSlot));
        if (after.deploymentIdentitySha256 !== deployment.deploymentIdentitySha256)
          throw new Error('Deployment changed during market snapshot');
        return { ...snapshot, observedAt, revision: randomUUID() };
      }), { refresh });
    if (!refresh) perfMetrics.recordCacheLookup('markets.surface', result.cacheStatus);
    return result.data;
  }

  function schedule(started: number) {
    const now = Date.now();
    const quiet = now - lastDemand;
    if (!ready || running || quiet >= STOP_AFTER_MS) return;
    const interval = quiet >= IDLE_AFTER_MS ? IDLE_REFRESH_MS : REFRESH_MS;
    timer = setTimeout(tick, Math.max(250, interval - (now - started)));
    timer.unref();
  }

  // Only foreground reads count. Repeated hits must not postpone an active
  // refresh, and neither a timer nor a listener reconnect can wake an idle API.
  function demand(deployment: DuskDeploymentEnvelope) {
    if (!unsubscribe) return;
    const now = Date.now();
    const waking = now - lastDemand >= IDLE_AFTER_MS;
    lastDemand = now;
    if (!ready || !waking || running) return;
    clearTimeout(timer);
    // On a miss the caller starts the live read immediately. On a hit serve
    // the fresh entry while replacing it, without waiting for the idle timer.
    if (cache.get(key(deployment))) void tick();
    else schedule(now);
  }

  async function tick() {
    const started = Date.now();
    if (!ready || running || started - lastDemand >= STOP_AFTER_MS) return;
    running = true;
    try {
      const deployment = await envelope();
      if (ready && Date.now() - lastDemand < STOP_AFTER_MS) await load(deployment, true);
    } catch {
      // Each read still requires a live envelope. Provider errors may contain
      // private RPC URLs, so keep them out of logs.
      console.warn('Dusk market snapshot refresh failed');
    } finally {
      running = false;
      schedule(started);
    }
  }

  function setReady(value: boolean) {
    ready = value;
    clearTimeout(timer);
    cache.deleteByPrefix(PREFIX);
    if (ready) void tick();
  }

  return {
    start(listenerReady = true) {
      if (unsubscribe) return;
      unsubscribe = subscribeDuskReadChanges(({ kind }) => {
        if (kind !== 'change') setReady(kind === 'resync');
      });
      setReady(listenerReady);
    },
    stop() {
      unsubscribe?.();
      unsubscribe = undefined;
      lastDemand = -Infinity;
      setReady(false);
    },
    read(deployment: DuskDeploymentEnvelope) {
      demand(deployment);
      return load(deployment, false);
    },
    market(deployment: DuskDeploymentEnvelope, address: string) {
      demand(deployment);
      const snapshot = cache.get(key(deployment)) as DeploymentSnapshot | null;
      return snapshot?.projected.find(market => market.marketAddress === address);
    },
  };
}

export const {
  start: startMarketSnapshots,
  stop: stopMarketSnapshots,
  read: deploymentSnapshot,
  market: cachedMarket,
} = createMarketSnapshots();

export interface MarketPreviewStatus {
  /** Markets the surface carries. */
  total: number;
  /** Each market whose `previewMarket` failed, with the reason it reports. */
  failing: { market: string; label: string; reason: string | null; errorName: string | null }[];
  /** Why the surface itself could not be read, if it could not. */
  error: string | null;
}

/** The markets whose preview failed, from projected market payloads. */
export function failingMarketPreviews(projected: Record<string, unknown>[]): MarketPreviewStatus['failing'] {
  return projected.flatMap((market) => {
    const state = market.state as { previewStatus?: unknown; previewFailure?: { reason?: unknown; errorName?: unknown } | null } | undefined;
    if (state?.previewStatus !== 'unavailable') return [];
    const failure = state.previewFailure;
    return [{
      market: String(market.marketAddress),
      label: String(market.label),
      reason: typeof failure?.reason === 'string' ? failure.reason : null,
      errorName: typeof failure?.errorName === 'string' ? failure.errorName : null,
    }];
  });
}

/** What `/status` reports about market previews, read from the same surface
 * `/markets/state` serves. A failed read is reported, never thrown. */
export async function marketPreviewStatus(deployment: DuskDeploymentEnvelope,
  read: typeof deploymentSnapshot = deploymentSnapshot): Promise<MarketPreviewStatus> {
  try {
    const { projected } = await read(deployment);
    return { total: projected.length,failing: failingMarketPreviews(projected),error: null };
  } catch (error) {
    return { total: 0,failing: [],error: error instanceof Error ? error.message : String(error) };
  }
}
