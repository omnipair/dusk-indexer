import { perfMetrics } from '../utils/perfMetrics';
import { captureOracleValuations } from './duskOracleValuation';
import { randomUUID } from 'node:crypto';
import type { Dusk, LeveragePosition } from '@omnipair/dusk-sdk';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';
import { captureOwnerAccounts } from './duskOwnerAccounts';
import {
  captureLeverageValuation,
  DuskLeverageValuationUnavailable,
} from './duskLeverageValuation';
import { readDuskOrders } from './duskOrderCapture';
import { type DuskReadBoundary } from './virtualBook/native';
import { captureBorrowValuation, readStreamedBorrowPositions } from './duskBorrowValuation';
import { captureHlpPositions, readStreamedHlpBalances } from './duskHlpPositions';
import { readLeverageCashFlows } from './duskLeverageCashFlows';
import { readJuniorExitPositions } from './duskJuniorPositions';
import { readLpPerformance } from './duskLpPerformance';

/** Publish only complete batches; retain original per-observation slots. */
export async function completeBatch<T, R>(
  items: readonly T[],
  read: (item: T) => Promise<R>,
  concurrency = 6,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new Error('Invalid batch concurrency');
  let next = 0,
    failure: unknown,
    failed = false;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (!failed && next < items.length) {
        const index = next++;
        try {
          results[index] = await read(items[index]);
        } catch (error) {
          failed = true;
          failure = error;
        }
      }
    }),
  );
  if (failed) throw failure;
  return results;
}
export const walletCaptureDependencies = {
  accounts: captureOwnerAccounts,
  valuation: captureLeverageValuation,
  oracle: captureOracleValuations,
  orders: readDuskOrders,
  borrowPositions: readStreamedBorrowPositions,
  borrowValuation: captureBorrowValuation,
  hlpBalances: readStreamedHlpBalances,
  hlpPositions: captureHlpPositions,
  cashFlows: readLeverageCashFlows,
  juniorExits: readJuniorExitPositions,
  lpPerformance: readLpPerformance,
};
function discoverHoldings(owner: string, deps: typeof walletCaptureDependencies) {
  return Promise.all([
    deps.borrowPositions({ owner }),
    deps.hlpBalances(owner),
    deps.juniorExits(owner),
  ] as const);
}
function encodeOrders(orders: Awaited<ReturnType<typeof readDuskOrders>>, kind: 'exit' | 'entry' | 'hlp') {
  return orders[kind].map((row) => ({
      address: row.address,
      account: row.raw.account.toString('base64'),
      market: row.raw.market.toString('base64'),
      position: row.raw.position?.toString('base64') ?? null,
      unixTimestamp: row.unixTimestamp.toString(),
      slot: row.slot,
      ...(row.retiredHlp ? { retiredHlp: row.retiredHlp } : {}),
      exitMark: row.exitMark ? { ...row.exitMark, priceNad: row.exitMark.priceNad.toString(), priceE18: row.exitMark.priceE18.toString() } : null,
      entryMark: row.entryMark
        ? { ...row.entryMark, priceNad: row.entryMark.priceNad.toString(), priceE18: row.entryMark.priceE18.toString() }
        : null,
      trigger: row.trigger
        ? {
            fundingAprEmaNad: row.trigger.fundingAprEmaNad.toString(),
            principalNavPerTokenNad:
              row.trigger.principalNavPerTokenNad.toString(),
          }
        : null,
    }));
}
async function valueHoldings(
  dusk: Dusk, boundary: DuskReadBoundary, owner: string, deployment: DuskDeploymentEnvelope,
  captureDeployment: DuskDeploymentEnvelope, holdings: Awaited<ReturnType<typeof discoverHoldings>>,
  scope: 'assets' | 'wallet', observedAt: number, deps: typeof walletCaptureDependencies, signal?: AbortSignal,
) {
  const [borrowPositions, hlpBalances, juniorExits] = holdings;
  const previewPayer =
    process.env.DUSK_PREVIEW_PAYER?.trim() ||
    deployment.programUpgradeAuthority ||
    undefined;
  // Borrow positions and hLP holdings are discovered from streamed events;
  // their live values are previewed at or after the stream's slot.
  if (borrowPositions.positions.length && !previewPayer)
    throw new Error('A read-only preview payer must be configured');
  const [orders, borrowValuations, lpPerformance] = await Promise.all([
    deps.orders({
      dusk,
      boundary,
      owner,
      deployment: captureDeployment,
      signal,
      previewPayer,
      kinds: scope === 'assets' ? ['hlpOrder'] : undefined,
    }),
    completeBatch(borrowPositions.positions, (position) =>
      deps.borrowValuation(
        dusk,
        position,
        Math.max(captureDeployment.sourceSlot, borrowPositions.sourceSlot),
        previewPayer!,
        signal,
      ),
    ),
    // Auxiliary history uses the original observation cutoff and does not
    // depend on live close simulations or the final inventory verification.
    deps.lpPerformance(owner,hlpBalances.lpBalances,{
      ...deployment,observedAt:new Date(observedAt).toISOString(),
    }).catch(() => []),
  ]);
  const hlpPositions = await deps.hlpPositions(
    dusk,
    hlpBalances.balances,
    orders.hlp,
    previewPayer,
    Math.max(orders.slot, hlpBalances.sourceSlot),
    signal,
  );
  const sourceSlot = Math.max(orders.slot,borrowPositions.sourceSlot,hlpBalances.sourceSlot,juniorExits.sourceSlot,
    ...borrowValuations.map(row => row.sourceSlot),...hlpPositions.map(row => row.sourceSlot));
  return {orders, sourceSlot, lpPerformance, borrowValuations, hlpPositions,
    lpBalances: { basis: 'streamed-events.v1' as const, sourceSlot: hlpBalances.sourceSlot, balances: hlpBalances.lpBalances },
    juniorExits: { basis: 'streamed-events.v1' as const, sourceSlot: juniorExits.sourceSlot, positions: juniorExits.positions }};
}
export async function captureWalletAssets(
  dusk: Dusk,
  boundary: DuskReadBoundary,
  owner: string,
  deployment: DuskDeploymentEnvelope,
  signal?: AbortSignal,
  deps = walletCaptureDependencies,
  observedAt = Date.now(),
) {
  const inventory = await discoverHoldings(owner,deps);
  const {orders,...assets} = await valueHoldings(dusk,boundary,owner,deployment,deployment,inventory,'assets',observedAt,deps,signal);
  signal?.throwIfAborted();
  if (Date.now() >= observedAt + 15_000) throw new Error('Wallet capture expired');
  return {...assets, schemaVersion: 'dusk-wallet-assets.v1', owner, complete: true, revision: randomUUID(),
    observedAt, expiresAt: observedAt + 15_000,
    sourceSlot: Math.max(assets.sourceSlot,...assets.lpPerformance.map(row => row.sourceSlot)),
    orders: {owner, observedAt: orders.observedAt, slot: orders.slot, hlp: encodeOrders(orders,'hlp')}};
}
export async function captureWalletSnapshot(
  dusk: Dusk,
  boundary: DuskReadBoundary,
  owner: string,
  deployment: DuskDeploymentEnvelope,
  signal?: AbortSignal,
  deps = walletCaptureDependencies,
  observedAt = Date.now(),
) {
  const selection = { owner, kind: 'leverage' as const };
  // These independent reads belong to the same deployment. Join them before
  // previews, whose slot floors and final inventory verification still apply.
  const [accounts, holdings] = await Promise.all([
    perfMetrics.measure('wallet.rpc.inventory', () => deps.accounts(dusk, selection, deployment, signal)),
    discoverHoldings(owner, deps),
  ]);
  const open = accounts.accounts.filter((row) => {
    const p = dusk.program.coder.accounts.decode<LeveragePosition>(
      'leveragePosition',
      Buffer.from(row.data, 'base64'),
    );
    return !p.collateralAmount.isZero() && !p.debtShares.isZero();
  });
  const captureDeployment = {
    ...deployment,
    sourceSlot: Math.max(deployment.sourceSlot, accounts.sourceSlot),
  };
  const [valuations, oracleValuations, assets] = await Promise.all([
    completeBatch(open, async (row) => {
      try {
        return await perfMetrics.measure('wallet.rpc.close-valuation', () => deps.valuation(
          dusk,
          { owner, address: row.address },
          captureDeployment,
          signal,
        ));
      } catch (error) {
        if (
          !(error instanceof DuskLeverageValuationUnavailable) ||
          error.address !== row.address
        )
          throw error;
        return {
          status: 'unavailable' as const,
          address: row.address,
          sourceSlot: error.sourceSlot,
          reason: 'close-rejected' as const,
        };
      }
    }),
    deps.oracle(dusk, open, captureDeployment, signal),
    valueHoldings(dusk,boundary,owner,deployment,captureDeployment,holdings,'wallet',observedAt,deps,signal),
  ]);
  const { orders, lpPerformance, borrowValuations, hlpPositions, lpBalances, juniorExits } = assets;
  const oracleAddresses = new Set(oracleValuations.map(row => row.address));
  if (oracleValuations.length !== open.length || oracleAddresses.size !== open.length ||
      open.some(row => !oracleAddresses.has(row.address)))
    throw new Error('Wallet oracle valuation batch is incomplete');
  const sourceSlot = Math.max(
    accounts.sourceSlot,
    assets.sourceSlot,
    ...valuations.map((row) => row.sourceSlot),
    ...oracleValuations.map((row) => row.sourceSlot),
  );
  const verified = await perfMetrics.measure('wallet.rpc.inventory', () => deps.accounts(
    dusk,
    selection,
    {
      ...deployment,
      sourceSlot: Math.max(
        sourceSlot,
        ...valuations.map((value) =>
          'verificationSlot' in value
            ? value.verificationSlot
            : value.sourceSlot,
        ),
      ),
    },
    signal,
  ));
  if (JSON.stringify(accounts.accounts) !== JSON.stringify(verified.accounts))
    throw new Error('Wallet positions changed during capture');
  const cashFlowPositions = accounts.accounts.flatMap(row => {
    const p = dusk.program.coder.accounts.decode<LeveragePosition>('leveragePosition', Buffer.from(row.data,'base64'));
    return p.collateralAmount.isZero() ? [] : [{address:row.address,market:p.market.toBase58(),
      openedSlot:Number(p.openedSlot.toString()),marginRaw:p.marginAmount.toString(),
      collateralRaw:p.collateralAmount.toString(),debtShares:p.debtShares.toString(),
      principalRaw:p.debtPrincipal.toString(),parkedRaw:p.parkedPayout.toString()}];
  });
  const cashFlows = await perfMetrics.measure('wallet.db.cash-flows', () => deps.cashFlows(owner,cashFlowPositions,deployment.sourceSlot)).catch(() =>
    cashFlowPositions.map(p => ({address:p.address,market:p.market,openedSlot:p.openedSlot,
      sourceSlot:verified.sourceSlot,status:'unavailable' as const,reason:'history-unavailable' as const})));
  for (const value of valuations) {
    if ('status' in value) continue;
    const raw = accounts.accounts.find(
      (row) => row.address === value.position.address,
    )!;
    const p = dusk.program.coder.accounts.decode<LeveragePosition>(
      'leveragePosition',
      Buffer.from(raw.data, 'base64'),
    );
    if (
      value.position.owner !== owner ||
      value.position.market !== p.market.toBase58() ||
      value.position.positionId !== p.positionId.toBase58() ||
      value.position.debtAsset !== p.debtAsset ||
      value.position.collateralRaw !== p.collateralAmount.toString() ||
      value.position.marginRaw !== p.marginAmount.toString() ||
      value.position.notionalRaw !== p.openNotional.toString() ||
      value.position.debtShares !== p.debtShares.toString() ||
      value.position.debtPrincipal !== p.debtPrincipal.toString()
    )
      throw new Error('Wallet valuation changed during capture');
  }
  signal?.throwIfAborted();
  if (Date.now() >= observedAt + 15_000)
    throw new Error('Wallet capture expired');
  return {
    schemaVersion: 'dusk-wallet.v1' as const,
    owner,
    complete: true,
    revision: randomUUID(),
    observedAt,
    expiresAt: observedAt + 15_000,
    sourceSlot: Math.max(sourceSlot,...cashFlows.map(row=>row.sourceSlot),...lpPerformance.map(row=>row.sourceSlot)),
    verificationSlot: verified.sourceSlot,
    accounts,
    valuations,
    oracleValuations,
    cashFlows,
    lpPerformance,
    borrowValuations,
    lpBalances,
    juniorExits,
    hlpPositions,
    orders: {
      owner,
      observedAt: orders.observedAt,
      slot: orders.slot,
      exit: encodeOrders(orders,'exit'),
      entry: encodeOrders(orders,'entry'),
      hlp: encodeOrders(orders,'hlp'),
    },
  };
}
