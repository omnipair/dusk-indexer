/** Run with a dedicated disposable DATABASE_URL; creates only the live snapshot table. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import pool from '../config/database';
import { sharedDuskSnapshot } from '../services/duskSharedSnapshot';
if (!process.env.DATABASE_URL)
  throw new Error('Disposable DATABASE_URL required');
after(() => pool.end());
const identity = 'a'.repeat(64);
test('separate connections share one computation and a stored immutable snapshot', async () => {
  const key = `test:${randomUUID()}`,
    payload = { revision: randomUUID(), observedAt: 123, expiresAt: 456 };
  let calls = 0,
    release!: () => void,
    started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const compute = async () => {
    calls++;
    started();
    await held;
    return payload;
  };
  const request = () =>
    sharedDuskSnapshot({ key, identity, intervalMs: 1000, compute });
  const first = request();
  await entered;
  const concurrent = await Promise.all(Array.from({ length: 30 }, request));
  assert.ok(concurrent.every((value) => value === null));
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await first, payload);
  const readers = await Promise.all(Array.from({ length: 30 }, request));
  readers.forEach((value) => assert.deepEqual(value, payload));
  assert.equal(calls, 1);
  await pool.query(
    "UPDATE dusk_ingestion.live_snapshots SET refresh_after=clock_timestamp()-interval '1 second' WHERE snapshot_key=$1",
    [key],
  );
  await request();
  assert.equal(calls, 2);
  await pool.query(
    'DELETE FROM dusk_ingestion.live_snapshots WHERE snapshot_key=$1',
    [key],
  );
});
test('failed computations share a cooldown and cannot renew old capture timestamps', async () => {
  const key = `test:${randomUUID()}`;
  let calls = 0;
  const options = {
    key,
    identity,
    intervalMs: 1000,
    compute: async () => {
      calls++;
      throw new Error('RPC unavailable');
    },
  };
  await assert.rejects(sharedDuskSnapshot(options), /RPC unavailable/);
  assert.equal(await sharedDuskSnapshot(options), null);
  assert.equal(await sharedDuskSnapshot({
    ...options,
    waitForRefresh: { timeoutMs: 2000, usable: () => true },
  }), null);
  assert.equal(calls, 1);
  await pool.query(
    'DELETE FROM dusk_ingestion.live_snapshots WHERE snapshot_key=$1',
    [key],
  );
});

test('a capture can read from a pool with a single connection', async () => {
  const limited = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 1000 });
  const key = `test:${randomUUID()}`;
  try {
    const value = await sharedDuskSnapshot({
      key, identity, intervalMs: 1000,
      compute: async () => (await limited.query('SELECT 42 AS value')).rows[0],
    }, limited);
    assert.deepEqual(value, { value: 42 });
  } finally {
    await limited.query('DELETE FROM dusk_ingestion.live_snapshots WHERE snapshot_key=$1', [key]);
    await limited.end();
  }
});

test('a worker that lost its lease returns the replacement and cannot overwrite it', async () => {
  const key = `test:${randomUUID()}`;
  const selection = { key, identity, intervalMs: 1000 };
  let start!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const held = new Promise<void>(resolve => { finish = resolve; });
  const first = sharedDuskSnapshot({ ...selection, compute: async () => {
    start();
    await held;
    return 'late';
  } });
  try {
    await started;
    await pool.query("UPDATE dusk_ingestion.live_snapshots SET refresh_after=clock_timestamp()-interval '1 second' WHERE snapshot_key=$1", [key]);
    const next = await sharedDuskSnapshot({ ...selection, compute: async () => 'replacement' });
    assert.equal(next, 'replacement');
    finish();
    assert.equal(await first, 'replacement');
    assert.equal((await pool.query('SELECT payload FROM dusk_ingestion.live_snapshots WHERE snapshot_key=$1', [key])).rows[0].payload, 'replacement');
  } finally {
    finish();
    await first;
    await pool.query('DELETE FROM dusk_ingestion.live_snapshots WHERE snapshot_key=$1', [key]);
  }
});

test('a reader can wait for another replica without serving an expired revision or taking over', async () => {
  const key = `test:${randomUUID()}`;
  const selection = { key, identity, intervalMs: 1000 };
  let start!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const held = new Promise<void>(resolve => { finish = resolve; });
  const read = (timeoutMs: number) => sharedDuskSnapshot<string>({
    ...selection,
    waitForRefresh: { timeoutMs, usable: revision => revision !== 'expired' },
    compute: async () => { throw new Error('duplicate capture'); },
  });
  await sharedDuskSnapshot({ ...selection, compute: async () => 'expired' });
  await pool.query("UPDATE dusk_ingestion.live_snapshots SET refresh_after=now() WHERE snapshot_key=$1", [key]);
  const writer = sharedDuskSnapshot({ ...selection, compute: async () => {
    start();
    await held;
    return 'fresh';
  } });
  try {
    await started;
    assert.equal(await read(25), null);
    const pending = read(2000);
    await new Promise(resolve => setTimeout(resolve, 150));
    finish();
    assert.equal(await writer, 'fresh');
    assert.equal(await pending, 'fresh');
  } finally {
    finish();
    await writer;
    await pool.query('DELETE FROM dusk_ingestion.live_snapshots WHERE snapshot_key=$1', [key]);
  }
});
