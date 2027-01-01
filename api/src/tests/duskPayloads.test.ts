import test from 'node:test';
import assert from 'node:assert/strict';
import {
  currentPayload,
  payloadDependencies,
  payloadSelection,
  PayloadEnvelope,
} from '../services/duskPayloads';
import type { DuskDeploymentEnvelope } from '../services/duskDeploymentService';
const market = '11111111111111111111111111111111';
test('payload selections reject ambiguous fields, noncanonical markets and unbounded history', () => {
  assert.deepEqual(payloadSelection({ kind: 'markets' }), { kind: 'markets' });
  assert.deepEqual(payloadSelection({ kind: 'wallet', owner: market }), {
    kind: 'wallet',
    owner: market,
  });
  assert.deepEqual(payloadSelection({ kind: 'statistics', range: '24h' }), {
    kind: 'statistics',
    range: '24h',
  });
  assert.deepEqual(
    payloadSelection({
      kind: 'candles',
      market,
      side: 'base',
      resolutionSeconds: '900',
    }),
    { kind: 'candles', market, side: 'base', resolutionSeconds: 900 },
  );
  for (const input of [
    { kind: 'wallet', owner: market, market },
    { kind: 'wallet', owner: 'invalid' },
    { kind: 'statistics', range: '7d' },
    { kind: 'statistics', range: ['24h'] },
    { kind: 'statistics', range: 'all', owner: market },
    { kind: 'markets', market },
    { kind: 'trades', market, owner: market },
    { kind: 'trades', market: market + '1' },
    { kind: 'candles', market, side: 'base', resolutionSeconds: '1' },
    { kind: 'candles', market, side: 'base', resolutionSeconds: ['900'] },
  ])
    assert.throws(() => payloadSelection(input));
});
test('shared payload delivery preserves evidence age and checks identity after cache reads', async () => {
  const deployment = {
    deploymentIdentitySha256: 'a'.repeat(64),
    sourceSlot: 100,
  } as DuskDeploymentEnvelope;
  const selection = { kind: 'markets' as const };
  const value: PayloadEnvelope = {
    success: true,
    deployment,
    data: {
      schemaVersion: 'dusk-payload.v1',
      selection,
      revision: 'r1',
      sourceSlot: 100,
      observedAt: Date.now() - 1000,
      expiresAt: Date.now() + 10_000,
      payload: { markets: [] },
    },
  };
  let calls = 0,
    upgraded = false;
  const deps = {
    envelope: async (floor: number) => {
      assert.ok(floor === 0 || floor === 100);
      return {
        ...deployment,
        deploymentIdentitySha256:
          upgraded && ++calls > 1
            ? 'b'.repeat(64)
            : deployment.deploymentIdentitySha256,
      };
    },
    shared: async (options: { key: string; intervalMs: number }) => {
      assert.ok(options.key.includes(deployment.deploymentIdentitySha256));
      assert.equal(options.intervalMs, 2000);
      return value;
    },
    capture: async () => {
      throw new Error('Cache hit must not recapture');
    },
  } as unknown as typeof payloadDependencies;
  const delivered = await currentPayload(selection, deps);
  assert.equal(delivered?.data, value.data);
  assert.equal(delivered?.data.observedAt, value.data.observedAt);
  upgraded = true;
  await assert.rejects(currentPayload(selection, deps), /deployment changed/);
  upgraded = false;
  value.data.expiresAt = Date.now();
  assert.equal(await currentPayload(selection, deps), null);
});

test('concurrent holdings bootstrap and socket reads share an in-flight capture only', async () => {
  const deployment = { deploymentIdentitySha256: 'c'.repeat(64), sourceSlot: 99 } as DuskDeploymentEnvelope;
  const selection = { kind: 'wallet-assets' as const, owner: market };
  const value: PayloadEnvelope = {
    success: true, deployment,
    data: { schemaVersion: 'dusk-payload.v1', selection, revision: 'r1', sourceSlot: 99,
      observedAt: Date.now(), expiresAt: Date.now() + 15_000, payload: {} },
  };
  let reads = 0;
  const deps: typeof payloadDependencies = {
    envelope: async () => deployment,
    shared: async options => { reads++; return options.compute(); },
    capture: async () => value,
  };
  const [rest, socket] = await Promise.all([currentPayload(selection, deps), currentPayload(selection, deps)]);
  assert.equal(reads, 1);
  assert.equal(rest?.data, value.data);
  assert.equal(socket?.data, value.data);
  await currentPayload(selection, deps);
  assert.equal(reads, 2);
});

test('overlapping statistics reads join only their own range and do not cache the result locally', async () => {
  const deployment = { deploymentIdentitySha256: 'd'.repeat(64), sourceSlot: 99 } as DuskDeploymentEnvelope;
  const all = { kind: 'statistics', range: 'all' } as const;
  const day = { kind: 'statistics', range: '24h' } as const;
  let start!: () => void, finish!: () => void, reads = 0;
  const started = new Promise<void>(resolve => { start = resolve; });
  const held = new Promise<void>(resolve => { finish = resolve; });
  const deps: typeof payloadDependencies = {
    envelope: async () => deployment,
    shared: async options => {
      assert.ok(options.waitForRefresh);
      reads++;
      return options.compute();
    },
    capture: async selection => {
      const revision = String(reads);
      start();
      await held;
      return { success: true, deployment,
        data: { schemaVersion: 'dusk-payload.v1', selection, revision, sourceSlot: 99,
          observedAt: Date.now(), expiresAt: Date.now() + 60_000, payload: {} } };
    },
  };
  const first = currentPayload(all, deps);
  await started;
  const overlapping = [all, day, day, all].map(selection => currentPayload(selection, deps));
  finish();
  const results = await Promise.all([first, ...overlapping]);
  assert.equal(reads, 2);
  assert.deepEqual(results.map(r => r?.data.revision), ['1', '1', '2', '2', '1']);
  assert.equal((await currentPayload(all, deps))?.data.revision, '3');
});
