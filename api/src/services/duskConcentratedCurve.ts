/**
 * Where a concentrated market's curve sits against the price, read from the
 * Market account its snapshot captured.
 *
 * The band edges come from `concentrated_curve_cache` (sqrt prices, squared
 * back to prices). The center moves toward `price_ema_e18` one controller step
 * at a time, and only when the protected recenter reserve funds that step;
 * `deferred_controller_target` names the pending step. The account does not
 * say when the center last moved: `last_adjustment_slot` is written by every
 * decision, refused ones included. The move is dated from the surcharges the
 * reserve kept since (duskRecenterMove).
 *
 * What the reserve must hold for a step is the program's own rule. It is not
 * re-derived here: `funding` comes from running the program on a captured bank
 * (duskRecenterFunding), and stays null until such a run answers.
 */
import { cache } from '../utils/cache';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';
import type { RecenterFunding, RecenterFundingSelection } from './duskRecenterFunding';
import type { FrozenRecenterFunding } from './duskRecenterFundingEngine';
import type { RecenterMove } from './duskRecenterMove';
import { PRICE_SCALE, priceE18Field, priceNadFromE18 } from './duskPriceScale';

const NAD = 1_000_000_000n;
/** `DeferredControllerTarget::RECENTER`: the pending target is a center move. */
const RECENTER = 2;

export interface ConcentratedCurveProjection {
  schemaVersion: 'dusk-concentrated-curve.v1';
  sourceSlot: number;
  /** NAD prices are the 1e18 prices floored; the `*E18` siblings are exact. */
  centerPriceNad: string;
  centerTargetPriceNad: string;
  lastTradePriceNad: string;
  centerPriceE18: string;
  centerTargetPriceE18: string;
  lastTradePriceE18: string;
  /** The center's last funded move; 0 and null while no record dates it. */
  lastRecenterSlot: number;
  lastRecenterAt: string | null;
  band: {
    coreLowerPriceNad: string;
    coreUpperPriceNad: string;
    outerLowerPriceNad: string;
    outerUpperPriceNad: string;
    coreLowerPriceE18: string;
    coreUpperPriceE18: string;
    outerLowerPriceE18: string;
    outerUpperPriceE18: string;
    tailLiquidity: string;
    concentratedLiquidity: string;
  };
  recenterReserve: { baseRaw: string; quoteRaw: string };
  retainingSurcharge: boolean;
  nextStep: { centerPriceNad: string; centerPriceE18: string; saturated: boolean } | null;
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
  // Layout 25 carries the coordinate `isqrt(price_e18 * 1e18)`, so a band
  // edge's price is `sqrt^2 / 1e18`. Earlier layouts carried it at NAD.
  const price = (camel: string, snake: string) => {
    const e18 = field(curve, `${camel}E18`, `${snake}_e18`);
    if (e18 !== undefined && e18 !== null) {
      const sqrt = integer(e18, `${snake}_e18`);
      return sqrt * sqrt / PRICE_SCALE;
    }
    const sqrt = integer(field(curve, `${camel}Nad`, `${snake}_nad`), `${snake}_nad`);
    return sqrt * sqrt / NAD * NAD;
  };
  const outerLower = price('outerLowerSqrtPrice', 'outer_lower_sqrt_price');
  const coreLower = price('coreLowerSqrtPrice', 'core_lower_sqrt_price');
  const coreUpper = price('coreUpperSqrtPrice', 'core_upper_sqrt_price');
  const outerUpper = price('outerUpperSqrtPrice', 'outer_upper_sqrt_price');
  // An unbuilt cache is all zeros; a built one is strictly nested.
  if (!(0n < outerLower && outerLower < coreLower && coreLower < coreUpper && coreUpper < outerUpper)) return null;
  const center = priceE18Field(amm, 'centerPrice', 'center_price') ?? 0n;
  const target = priceE18Field(amm, 'priceEma', 'price_ema') ?? 0n;
  const lastTrade = priceE18Field(amm, 'lastTradePrice', 'last_trade_price') ?? 0n;
  if (center === 0n || target === 0n || lastTrade === 0n) return null;
  const pending = field(amm, 'deferredControllerTarget', 'deferred_controller_target');
  const reserve = (side: 'base' | 'quote') => integer(
    field(field(field(marketAccount, `${side}Side`, `${side}_side`), 'reserves'), 'protectedRecenterReserve', 'protected_recenter_reserve'),
    `${side}_side.reserves.protected_recenter_reserve`,
  ).toString();
  return {
    schemaVersion: 'dusk-concentrated-curve.v1',
    sourceSlot,
    centerPriceNad: priceNadFromE18(center).toString(),
    centerTargetPriceNad: priceNadFromE18(target).toString(),
    lastTradePriceNad: priceNadFromE18(lastTrade).toString(),
    centerPriceE18: center.toString(),
    centerTargetPriceE18: target.toString(),
    lastTradePriceE18: lastTrade.toString(),
    lastRecenterSlot: 0,
    lastRecenterAt: null,
    band: {
      coreLowerPriceNad: priceNadFromE18(coreLower).toString(),
      coreUpperPriceNad: priceNadFromE18(coreUpper).toString(),
      outerLowerPriceNad: priceNadFromE18(outerLower).toString(),
      outerUpperPriceNad: priceNadFromE18(outerUpper).toString(),
      coreLowerPriceE18: coreLower.toString(),
      coreUpperPriceE18: coreUpper.toString(),
      outerLowerPriceE18: outerLower.toString(),
      outerUpperPriceE18: outerUpper.toString(),
      tailLiquidity: integer(field(curve, 'tailLiquidity', 'tail_liquidity'), 'tail_liquidity').toString(),
      concentratedLiquidity: integer(field(curve, 'concentratedLiquidity', 'concentrated_liquidity'), 'concentrated_liquidity').toString(),
    },
    recenterReserve: { baseRaw: reserve('base'), quoteRaw: reserve('quote') },
    retainingSurcharge: field(amm, 'retainDynamicSurcharge', 'retain_dynamic_surcharge') === true,
    nextStep: Number(field(pending, 'kind')) === RECENTER
      ? (() => {
        const next = priceE18Field(pending, 'centerPrice', 'center_price');
        if (next === null) throw new Error('Concentrated curve deferred_controller_target.center_price is missing');
        return { centerPriceNad: priceNadFromE18(next).toString(), centerPriceE18: next.toString(),
          saturated: field(pending, 'saturated') === true };
      })()
      : null,
    funding: null,
  };
}

const moves = new Map<string, RecenterMove & { center: string }>();

/** Dates the center's last funded move. A center keeps its move until it moves
 * again, so an answer is kept per center; until one is found it is looked up at
 * most once a minute. A lookup that fails leaves it unknown, never the read. */
export async function withRecenterMove<T extends Record<string, unknown>>(payload: T,
  read?: (market: string, reserve: ConcentratedCurveProjection['recenterReserve'], sourceSlot: number) => Promise<RecenterMove | null>): Promise<T> {
  const curve = payload.concentratedCurve as ConcentratedCurveProjection | null | undefined;
  if (!curve) return payload;
  const market = String(payload.marketAddress), center = curve.centerPriceE18;
  let move: RecenterMove | null | undefined = moves.get(market)?.center === center ? moves.get(market) : null;
  if (!move) {
    // Wrapped, because the cache keeps no bare null and "not found" must wait its minute too.
    const looked = await cache.getOrSet(`dusk:recenter_move:${market}:${center}`, 60_000, async () => ({
      move: await (read ?? (await import('./duskRecenterMove')).readLastFundedRecenter)(market, curve.recenterReserve, curve.sourceSlot)
        .catch((error: unknown) => { console.warn('Recenter move read failed', error instanceof Error ? error.message : error); return null; }) }));
    move = looked.move;
    if (!move) return payload;
    moves.set(market, { ...move, center });
  }
  return { ...payload, concentratedCurve: { ...curve, lastRecenterSlot: move.slot, lastRecenterAt: move.at } };
}

type CaptureFunding = (market: Omit<RecenterFundingSelection, 'payer'>, minimumSourceSlot: number,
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
export function withRecenterFunding<T extends Record<string, unknown>>(payload: T, marketAccount: unknown, deployment: () => Promise<DuskDeploymentEnvelope>,
  capture?: CaptureFunding, now: () => number = Date.now): T {
  const curve = payload.concentratedCurve as ConcentratedCurveProjection | null | undefined;
  if (!curve || (curve.nextStep === null && curve.centerPriceE18 === curve.centerTargetPriceE18)) return payload;
  const market = String(payload.marketAddress);
  if (!running.has(market) && now() - (attempts.get(market) ?? -Infinity) >= FUNDING_REFRESH_MS) {
    running.add(market);
    attempts.set(market, now());
    const side = (name: 'base' | 'quote') => field(marketAccount, `${name}Side`, `${name}_side`);
    const vault = (name: 'base' | 'quote') => String(field(field(marketAccount, `${name}HlpVault`, `${name}_hlp_vault`), 'srlpVault', 'srlp_vault'));
    const selection = { market, baseMint: String(field(side('base'), 'assetMint', 'asset_mint')), quoteMint: String(field(side('quote'), 'assetMint', 'asset_mint')),
      baseVault: String(field(side('base'), 'reserveVault', 'reserve_vault')), quoteVault: String(field(side('quote'), 'reserveVault', 'reserve_vault')),
      srlpMint: String(field(marketAccount, 'srlpMint', 'srlp_mint')), baseHlpSrlpVault: vault('base'), quoteHlpSrlpVault: vault('quote') };
    void (async () => {
      const search = capture ?? (await import('./duskRecenterFundingCapture')).captureRecenterFunding;
      const result = await search(selection, curve.sourceSlot, await deployment());
      if (result.market === market) fundings.set(market, result);
    })().catch((error: unknown) => console.warn('Recenter funding search failed', error instanceof Error ? error.message : error))
      .finally(() => running.delete(market));
  }
  const known = fundings.get(market);
  if (!known?.funding || known.centerPriceE18 !== curve.centerPriceE18) return payload;
  return { ...payload, concentratedCurve: { ...curve, funding: { ...known.funding, sourceSlot: known.slot } } };
}

/** Test seam: forget every search and move. */
export function resetRecenterFunding() {
  moves.clear();
  fundings.clear();
  attempts.clear();
  running.clear();
}
