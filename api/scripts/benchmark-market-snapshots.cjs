/**
 * Run from api/ after npm run build. Use the same script on both revisions.
 * The public v2 API supplies one complete projection per actual capture. This
 * measures scheduling, coalescing and response latency on loopback, including
 * the network hop to v2 on misses. It is not a production DB/RPC load test.
 */
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { once } = require('node:events');
const express = require('express');
const { Connection, PublicKey } = require('@solana/web3.js');

if (!process.argv.includes('--live')) throw Error('Pass --live to read the public v2 market API');
process.env.DUSK_RPC_URL = 'http://127.0.0.1:1';
const { loadPinnedProtocol } = require('../dist/config/duskProtocol');
const pin = loadPinnedProtocol();
const market = require('../dist/services/duskMarketService');
const reads = require('../dist/services/duskReadModel');
const surface = require('../dist/services/duskMarketSurface');
const { invalidateDuskReadCaches } = require('../dist/services/duskInvalidationService');
const changes = process.argv.includes('--changes');
const upstream = 'https://api.v2.dusk.omnipair.fi/api/dusk/v1/markets/state';
let slot = pin.historyFirstSlot;
let captures = 0;
const durations = [];
const observations = new Set();

// Keep the actual envelope bracket, market assembly and routes. Substitute
// only the external sources, in this isolated process, on both revisions.
Connection.prototype.getGenesisHash = async () => pin.genesisHash;
require('../dist/services/duskHistoryCoverage').readStreamedDeployment = async () =>
  ({ slot, updatedAt: new Date() });
reads.marketCreations = async () => new Map();
reads.ingestionHealth = async () => ({
  latestSlot: String(slot), cursor: { updatedAt: new Date().toISOString() },
});
require('../dist/services/duskFutarchyAuthority').futarchyAuthorityStatus = async () => ({ initialized: true });
market.discoverMarkets = async () => {
  captures++;
  const start = performance.now();
  const response = await fetch(upstream, { signal: AbortSignal.timeout(10_000), cache: 'no-store' });
  assert.equal(response.status, 200);
  const { data, deployment, success } = await response.json();
  assert.equal(success, true);
  assert.equal(deployment.network, pin.cluster);
  assert.equal(deployment.programId, pin.dusk.programId);
  assert.equal(deployment.idlSha256, pin.dusk.idlCanonicalSha256);
  assert.equal(data.configuration.protocolRevision, pin.revision);
  assert.ok(data.markets.length);
  slot = deployment.sourceSlot;
  durations.push(performance.now() - start);
  return {
    sourceSlot: Math.min(...data.markets.map(m => m.state.sourceSlot)),
    markets: data.markets.map(account => ({ address: new PublicKey(account.marketAddress), account })),
  };
};
market.marketPayload = async (_address, account) => account;

function summary(ms) {
  const sorted = [...ms].sort((a, b) => a - b);
  const percentile = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(1);
  return { n: ms.length, p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
}

async function main() {
  const app = express();
  app.use('/api/dusk/v1', require('../dist/routes/v1/duskRoutes').default);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/api/dusk/v1/';
  const timings = { 'markets/state': [], status: [] };
  async function read(path) {
    const start = performance.now();
    const response = await fetch(url + path, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw Error(`${path}: HTTP ${response.status}`);
    const { data, deployment, success } = await response.json();
    assert.equal(success, true);
    if (path === 'status') {
      assert.deepEqual(data.degraded, []);
      assert.ok(data.marketPreviews.total > 0);
    } else {
      assert.ok(data.markets.length > 0);
      for (const row of data.markets) {
        assert.ok(row.state.sourceSlot <= deployment.sourceSlot);
        observations.add(row.state.sourceSlot);
      }
    }
    return performance.now() - start;
  }
  try {
    // Prime a connection, then measure a combined four reads/s for 20 s.
    // The baseline has no background scheduler.
    surface.startMarketSnapshots?.();
    const coldMs = await read('markets/state');
    observations.clear();
    const baseline = captures;
    const start = performance.now();
    await Promise.all(Array.from({ length: 80 }, async (_, i) => {
      await sleep(Math.max(0, start + i * 250 - performance.now()));
      // Optional burst of invalidations, one every five seconds.
      if (changes && i % 20 === 10) {
        invalidateDuskReadCaches(JSON.stringify({
          cluster: pin.cluster, programId: pin.dusk.programId, idlHash: pin.dusk.idlCanonicalSha256,
          protocolRevision: pin.revision, slot,
        }));
      }
      const path = i % 2 ? 'status' : 'markets/state';
      timings[path].push(await read(path));
    }));
    assert.ok(observations.size > 1, 'Market slot never advanced');
    console.log(JSON.stringify({
      changes, coldMs: +coldMs.toFixed(1), warmCaptureStarts: captures - baseline,
      distinctMarketSlots: observations.size, completedCapturesMs: summary(durations),
      marketsMs: summary(timings['markets/state']), statusMs: summary(timings.status),
    }, null, 2));
  } finally {
    surface.stopMarketSnapshots?.();
    server.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
