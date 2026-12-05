/**
 * The borrow APR each side reaches 1, 3 and 7 days ahead if nothing touches
 * the market, measured with the program instead of re-derived.
 *
 * The program accrues a side in one interval from its last checkpoint: the
 * rate's direction comes from the coverage and utilization at that
 * checkpoint, and the APR moves exponentially across the interval, floored
 * and capped. Running its own `preview_market` with the clock warped ahead is
 * therefore exactly the APR a borrower would meet at that time if no one
 * trades, borrows, repays or moves liquidity before then.
 *
 * Searches run in the background, at most once a minute per market, and a
 * read never waits for one. A result is published only while the market's
 * rate inputs (its debt book, side reserves, hLP vaults and tranches) are
 * byte-for-byte the state the program ran on, so it never describes a market
 * that has since changed.
 */
import { oracleReportAccounts, type IndexedOraclePolicy } from './duskOraclePolicy';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';
import type { FrozenRateOutlook, RateOutlookSelection } from './duskBorrowRateOutlookEngine';

export const RATE_OUTLOOK_DAYS = [1, 3, 7] as const;

export interface BorrowRateOutlookHorizon {
  afterSeconds: number;
  slot: number;
  baseBorrowAprNad: string;
  quoteBorrowAprNad: string;
}

export interface BorrowRateOutlookProjection {
  schemaVersion: 'dusk-borrow-rate-outlook.v1';
  basis: 'program-preview-without-activity.v1';
  /** The bank the program ran on; at or before the market state's slot. */
  sourceSlot: number;
  horizons: BorrowRateOutlookHorizon[];
}

/** The market fields every rate input is read from. */
const RATE_INPUTS = ['debt', 'baseSide', 'quoteSide', 'baseHlpVault', 'quoteHlpVault', 'tranches'] as const;

const camelKey = (key: string) => key.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

/** A decoded value as a canonical string: snake or camel keys, BN, bigint,
 *  PublicKey and byte arrays all read the same way. */
function canonical(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (value instanceof Uint8Array) return `[${Array.from(value).join(',')}]`;
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown> & { toBase58?: () => string };
  if (typeof record.toBase58 === 'function') return JSON.stringify(record.toBase58());
  if (Object.getPrototypeOf(value) !== Object.prototype && typeof (value as { toString?: unknown }).toString === 'function')
    return String(value);
  return `{${Object.entries(record).map(([key, item]) => [camelKey(key), canonical(item)] as const)
    .sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${key}:${item}`).join(',')}}`;
}

/** The market's rate inputs as one string; equal strings mean the program
 *  would start the same accrual interval from the same state. */
export function rateInputsKey(market: unknown): string {
  const record = market as Record<string, unknown>;
  const field = (name: string) => record[name] ?? record[name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)];
  return RATE_INPUTS.map(name => `${name}=${canonical(field(name))}`).join(';');
}

export function projectBorrowRateOutlook(result: FrozenRateOutlook): BorrowRateOutlookProjection {
  return {
    schemaVersion: 'dusk-borrow-rate-outlook.v1',
    basis: 'program-preview-without-activity.v1',
    sourceSlot: result.slot,
    horizons: result.horizons.map(({ days, slot, baseBorrowAprNad, quoteBorrowAprNad }) =>
      ({ afterSeconds: days * 86_400, slot, baseBorrowAprNad, quoteBorrowAprNad })),
  };
}

type CaptureOutlook = (selection: Omit<RateOutlookSelection, 'payer'>, minimumSourceSlot: number,
  deployment: DuskDeploymentEnvelope) => Promise<FrozenRateOutlook>;

const OUTLOOK_REFRESH_MS = 60_000;
/** A market that moved since its last search is searched again sooner. */
const OUTLOOK_STALE_REFRESH_MS = 15_000;
const outlooks = new Map<string, FrozenRateOutlook>();
const attempts = new Map<string, number>();
const running = new Set<string>();

/**
 * Attaches the last search for this market while its rate inputs are still
 * the ones the program ran on, and starts a fresh search in the background
 * when the last one is a minute old (15 s once the market has moved). A read
 * never waits for, or fails on, a search.
 */
export function withBorrowRateOutlook<T extends Record<string, unknown>>(payload: T, marketAccount: unknown,
  deployment: () => Promise<DuskDeploymentEnvelope>, capture?: CaptureOutlook,
  now: () => number = Date.now): T & { borrowRateOutlook: BorrowRateOutlookProjection | null } {
  const state = payload.state as { sourceSlot?: unknown } | undefined;
  const sourceSlot = Number(state?.sourceSlot);
  if (!payload.borrowController || !Number.isSafeInteger(sourceSlot)) return { ...payload, borrowRateOutlook: null };
  const market = String(payload.marketAddress);
  const inputs = rateInputsKey(marketAccount);
  const known = outlooks.get(market);
  const current = known !== undefined && known.inputsKey === inputs && known.slot <= sourceSlot;
  const wait = known === undefined || current ? OUTLOOK_REFRESH_MS : OUTLOOK_STALE_REFRESH_MS;
  if (!running.has(market) && now() - (attempts.get(market) ?? -Infinity) >= wait) {
    running.add(market);
    attempts.set(market, now());
    const selection = { market, oracleAccounts: oracleReportAccounts((payload.oraclePolicy ?? null) as IndexedOraclePolicy | null) };
    void (async () => {
      const search = capture ?? (await import('./duskBorrowRateOutlookCapture')).captureBorrowRateOutlook;
      const result = await search(selection, sourceSlot, await deployment());
      if (result.market === market) outlooks.set(market, result);
    })().catch(() => undefined).finally(() => running.delete(market));
  }
  return { ...payload, borrowRateOutlook: current ? projectBorrowRateOutlook(known) : null };
}

/** Test seam: forget every search. */
export function resetBorrowRateOutlook() {
  outlooks.clear();
  attempts.clear();
  running.clear();
}
