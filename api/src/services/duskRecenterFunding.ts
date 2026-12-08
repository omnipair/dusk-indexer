/**
 * What a concentrated market's protected recenter reserve must hold to move
 * its center, measured with the program itself.
 *
 * The program moves the center one controller step at a time, inside any
 * instruction that settles the curve, and only when the reserve funds the
 * step. That rule is the program's and is never re-derived here. A run puts
 * a candidate reserve into the captured market, executes the program once and
 * reports the resulting account; the search finds the smallest reserve whose
 * run moves the center, exact to one raw unit, then repeats from the moved
 * state to walk the center to its target.
 */
import type { Idl } from '@coral-xyz/anchor';
import { BorshCoder } from '@coral-xyz/anchor';

export type RecenterAsset = 'base' | 'quote';

/** Byte offsets of the fields a run reads and writes, discriminator included. */
export interface RecenterFieldOffsets {
  centerPriceNad: number;
  reserve: Record<RecenterAsset, number>;
}

/** Executes the program's controller once at `slot` on these account bytes:
 * the resulting account, or null when the run fails. */
export type RecenterRun = (market: Buffer, slot: number) => Buffer | null;

export interface RecenterFunding {
  asset: RecenterAsset;
  /** What the reserve must hold for the next step to move the center. */
  nextStepRaw: string;
  walkSteps: number;
  /** What the reserve spends across the walk, each step funded at its minimum. */
  walkRaw: string;
  walkEndCenterPriceNad: string;
  /** False when the step or time budget ended the walk before the target. */
  complete: boolean;
}

const DISCRIMINATOR = 8;
const U64_MAX = (1n << 64n) - 1n;

type Layout = { span: number; property?: string; fields?: Layout[]; offsetOf(property: string): number | undefined };

/** Offsets from the pinned IDL's own Borsh layout; a field it cannot place fixed refuses. */
export function recenterFieldOffsets(idl: Idl): RecenterFieldOffsets {
  const accounts = new BorshCoder(idl).accounts as unknown as { accountLayouts: Map<string, { layout?: Layout } | Layout> };
  const entry = accounts.accountLayouts.get('Market');
  const market = (entry && 'layout' in entry && entry.layout ? entry.layout : entry) as Layout | undefined;
  const offset = (path: string[]) => {
    let layout = market, at = DISCRIMINATOR;
    for (const name of path) {
      const inner = layout?.fields?.find(field => field.property === name), within = layout?.offsetOf(name);
      if (!inner || within === undefined || within < 0) throw new Error(`Market layout cannot place ${path.join('.')}`);
      at += within;
      layout = inner;
    }
    if (layout?.span !== 8) throw new Error(`Market field ${path.join('.')} is not a u64`);
    return at;
  };
  return {
    centerPriceNad: offset(['amm', 'center_price_nad']),
    reserve: {
      base: offset(['base_side', 'reserves', 'protected_recenter_reserve']),
      quote: offset(['quote_side', 'reserves', 'protected_recenter_reserve']),
    },
  };
}

function withReserve(market: Buffer, offsets: RecenterFieldOffsets, asset: RecenterAsset, value: bigint): Buffer {
  const copy = Buffer.from(market);
  copy.writeBigUInt64LE(value, offsets.reserve[asset]);
  return copy;
}

/** The smallest reserve of `asset` whose run moves the center, and that run. */
function minimumReserve(market: Buffer, slot: number, asset: RecenterAsset, offsets: RecenterFieldOffsets,
  run: RecenterRun, hint = 0n): { need: bigint; after: Buffer } | null {
  const center = market.readBigUInt64LE(offsets.centerPriceNad);
  const moves = (value: bigint) => {
    const after = run(withReserve(market, offsets, asset, value), slot);
    return after && after.readBigUInt64LE(offsets.centerPriceNad) !== center ? after : null;
  };
  // Bracket: `low` never moves (-1 is "nothing tried"), `high` moves. Start
  // from what the reserve holds, or the previous step's cost when larger.
  let low = -1n, high = market.readBigUInt64LE(offsets.reserve[asset]);
  if (hint > high) high = hint;
  if (high === 0n) high = 1n;
  let after = moves(high);
  while (!after) {
    if (high === U64_MAX) return null;
    low = high;
    high = high > U64_MAX / 2n ? U64_MAX : high * 2n;
    after = moves(high);
  }
  while (high - low > 1n) {
    const middle = low + (high - low) / 2n, moved = moves(middle);
    if (moved) { high = middle; after = moved; } else low = middle;
  }
  return { need: high, after };
}

/** Null when no reserve of either asset moves the center: on target, or blocked. */
export function searchRecenterFunding(market: Buffer, slot: number, offsets: RecenterFieldOffsets, run: RecenterRun,
  limits: { steps: number; deadline: number; now?: () => number } = { steps: 64, deadline: Infinity }): RecenterFunding | null {
  const now = limits.now ?? Date.now;
  let asset: RecenterAsset = 'quote', first = minimumReserve(market, slot, 'quote', offsets, run);
  if (!first) { asset = 'base'; first = minimumReserve(market, slot, 'base', offsets, run); }
  if (!first) return null;
  let step: { need: bigint; after: Buffer } | null = first, steps = 0, spent = 0n, at = slot;
  let end = market.readBigUInt64LE(offsets.centerPriceNad);
  while (step) {
    const left = step.after.readBigUInt64LE(offsets.reserve[asset]);
    spent += step.need > left ? step.need - left : 0n;
    end = step.after.readBigUInt64LE(offsets.centerPriceNad);
    steps += 1;
    // A center moves at most once per slot.
    at += 1;
    if (steps >= limits.steps || now() > limits.deadline) break;
    step = minimumReserve(step.after, at, asset, offsets, run, step.need);
  }
  return { asset, nextStepRaw: first.need.toString(), walkSteps: steps, walkRaw: spent.toString(),
    walkEndCenterPriceNad: end.toString(), complete: step === null };
}
