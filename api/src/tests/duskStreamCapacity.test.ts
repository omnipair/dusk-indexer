import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDuskSnapshotHub,
  type SnapshotValue,
} from '../services/duskSnapshotStream';
import {
  DuskStreamCapacityError,
  streamCapacityFromEnv,
  streamCapacityReporter,
} from '../services/duskStreamCapacity';
import { createPayloadHub } from '../services/duskPayloadStream';
import type { PayloadSelection } from '../services/duskPayloads';

const idle = { snapshot() {}, unavailable() {} };
const value = (): SnapshotValue => ({
  data: { revision: 'r1', expiresAt: Date.now() + 15_000 },
  deployment: { deploymentIdentitySha256: 'a'.repeat(64) },
});
const capacityLines = (calls: { arguments: unknown[] }[]) =>
  calls.filter((call) => call.arguments[0] === 'Dusk stream capacity reached');

test('a full pool refuses a new topic with a capacity error and still admits viewers of a running one', (t) => {
  const warnings = t.mock.method(console, 'warn', () => {}).mock;
  const hub = createDuskSnapshotHub<string, SnapshotValue>(
    async () => value(),
    (selection) => selection,
    0,
    { pool: 'test-pool', capacity: 2 },
  );
  const stops = [hub.subscribe('a', idle), hub.subscribe('b', idle)];
  assert.throws(
    () => hub.subscribe('c', idle),
    (error) =>
      error instanceof DuskStreamCapacityError &&
      error.code === 'stream-capacity' &&
      error.status === 429 &&
      error.pool === 'test-pool' &&
      error.capacity === 2,
  );
  stops.push(hub.subscribe('a', idle));
  assert.equal(hub.refusal('b'), null);
  assert.ok(hub.refusal('c') instanceof DuskStreamCapacityError);
  assert.equal(hub.size, 2);
  stops[1]();
  assert.equal(hub.refusal('c'), null, 'a topic that ends frees its slot');
  stops.push(hub.subscribe('c', idle));
  for (const stop of stops) stop();
  assert.equal(hub.size, 0);
  // Two refusals inside a minute produce one line.
  assert.equal(capacityLines(warnings.calls).length, 1);
});

test('capacity logs at most once a minute per pool and counts the refusals in between', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const warnings = t.mock.method(console, 'warn', () => {}).mock;
  const report = streamCapacityReporter('wallet-payloads', 32);
  report(32);
  report(32);
  report(32);
  assert.deepEqual(warnings.calls.map((call) => call.arguments), [
    ['Dusk stream capacity reached', { pool: 'wallet-payloads', capacity: 32, active: 32, refused: 1 }],
  ]);
  t.mock.timers.tick(59_999);
  report(32);
  assert.equal(warnings.calls.length, 1);
  t.mock.timers.tick(1);
  report(31);
  assert.deepEqual(warnings.calls[1].arguments, [
    'Dusk stream capacity reached',
    { pool: 'wallet-payloads', capacity: 32, active: 31, refused: 4 },
  ]);
  const other = streamCapacityReporter('shared-payloads', 32);
  other(32);
  assert.equal(warnings.calls.length, 3, 'each pool reports on its own');
});

test('pool sizes from the environment are whole numbers from 1 to 1024', () => {
  const name = 'DUSK_TEST_STREAM_CAPACITY';
  const read = (raw?: string) => {
    if (raw === undefined) delete process.env[name];
    else process.env[name] = raw;
    try {
      return streamCapacityFromEnv(name, 32);
    } finally {
      delete process.env[name];
    }
  };
  assert.equal(read(), 32);
  assert.equal(read('  '), 32);
  assert.equal(read('64'), 64);
  assert.equal(read(' 1024 '), 1024);
  for (const bad of ['0', '-1', '1.5', '1e3', '1025', 'lots', '012'])
    assert.throws(() => read(bad), /DUSK_TEST_STREAM_CAPACITY must be an integer from 1 to 1024/);
});

test('connected wallets and shared feeds fill separate pools', (t) => {
  t.mock.method(console, 'warn', () => {});
  const hub = createPayloadHub(async () => null, { wallet: 2, shared: 1 });
  const wallet = (n: number): PayloadSelection => ({ kind: 'wallet', owner: `owner-${n}` });
  const stops = [
    hub.subscribe(wallet(1), idle),
    hub.subscribe(wallet(2), idle),
    hub.subscribe({ kind: 'wallet-assets', owner: 'owner-3' }, idle),
    hub.subscribe({ kind: 'markets' }, idle),
  ];
  assert.throws(
    () => hub.subscribe(wallet(3), idle),
    (error) => error instanceof DuskStreamCapacityError && error.pool === 'wallet-payloads',
  );
  assert.throws(
    () => hub.subscribe({ kind: 'statistics', range: '24h' }, idle),
    (error) => error instanceof DuskStreamCapacityError && error.pool === 'shared-payloads',
  );
  assert.equal(hub.refusal({ kind: 'markets' }), null, 'a running shared feed takes more viewers');
  assert.equal(hub.refusal(wallet(1)), null, 'so does a running wallet feed');
  assert.deepEqual(hub.size, { wallet: 2, assets: 1, shared: 1 });
  for (const stop of stops) stop();
  assert.deepEqual(hub.size, { wallet: 0, assets: 0, shared: 0 });
});
