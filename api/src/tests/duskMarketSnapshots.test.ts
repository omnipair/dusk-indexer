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

test('cold readers and status share one capture, then serve it during refresh', async t => {
  const h = harness(t);
  const finish = h.hold();
  h.start();
  h.start();
  await flush();
  assert.equal(h.calls(), 0, 'startup waits for demand');
  const readers = Promise.all(Array.from({ length: 20 }, () => h.read(deployment)));
  const status = marketPreviewStatus(deployment, h.read);
  assert.equal(h.calls(), 1);
  finish();
  const [first, ...rest] = await readers;
  assert.deepEqual(await status, { total: 1, failing: [], error: null });
  assert.ok(rest.every(snapshot => snapshot === first));
  assert.deepEqual(h.floors, [111]);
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
  await h.read(deployment);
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
  await h.read(deployment);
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
  assert.equal(h.calls(), 0);
  await h.read(deployment);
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
  await h.read(deployment);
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

test('idle refresh slows at 30s, stops at 120s and stays stopped through resync until a reader returns', async t => {
  const h = harness(t);
  h.start();
  await h.read(deployment);
  for (let i = 0; i < 15; i++) await h.tick(2_000);
  assert.equal(h.calls(), 16);
  await h.tick(9_999);
  assert.equal(h.calls(), 16);
  await h.tick(1);
  assert.equal(h.calls(), 17);
  for (let i = 0; i < 7; i++) await h.tick(10_000);
  assert.equal(h.calls(), 24);
  const envelopeReads = h.floors.length;
  await h.tick(10_000);
  publishDuskReadChange({ kind: 'unavailable', sourceSlot: 0 });
  publishDuskReadChange({ kind: 'resync', sourceSlot: 0 });
  await h.tick(120_000);
  assert.equal(h.calls(), 24);
  assert.equal(h.floors.length, envelopeReads, 'no idle envelope polling');

  const finish = h.hold();
  const status = marketPreviewStatus(deployment, h.read);
  const readers = Promise.all(Array.from({ length: 20 }, () => h.read(deployment)));
  assert.equal(h.calls(), 25);
  finish();
  assert.equal((await status).total, 1);
  assert.ok((await readers).every(row => row.sourceSlot === 135));
  await h.tick(2_000);
  assert.equal(h.calls(), 26);
  for (let i = 0; i < 4; i++) await h.tick(2_000);
  assert.equal(h.calls(), 30);
});

test('a targeted cache hit during cooldown wakes the producer immediately and cancels the slow timer', async t => {
  const h = harness(t);
  h.start();
  await h.read(deployment);
  for (let i = 0; i < 15; i++) await h.tick(2_000);
  await h.tick(3_000);
  const finish = h.hold();
  assert.ok(h.market(deployment, 'A'));
  await flush();
  assert.equal(h.calls(), 17);
  assert.equal((await h.read(deployment)).sourceSlot, 126);
  finish();
  await flush();
  for (let i = 0; i < 3; i++) await h.tick(2_000);
  assert.equal(h.calls(), 20);
  await h.tick(1_000);
  assert.equal(h.calls(), 20, 'the old 40s timer must not fire');
});

test('a returning reader in the idle cache gap gets a live snapshot without waiting for the next tick', async t => {
  const h = harness(t);
  h.start();
  await h.read(deployment);
  for (let i = 0; i < 15; i++) await h.tick(2_000);
  await h.tick(6_000);
  const live = await h.read(deployment);
  assert.equal(live.sourceSlot, 127);
  assert.equal(live.observedAt, Date.now());
  await h.tick(2_000);
  assert.equal(h.calls(), 18);
});

test('steady foreground hits keep the two-second cadence without postponing refreshes', async t => {
  const h = harness(t);
  h.start();
  await h.read(deployment);
  for (let i = 0; i < 130; i++) {
    await h.tick(1_000);
    if (i % 2) assert.ok(h.market(deployment, 'A'));
    else await h.read(deployment);
  }
  assert.equal(h.calls(), 66);
});

test('demand during an idle refresh keeps that producer and resumes the active cadence', async t => {
  const h = harness(t);
  h.start();
  await h.read(deployment);
  for (let i = 0; i < 15; i++) await h.tick(2_000);
  const finish = h.hold();
  await h.tick(10_000);
  const waiting = h.read(deployment);
  assert.equal(h.calls(), 17);
  finish();
  assert.equal((await waiting).sourceSlot, 127);
  await flush();
  await h.tick(2_000);
  assert.equal(h.calls(), 18);
  h.stop();
  h.start();
  await h.tick(10_000);
  assert.equal(h.calls(), 18, 'previous process demand cannot restart capture');
});
