/**
 * Where a concentrated market's curve sits against the price, read from the
 * Market account its snapshot captured.
 *
 * The band edges come from `concentrated_curve_cache` (sqrt prices, squared
 * back to prices). The center moves toward `price_ema_nad` one controller step
 * at a time, and only when the protected recenter reserve funds that step;
 * `deferred_controller_target` names the pending step. `last_adjustment_slot`
 * is written only when the center moves.
 *
 * What the reserve must hold for a step is the program's own rule. It is not
 * re-derived here: `funding` comes from running the program on a captured bank
 * (duskRecenterFunding), and stays null until such a run answers.
 */
import type { Connection } from '@solana/web3.js';
import { cache } from '../utils/cache';
import { oracleReportAccounts } from './duskOraclePolicy';
import type { IndexedOraclePolicy } from './duskOraclePolicy';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';
import type { RecenterFunding } from './duskRecenterFunding';
import type { FrozenRecenterFunding, RecenterFundingSelection } from './duskRecenterFundingEngine';

const NAD = 1_000_000_000n;
/** `DeferredControllerTarget::RECENTER`: the pending target is a center move. */
const RECENTER = 2;

export interface ConcentratedCurveProjection {
  schemaVersion: 'dusk-concentrated-curve.v1';
  sourceSlot: number;
  centerPriceNad: string;
  centerTargetPriceNad: string;
  lastTradePriceNad: string;
  lastRecenterSlot: number;
  lastRecenterAt: string | null;
  band: {
    coreLowerPriceNad: string;
    coreUpperPriceNad: string;
    outerLowerPriceNad: string;
    outerUpperPriceNad: string;
    tailLiquidity: string;
    concentratedLiquidity: string;
  };
  recenterReserve: { baseRaw: string; quoteRaw: string };
  retainingSurcharge: boolean;
  nextStep: { centerPriceNad: string; saturated: boolean } | null;
  /** From its own captured bank (`sourceSlot`), for the same center as this placement. */
  funding: (RecenterFunding & { sourceSlot: number }) | null;
}

/** Anchor decodes the raw IDL to snake_case and the camel IDL to camelCase. */
function field(source: unknown, camel: string, snake: string = camel): unknown {
  const record = (source ?? {}) as Record<string, unknown>;
  return record[camel] ?? record[snake];
}

function integer(value: unknown, at: string): bigint {
  const text = String(value ?? '');
  if (!/^(0|[1-9]\d*)$/.test(text)) throw new Error(`Concentrated curve ${at} is not an unsigned integer`);
  return BigInt(text);
}

/** Null for a market with no concentrated curve to place yet. */
export function projectConcentratedCurve(marketAccount: unknown, sourceSlot: number): ConcentratedCurveProjection | null {
  const amm = field(marketAccount, 'amm');
  if (field(amm, 'initialized') !== true) return null;
  const curve = field(amm, 'concentratedCurveCache', 'concentrated_curve_cache');
  const price = (camel: string, snake: string) => {
    const sqrt = integer(field(curve, camel, snake), snake);
    return sqrt * sqrt / NAD;
  };
  const outerLower = price('outerLowerSqrtPriceNad', 'outer_lower_sqrt_price_nad');
  const coreLower = price('coreLowerSqrtPriceNad', 'core_lower_sqrt_price_nad');
  const coreUpper = price('coreUpperSqrtPriceNad', 'core_upper_sqrt_price_nad');
  const outerUpper = price('outerUpperSqrtPriceNad', 'outer_upper_sqrt_price_nad');
  // An unbuilt cache is all zeros; a built one is strictly nested.
  if (!(0n < outerLower && outerLower < coreLower && coreLower < coreUpper && coreUpper < outerUpper)) return null;
  const center = integer(field(amm, 'centerPriceNad', 'center_price_nad'), 'center_price_nad');
  const target = integer(field(amm, 'priceEmaNad', 'price_ema_nad'), 'price_ema_nad');
  const lastTrade = integer(field(amm, 'lastTradePriceNad', 'last_trade_price_nad'), 'last_trade_price_nad');
  if (center === 0n || target === 0n || lastTrade === 0n) return null;
  const lastRecenterSlot = Number(integer(field(amm, 'lastAdjustmentSlot', 'last_adjustment_slot'), 'last_adjustment_slot'));
  const pending = field(amm, 'deferredControllerTarget', 'deferred_controller_target');
  const reserve = (side: 'base' | 'quote') => integer(
    field(field(field(marketAccount, `${side}Side`, `${side}_side`), 'reserves'), 'protectedRecenterReserve', 'protected_recenter_reserve'),
    `${side}_side.reserves.protected_recenter_reserve`,
  ).toString();
  return {
    schemaVersion: 'dusk-concentrated-curve.v1',
    sourceSlot,
    centerPriceNad: center.toString(),
    centerTargetPriceNad: target.toString(),
    lastTradePriceNad: lastTrade.toString(),
    lastRecenterSlot,
    lastRecenterAt: null,
    band: {
      coreLowerPriceNad: coreLower.toString(),
      coreUpperPriceNad: coreUpper.toString(),
      outerLowerPriceNad: outerLower.toString(),
      outerUpperPriceNad: outerUpper.toString(),
      tailLiquidity: integer(field(curve, 'tailLiquidity', 'tail_liquidity'), 'tail_liquidity').toString(),
      concentratedLiquidity: integer(field(curve, 'concentratedLiquidity', 'concentrated_liquidity'), 'concentrated_liquidity').toString(),
    },
    recenterReserve: { baseRaw: reserve('base'), quoteRaw: reserve('quote') },
    retainingSurcharge: field(amm, 'retainDynamicSurcharge', 'retain_dynamic_surcharge') === true,
    nextStep: Number(field(pending, 'kind')) === RECENTER
      ? {
        centerPriceNad: integer(field(pending, 'centerPriceNad', 'center_price_nad'), 'deferred_controller_target.center_price_nad').toString(),
        saturated: field(pending, 'saturated') === true,
      }
      : null,
    funding: null,
  };
}

type BlockTimeSource = Pick<Connection, 'getBlockTime'>;

/** When the center last moved. A slot's time never changes, so it is cached
 * for the process; a lookup that fails leaves the time unknown, never the read. */
export async function withRecenterTime<T extends Record<string, unknown>>(payload: T, rpc: () => BlockTimeSource): Promise<T> {
  const curve = payload.concentratedCurve as ConcentratedCurveProjection | null | undefined;
  if (!curve || curve.lastRecenterSlot <= 0) return payload;
  const seconds = await cache.getOrSet(`dusk:block_time:${curve.lastRecenterSlot}`, 7 * 24 * 60 * 60 * 1000,
    () => rpc().getBlockTime(curve.lastRecenterSlot)).catch(() => null);
  if (seconds === null || !Number.isSafeInteger(seconds) || seconds <= 0) return payload;
  return { ...payload, concentratedCurve: { ...curve, lastRecenterAt: new Date(seconds * 1000).toISOString() } };
}

type CaptureFunding = (selection: Omit<RecenterFundingSelection, 'payer'>, minimumSourceSlot: number,
  deployment: DuskDeploymentEnvelope) => Promise<FrozenRecenterFunding>;

/** A program search walks up to 64 steps, so each market runs one at most once a minute. */
const FUNDING_REFRESH_MS = 60_000;
const fundings = new Map<string, FrozenRecenterFunding>();
const attempts = new Map<string, number>();
const running = new Set<string>();

/**
 * Attaches the last search for this market when it measured the same center
 * this placement shows, and starts a fresh search in the background when the
 * last one is a minute old. A read never waits for, or fails on, a search.
 */
export function withRecenterFunding<T extends Record<string, unknown>>(payload: T, deployment: () => Promise<DuskDeploymentEnvelope>,
  capture?: CaptureFunding, now: () => number = Date.now): T {
  const curve = payload.concentratedCurve as ConcentratedCurveProjection | null | undefined;
  if (!curve || (curve.nextStep === null && curve.centerPriceNad === curve.centerTargetPriceNad)) return payload;
  const market = String(payload.marketAddress);
  if (!running.has(market) && now() - (attempts.get(market) ?? -Infinity) >= FUNDING_REFRESH_MS) {
    running.add(market);
    attempts.set(market, now());
    const selection = { market, baseMint: String(payload.baseMint), quoteMint: String(payload.quoteMint),
      oracleAccounts: oracleReportAccounts((payload.oraclePolicy ?? null) as IndexedOraclePolicy | null) };
    void (async () => {
      const search = capture ?? (await import('./duskRecenterFundingCapture')).captureRecenterFunding;
      const result = await search(selection, curve.sourceSlot, await deployment());
      if (result.market === market) fundings.set(market, result);
    })().catch(() => undefined).finally(() => running.delete(market));
  }
  const known = fundings.get(market);
  if (!known?.funding || known.centerPriceNad !== curve.centerPriceNad) return payload;
  return { ...payload, concentratedCurve: { ...curve, funding: { ...known.funding, sourceSlot: known.slot } } };
}

/** Test seam: forget every search. */
export function resetRecenterFunding() {
  fundings.clear();
  attempts.clear();
  running.clear();
}
