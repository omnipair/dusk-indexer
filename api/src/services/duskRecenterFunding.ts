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
import { PublicKey } from '@solana/web3.js';

export type RecenterAsset = 'base' | 'quote';

/** The market's own accounts a swap names, and the read-only key that trades. */
export interface RecenterFundingSelection {
  market: string; baseMint: string; quoteMint: string; baseVault: string; quoteVault: string;
  srlpMint: string; baseHlpSrlpVault: string; quoteHlpSrlpVault: string; payer: string;
}

/** Every account the run reads from the chain. */
export function recenterRunAccounts(selection: RecenterFundingSelection, programId: string): string[] {
  return [selection.market, futarchyAuthority(programId), selection.baseMint, selection.quoteMint, selection.baseVault,
    selection.quoteVault, selection.srlpMint, selection.baseHlpSrlpVault, selection.quoteHlpSrlpVault];
}
export const programAddress = (seed: string, programId: string) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed)], new PublicKey(programId))[0].toBase58();
export const futarchyAuthority = (programId: string) => programAddress('futarchy_authority', programId);

/** Byte offsets of the fields a run reads and writes, discriminator included. */
export interface RecenterFieldOffsets {
  /** `amm.center_price_e18` (u128). Layouts before 25 stored `center_price_nad` (u64). */
  centerPrice: { offset: number; scale: 'e18' | 'nad' };
  reserve: Record<RecenterAsset, number>;
}

/** The center at 1e18, read from account bytes. */
export function readCenterPriceE18(market: Buffer, offsets: RecenterFieldOffsets): bigint {
  const { offset, scale } = offsets.centerPrice;
  return scale === 'e18'
    ? market.readBigUInt64LE(offset) | (market.readBigUInt64LE(offset + 8) << 64n)
    : market.readBigUInt64LE(offset) * 1_000_000_000n;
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
  walkEndCenterPriceE18: string;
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
  const place = (path: string[], width: number) => {
    let layout = market, at = DISCRIMINATOR;
    for (const name of path) {
      const inner = layout?.fields?.find(field => field.property === name), within = layout?.offsetOf(name);
      if (!inner || within === undefined || within < 0) throw new Error(`Market layout cannot place ${path.join('.')}`);
      at += within;
      layout = inner;
    }
    if (layout?.span !== width) throw new Error(`Market field ${path.join('.')} is not ${width * 8} bits wide`);
    return at;
  };
  const amm = market?.fields?.find(field => field.property === 'amm');
  const e18 = amm?.fields?.some(field => field.property === 'center_price_e18') === true;
  return {
    centerPrice: e18
      ? { offset: place(['amm', 'center_price_e18'], 16), scale: 'e18' }
      : { offset: place(['amm', 'center_price_nad'], 8), scale: 'nad' },
    reserve: {
      base: place(['base_side', 'reserves', 'protected_recenter_reserve'], 8),
      quote: place(['quote_side', 'reserves', 'protected_recenter_reserve'], 8),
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
  const center = readCenterPriceE18(market, offsets);
  const moves = (value: bigint) => {
    const after = run(withReserve(market, offsets, asset, value), slot);
    return after && readCenterPriceE18(after, offsets) !== center ? after : null;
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
  let end = readCenterPriceE18(market, offsets);
  while (step) {
    const left = step.after.readBigUInt64LE(offsets.reserve[asset]);
    spent += step.need > left ? step.need - left : 0n;
    end = readCenterPriceE18(step.after, offsets);
    steps += 1;
    // A center moves at most once per slot.
    at += 1;
    if (steps >= limits.steps || now() > limits.deadline) break;
    step = minimumReserve(step.after, at, asset, offsets, run, step.need);
  }
  return { asset, nextStepRaw: first.need.toString(), walkSteps: steps, walkRaw: spent.toString(),
    walkEndCenterPriceNad: (end / 1_000_000_000n).toString(), walkEndCenterPriceE18: end.toString(), complete: step === null };
}
