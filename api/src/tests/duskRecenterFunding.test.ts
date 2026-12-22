import test from 'node:test';
import assert from 'node:assert/strict';
import { BorshCoder } from '@coral-xyz/anchor';
import { portfolioFixture } from './duskPortfolioFixtures';
import { duskRawIdl } from '../services/duskMarketSimulation';
import { readCenterPriceE18, recenterFieldOffsets, searchRecenterFunding, RecenterFieldOffsets, RecenterRun } from '../services/duskRecenterFunding';

/** A stand-in market: center, quote reserve, base reserve, last move slot. */
const OFFSETS: RecenterFieldOffsets = { centerPrice: { offset: 0, scale: 'nad' }, reserve: { quote: 8, base: 16 } };
function market(center: bigint, quote: bigint, base = 0n, lastMove = 0n) {
  const bytes = Buffer.alloc(32);
  bytes.writeBigUInt64LE(center, 0);
  bytes.writeBigUInt64LE(quote, 8);
  bytes.writeBigUInt64LE(base, 16);
  bytes.writeBigUInt64LE(lastMove, 24);
  return bytes;
}

/** A controller that steps the center 1,000 toward `target` once per slot when
 * `asset`'s reserve holds `cost(center)`, spending exactly that. */
function controller(target: bigint, cost: (center: bigint) => bigint, asset: 'quote' | 'base' = 'quote'): RecenterRun & { runs: number } {
  const at = asset === 'quote' ? 8 : 16;
  const run = ((bytes: Buffer, slot: number) => {
    run.runs++;
    const center = bytes.readBigUInt64LE(0), reserve = bytes.readBigUInt64LE(at), lastMove = bytes.readBigUInt64LE(24);
    if (center === target || BigInt(slot) <= lastMove || reserve < cost(center)) return Buffer.from(bytes);
    const after = Buffer.from(bytes);
    after.writeBigUInt64LE(center > target ? (center - target > 1000n ? center - 1000n : target) : (target - center > 1000n ? center + 1000n : target), 0);
    after.writeBigUInt64LE(reserve - cost(center), at);
    after.writeBigUInt64LE(BigInt(slot), 24);
    return after;
  }) as RecenterRun & { runs: number };
  run.runs = 0;
  return run;
}

test('finds the exact smallest reserve that moves the center, then walks it to the target', () => {
  const cost = (center: bigint) => 3_000_000n + (center - 95_000n) * 13n;
  const run = controller(95_000n, cost);
  const funding = searchRecenterFunding(market(100_000n, 248_593n), 50, OFFSETS, run)!;
  assert.equal(funding.asset, 'quote');
  assert.equal(funding.nextStepRaw, String(cost(100_000n)));
  assert.equal(funding.walkSteps, 5);
  assert.equal(funding.walkEndCenterPriceNad, '95000');
  assert.equal(funding.walkRaw, String([100_000n, 99_000n, 98_000n, 97_000n, 96_000n].reduce((sum, c) => sum + cost(c), 0n)));
  assert.equal(funding.complete, true);
  // one bracket and one bisection per step, never a linear scan
  assert.ok(run.runs < 5 * 2 * 64, `${run.runs} runs`);
});

test('a reserve that already funds the step reports its true minimum', () => {
  const funding = searchRecenterFunding(market(100_000n, 9_000_000n), 50, OFFSETS, controller(99_000n, () => 4_000_000n))!;
  assert.equal(funding.nextStepRaw, '4000000');
  assert.equal(funding.walkSteps, 1);
});

test('falls back to the base reserve when quote cannot fund the move', () => {
  const funding = searchRecenterFunding(market(90_000n, 10n, 0n), 50, OFFSETS, controller(92_000n, () => 777n, 'base'))!;
  assert.equal(funding.asset, 'base');
  assert.equal(funding.nextStepRaw, '777');
  assert.equal(funding.walkSteps, 2);
  assert.equal(funding.walkEndCenterPriceNad, '92000');
});

test('nothing to fund on target, and nothing claimed when the program refuses every run', () => {
  assert.equal(searchRecenterFunding(market(95_000n, 0n), 50, OFFSETS, controller(95_000n, () => 1n)), null);
  assert.equal(searchRecenterFunding(market(100_000n, 0n), 50, OFFSETS, () => null), null);
});

test('a step or time budget ends the walk without losing the next step', () => {
  const capped = searchRecenterFunding(market(100_000n, 0n), 50, OFFSETS, controller(0n, () => 5n), { steps: 3, deadline: Infinity })!;
  assert.deepEqual([capped.nextStepRaw, capped.walkSteps, capped.walkRaw, capped.complete], ['5', 3, '15', false]);
  let clock = 0;
  const late = searchRecenterFunding(market(100_000n, 0n), 50, OFFSETS, controller(0n, () => 5n),
    { steps: 64, deadline: 1, now: () => clock++ })!;
  assert.equal(late.nextStepRaw, '5');
  assert.equal(late.complete, false);
});

test('reads the center and both reserves where the pinned layout puts them', () => {
  const raw = portfolioFixture().source.groups[0].marketAccount;
  const bytes = Buffer.from(raw.data, 'base64');
  const decoded = new BorshCoder(duskRawIdl()).accounts.decode('Market', bytes);
  const offsets = recenterFieldOffsets(duskRawIdl());
  assert.equal(offsets.centerPrice.scale, 'e18');
  assert.equal(readCenterPriceE18(bytes, offsets).toString(), decoded.amm.center_price_e18.toString());
  for (const side of ['base', 'quote'] as const) {
    const patched = Buffer.from(bytes);
    patched.writeBigUInt64LE(123_456_789n, offsets.reserve[side]);
    const after = new BorshCoder(duskRawIdl()).accounts.decode('Market', patched);
    assert.equal(after[`${side}_side`].reserves.protected_recenter_reserve.toString(), '123456789');
    assert.equal(after[`${side === 'base' ? 'quote' : 'base'}_side`].reserves.protected_recenter_reserve.toString(),
      decoded[`${side === 'base' ? 'quote' : 'base'}_side`].reserves.protected_recenter_reserve.toString());
  }
});
