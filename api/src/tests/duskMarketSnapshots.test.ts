import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { loadPinnedProtocol } from '../config/duskProtocol';
import { publishDuskReadChange } from '../services/duskChangeBus';
import { invalidateDuskReadCaches } from '../services/duskInvalidationService';
import type { DuskDeploymentEnvelope } from '../services/duskDeploymentService';
import { createMarketSnapshots, marketPreviewStatus } from '../services/duskMarketSurface';

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const deployment = { deploymentIdentitySha256: 'a'.repeat(64), sourceSlot: 100 } as DuskDeploymentEnvelope;
const other = { ...deployment, deploymentIdentitySha256: 'b'.repeat(64) };

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 });
  const floors: number[] = [];
  let calls = 0;
  let current = deployment;
  let capture = async () => {};
  const snapshots = createMarketSnapshots(async () => {
    const sourceSlot = 110 + ++calls;
    await capture();
    return {
      projected: [{ marketAddress: 'A', state: { sourceSlot }, createdTxSig: null, createdSlot: null,
        createdAt: null, historyFromCreation: false }],
      config: { network: 'mainnet-beta', protocolRevision: 'test', programId: 'program',
        leverageDelegateProgramId: 'delegate', payer: null, markets: [],
        parameterTimelockSeconds: '0', parameterExecutionWindowSeconds: '0' },
      sourceSlot,
    };
  }, async (floor = 0) => {
    floors.push(floor);
    return { ...current, sourceSlot: Math.max(current.sourceSlot, floor) };
  });
  t.after(snapshots.stop);
  return {
    ...snapshots, floors, calls: () => calls,
    switchDeployment: () => { current = other; },
    hold: () => {
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      capture = () => held;
      return () => { capture = async () => {}; release(); };
    },
    fail: () => { capture = async () => { throw new Error('RPC unavailable'); }; },
    tick: async (ms: number) => { t.mock.timers.tick(ms); await flush(); },
  };
}

test('startup, cold readers and status share one capture, then serve it during refresh', async t => {
  const h = harness(t);
  const finish = h.hold();
  h.start();
  h.start();
  await flush();
  const readers = Promise.all(Array.from({ length: 20 }, () => h.read(deployment)));
  const status = marketPreviewStatus(deployment, h.read);
  assert.equal(h.calls(), 1);
  finish();
  const [first, ...rest] = await readers;
  assert.deepEqual(await status, { total: 1, failing: [], error: null });
  assert.ok(rest.every(snapshot => snapshot === first));
  assert.deepEqual(h.floors, [0, 111]);
  assert.equal(h.market(deployment, 'A'), first.projected[0]);
  assert.equal(h.market(deployment, 'unknown'), undefined);
  assert.equal(h.market(other, 'A'), undefined);

  const refresh = h.hold();
  await h.tick(2_000);
  assert.equal(h.calls(), 2);
  assert.equal(await h.read(deployment), first);
  await h.tick(2_500);
  assert.equal(h.calls(), 2, 'slow refresh cannot overlap the next tick');
  refresh();
  await flush();
  const next = await h.read(deployment);
  assert.equal(next.sourceSlot, 112);
  assert.notEqual(next.revision, first.revision);
  assert.equal(next.observedAt, first.observedAt + 2_000);
  h.stop();
  await h.tick(10_000);
  assert.equal(h.market(deployment, 'A'), undefined);
  assert.equal(h.calls(), 2);
});

test('a hit never renews age and an expired entry joins the pending replacement', async t => {
  const h = harness(t);
  h.start();
  await flush();
  const finish = h.hold();
  await h.tick(2_000);
  await h.tick(2_999);
  assert.equal((await h.read(deployment)).sourceSlot, 111);
  await h.tick(1);
  assert.equal(h.market(deployment, 'A'), undefined);
  const waiting = h.read(deployment);
  finish();
  assert.equal((await waiting).sourceSlot, 112);
  assert.equal(h.calls(), 2);
});

test('a committed change detaches an old capture and its late result cannot replace the new one', async t => {
  const h = harness(t);
  h.start();
  await flush();
  const finish = h.hold();
  await h.tick(2_000);
  const pin = loadPinnedProtocol();
  invalidateDuskReadCaches(JSON.stringify({
    cluster: pin.cluster, programId: pin.dusk.programId, idlHash: pin.dusk.idlCanonicalSha256,
    protocolRevision: pin.revision, slot: pin.historyFirstSlot,
  }));
  assert.equal(h.market(deployment, 'A'), undefined);
  const next = h.read(deployment);
  assert.equal(h.calls(), 3);
  finish();
  assert.equal((await next).sourceSlot, 113);
  await flush();
  assert.equal((await h.read(deployment)).sourceSlot, 113);
});

test('a disconnected listener or shutdown disables reuse and resync restarts production', async t => {
  const h = harness(t);
  h.start(false);
  await h.tick(10_000);
  assert.equal(h.calls(), 0);
  publishDuskReadChange({ kind: 'resync', sourceSlot: 0 });
  await flush();
  assert.ok(h.market(deployment, 'A'));
  publishDuskReadChange({ kind: 'unavailable', sourceSlot: 0 });
  assert.equal(h.market(deployment, 'A'), undefined);
  await h.read(deployment);
  await h.read(deployment);
  await h.tick(10_000);
  assert.equal(h.calls(), 3);
  const finish = h.hold();
  publishDuskReadChange({ kind: 'resync', sourceSlot: 0 });
  await flush();
  h.stop();
  finish();
  await flush();
  await h.tick(5_000);
  assert.equal(h.calls(), 4);
  assert.equal(h.market(deployment, 'A'), undefined);
});

test('refresh failure evicts a prior success and reaches the status check', async t => {
  const h = harness(t);
  h.start();
  await flush();
  h.fail();
  await h.tick(2_000);
  assert.equal(h.market(deployment, 'A'), undefined);
  assert.equal((await marketPreviewStatus(deployment, h.read)).error, 'RPC unavailable');
});

test('an identity change or overlong capture cannot publish', async t => {
  const h = harness(t);
  const finish = h.hold();
  h.start();
  await flush();
  const waiting = h.read(deployment);
  h.switchDeployment();
  finish();
  await assert.rejects(waiting, /Deployment changed/);
  assert.equal(h.market(deployment, 'A'), undefined);
  const slow = h.hold();
  const pending = h.read(other);
  await h.tick(5_000);
  slow();
  // Callers that waited for a live read retain the original observation.
  // No later caller can reuse a capture that consumed its lifetime.
  const late = await pending;
  assert.equal(late.observedAt, Date.now() - 5_000);
  assert.equal(h.market(other, 'A'), undefined);
  assert.equal((await h.read(other)).sourceSlot, 113);
});
