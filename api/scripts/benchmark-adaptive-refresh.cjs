/**
 * Local-only comparison. Run after npm run build on both revisions.
 * The real scheduler, HTTP handlers and Solana client talk to a one-market
 * JSON-RPC fixture. Count incoming RPC requests, including parallel previews.
 */
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const express = require('express');
const { BN, BorshCoder } = require('@coral-xyz/anchor');
const { AccountLayout, MintLayout, TOKEN_2022_PROGRAM_ID } = require('@solana/spl-token');
const { PublicKey } = require('@solana/web3.js');
const { encodeFixtureAccount, encodeFixtureType } = require('../dist/tests/duskYieldCheckpointFixtures');
const fixture = require('../src/tests/fixtures/virtual-book-layout25.json');
const { loadPinnedProtocol } = require('../dist/config/duskProtocol');
const { pinnedDuskIdl } = require('../dist/services/duskProtocolSchema');
const pin = loadPinnedProtocol();
assert.equal(fixture.programId, pin.dusk.programId);
assert.equal(fixture.protocolRevision, pin.revision);

const owner = new PublicKey(fixture.market);
const [market, baseMint, quoteMint] = fixture.result.value.accounts;
const decoded = new BorshCoder(pinnedDuskIdl()).accounts.decode('Market', Buffer.from(market.data[0], 'base64'));
const accounts = new Map([[fixture.market, market]]);
for (const [side, mint] of [[decoded.base_side, baseMint], [decoded.quote_side, quoteMint]]) {
  accounts.set(side.asset_mint.toBase58(), mint);
  const hlp = Buffer.alloc(MintLayout.span);
  MintLayout.encode({ mintAuthorityOption: 1, mintAuthority: owner, supply: 100n, decimals: side.asset_decimals,
    isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, hlp);
  accounts.set(side.hlp_mint.toBase58(), { ...mint, owner: TOKEN_2022_PROGRAM_ID.toBase58(), data: [hlp.toString('base64'), 'base64'] });
  for (const vault of [side.reserve_vault, side.collateral_vault]) {
    const data = Buffer.alloc(AccountLayout.span);
    AccountLayout.encode({ mint: side.asset_mint, owner, amount: 100n, state: 1, delegateOption: 0,
      delegate: PublicKey.default, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n,
      closeAuthorityOption: 0, closeAuthority: PublicKey.default }, data);
    accounts.set(vault.toBase58(), { ...mint, data: [data.toString('base64'), 'base64'] });
  }
}
const authority = { ...market, data: [encodeFixtureAccount('FutarchyAuthority', {}).toString('base64'), 'base64'] };
let slot = fixture.result.context.slot;
const requests = [];
const rpc = express();
rpc.use(express.json());
rpc.post('/', async (req, res) => {
  const { id, method, params } = req.body;
  requests.push({ method, at: performance.now() });
  await sleep(100);
  const reply = result => res.json({ jsonrpc: '2.0', id, result });
  const bank = value => reply({ context: { slot }, value });
  switch (method) {
    case 'getGenesisHash': return reply(pin.genesisHash);
    case 'getProgramAccounts':
      slot++;
      return bank([{ pubkey: fixture.market, account: market }]);
    case 'getAccountInfo': return bank(params[0] === fixture.market ? market : authority);
    case 'getBlock': return reply({ blockhash: fixture.market, previousBlockhash: fixture.market, parentSlot: slot - 1,
      blockTime: Math.floor(Date.now() / 1000), blockHeight: slot });
    case 'simulateTransaction': {
      const addresses = params[1].accounts?.addresses;
      // Capacity rejections complete all four simulations and carry no capacity.
      if (!addresses) return bank({ err: { InstructionError: [2, { Custom: 6000 }] }, logs: [] });
      const preview = encodeFixtureType('MarketPreview', { slot: new BN(slot) });
      return bank({ err: null, logs: [], accounts: addresses.map(key => accounts.get(key) ?? null),
        returnData: { programId: fixture.programId, data: [preview.toString('base64'), 'base64'] } });
    }
    default: throw Error('Unexpected RPC ' + method);
  }
});

// Isolate the snapshot workload from database, price and auxiliary worker jobs.
const reads = require('../dist/services/duskReadModel');
reads.marketCreations = async () => new Map();
reads.ingestionHealth = async () => ({ latestSlot: String(slot), cursor: { updatedAt: new Date().toISOString() } });
require('../dist/services/duskHistoryCoverage').readStreamedDeployment = async () => ({ slot, updatedAt: new Date() });
require('../dist/services/duskDisplayPrices').withProviderDisplayPrices = data => data;
require('../dist/services/duskHlpRates').withHlpRates = data => data;
require('../dist/services/duskTrancheRates').withTrancheRates = data => data;
require('../dist/services/duskBorrowRateOutlook').withBorrowRateOutlook = data => data;
require('../dist/services/duskConcentratedCurve').withRecenterMove = data => data;
require('../dist/services/duskConcentratedCurve').withRecenterFunding = data => data;
const surface = require('../dist/services/duskMarketSurface');
const { invalidateDuskReadCaches } = require('../dist/services/duskInvalidationService');

const until = at => sleep(Math.max(0, at - performance.now()));
const rounded = n => +n.toFixed(1);
function stats(start, end = performance.now()) {
  const calls = requests.filter(r => r.at >= start && r.at < end);
  const methods = {};
  for (const { method } of calls) methods[method] = (methods[method] ?? 0) + 1;
  return { total: calls.length, methods };
}
function timings(samples) {
  samples.sort((a, b) => a - b);
  const percentile = p => rounded(samples[Math.ceil(samples.length * p) - 1]);
  return { n: samples.length, p50: percentile(0.5), p95: percentile(0.95) };
}

async function run() {
  const api = express();
  api.use('/api/dusk/v1', require('../dist/routes/v1/duskRoutes').default);
  const servers = [rpc, api].map(app => app.listen(0, '127.0.0.1'));
  try {
    await Promise.all(servers.map(server => once(server, 'listening')));
    const [endpoint, url] = servers.map(server => 'http://127.0.0.1:' + server.address().port);
    process.env.DUSK_RPC_URL = endpoint;
    async function read(path) {
      const start = performance.now();
      const response = await fetch(url + '/api/dusk/v1/' + path, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw Error(await response.text());
      const { success, data } = await response.json();
      assert.equal(success, true);
      if (path === 'status') assert.equal(data.marketPreviews.total, 1);
      else assert.equal(data.markets[0].state.previewStatus, 'available');
      return performance.now() - start;
    }

    const start = performance.now();
    surface.startMarketSnapshots();
    const coldMs = rounded(await read('markets/state'));
    const idle = performance.now();
    console.log({ coldMs, coldRpc: stats(start, idle) });
    if (process.argv.includes('--smoke')) return;
    await until(idle + 180_000);
    const wake = performance.now();
    const idleRpc = [stats(idle, idle + 30_000), stats(idle + 30_000, idle + 120_000), stats(idle + 120_000, wake)];
    const returnMs = rounded(await read('markets/state'));
    console.log(JSON.stringify({ idleRpc, returnMs, returnRpc: stats(wake) }));
    for (const changes of [false, true]) {
      const marketMs = [], statusMs = [];
      const begin = performance.now();
      await Promise.all(Array.from({ length: 80 }, async (_, i) => {
        await until(begin + i * 250);
        if (changes && i % 20 === 10) invalidateDuskReadCaches(JSON.stringify({
          cluster: pin.cluster, programId: pin.dusk.programId, protocolRevision: pin.revision,
          idlHash: pin.dusk.idlCanonicalSha256, slot,
        }));
        if (i % 2) statusMs.push(await read('status'));
        else marketMs.push(await read('markets/state'));
      }));
      await until(begin + 20_000);
      console.log(JSON.stringify({ changes, rpc: stats(begin, begin + 20_000),
        marketsMs: timings(marketMs), statusMs: timings(statusMs) }));
    }
  } finally {
    surface.stopMarketSnapshots();
    servers.forEach(server => server.close());
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
