import test from 'node:test';
import assert from 'node:assert/strict';
import { createLeveragePreviewQueue, leveragePreviewKey } from '../services/duskLeveragePreviewQueue';
import type { LeverageMaximumInput } from '../services/duskLeverageMaximumInput';

test('only identical in-flight previews can share a capture', async () => {
  const input: LeverageMaximumInput = {
    schemaVersion: 'dusk-leverage-maximum-request.v1', owner: 'wallet', market: 'market', debtAsset: 'base',
    transaction: 'tx', marginAmount: '25', deploymentIdentitySha256: 'identity', minimumSourceSlot: 23,
    size: { kind: 'notional', amount: '100', multiplierBps: '40000' },
  };
  const key = leveragePreviewKey(input);
  for (const changes of [
    { owner: 'second' }, { market: 'second' }, { transaction: 'different' }, { minimumSourceSlot: 24 },
    { deploymentIdentitySha256: 'new' }, { size: undefined }, { size: { ...input.size!, amount: '101' } },
    { size: { ...input.size!, multiplierBps: '50000' } }, { size: { ...input.size!, kind: 'collateral' as const } },
  ]) assert.notEqual(leveragePreviewKey({ ...input, ...changes }), key);

  const queue = createLeveragePreviewQueue<number>();
  let count = 0;
  const read = async () => ++count;
  const values = await Promise.all(Array.from({ length: 12 }, () => queue(key, read)));
  assert.deepEqual(values, Array(12).fill(1));
  assert.equal(await queue(key, read), 2);
});

test('a cancelled reader leaves shared work running until the last reader leaves', async () => {
  const queue = createLeveragePreviewQueue<number>();
  let stops = 0;
  const run = (signal: AbortSignal) => new Promise<number>((_, reject) => {
    signal.addEventListener('abort', () => { stops++; reject(new Error('aborted')); });
  });
  const a = new AbortController(), b = new AbortController();
  const p = queue('a', run, a.signal), q = queue('a', run, b.signal);
  a.abort();
  await assert.rejects(p, { status: 499 });
  assert.equal(stops, 0);
  b.abort();
  const replacement = queue('a', async () => 42);
  await assert.rejects(q, { status: 499 });
  assert.equal(stops, 1);
  assert.equal(await replacement, 42);
});

test('admission is FIFO and bounded, and expired or cancelled work never captures a bank', async () => {
  const queue = createLeveragePreviewQueue<number>(1, 2, 30);
  const ran: number[] = [];
  let release!: (value: number) => void;
  const first = queue('first', () => new Promise<number>(resolve => { release = resolve; }));
  const work = (n: number) => async () => { ran.push(n); return n; };
  const controller = new AbortController();
  const second = queue('second', work(2), controller.signal);
  const expired = queue('expired', work(3));
  await assert.rejects(queue('overflow', work(4)), { status: 429 });
  controller.abort();
  await assert.rejects(second, { status: 499 });
  await assert.rejects(expired, { status: 429 });
  const a = queue('a', work(5)), b = queue('b', work(6));
  release(1);
  assert.deepEqual(await Promise.all([first, a, b]), [1, 5, 6]);
  assert.deepEqual(ran, [5, 6]);
});

test('worker errors reach every waiter and cannot poison the next attempt', async () => {
  const queue = createLeveragePreviewQueue<number>(1);
  const failed = queue('same', async () => { throw new Error('failed'); });
  const joined = queue('same', async () => 23);
  await Promise.all([assert.rejects(failed, /failed/), assert.rejects(joined, /failed/)]);
  assert.equal(await queue('same', async () => 71), 71);
});
