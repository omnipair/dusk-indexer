import test from 'node:test';
import assert from 'node:assert/strict';
import { BN } from '@coral-xyz/anchor';
import type { Dusk } from '@omnipair/dusk-sdk';
import { captureHlpPositions } from '../services/duskHlpPositions';
import type { DuskOrderRow } from '../services/duskOrderCapture';
import { displayFixture, displayKey } from './duskDisplayStateFixtures';

import type { Connection, SimulateTransactionConfig, VersionedTransaction } from '@solana/web3.js';
import { createSdkTestRuntime } from './duskSdkTestRuntime';
import { previewDuskHlpOrderTrigger } from '../services/duskOrderTrigger';

const market = displayKey(40),
  baseHlp = displayKey(41),
  quoteHlp = displayKey(42),
  payer = displayKey(80).toBase58();
const order = (target: typeof baseHlp, amount: number, kind: number, status = 0) =>
  ({
    account: { market, targetHlpMint: target, hlpAmount: new BN(amount), kind, status },
    market: { baseSide: { hlpMint: baseHlp }, quoteSide: { hlpMint: quoteHlp } },
  }) as unknown as DuskOrderRow<'hlpOrder'>;

test('the hLP preview retries a lagging replica without changing its floor or transaction', async () => {
  const calls: { tx: VersionedTransaction; config: SimulateTransactionConfig }[] = [];
  const f = await displayFixture();
  const { dusk } = await createSdkTestRuntime({
    getAccountInfoAndContext: f.connection.getAccountInfoAndContext,
    simulateTransaction: async (tx: VersionedTransaction, config: SimulateTransactionConfig) => {
      calls.push({ tx, config });
      if (calls.length === 1) throw Object.assign(new Error('lag'), { code: -32016 });
      return { context: { slot: 701 }, value: { err: { InstructionError: [2, 'InvalidArgument'] } } };
    },
  } as unknown as Connection);
  const result = await previewDuskHlpOrderTrigger(dusk, f.marketAddress, 1, new BN(50), payer, 700);
  assert.deepEqual(result, { slot: 701, value: null });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].tx, calls[1].tx);
  assert.deepEqual(calls[0].config, calls[1].config);
  assert.equal(calls[1].config.minContextSlot, 700);
  assert.equal(calls[1].config.sigVerify, false);
});

test('hLP positions add open stop escrows to wallet shares and quote the total once per vault', async () => {
  const quotes: [number, string, number][] = [];
  const preview = (async (_dusk: Dusk, _market: unknown, target: number, amount: { toString(): string }, _payer: string, floor: number) => {
    quotes.push([target, amount.toString(), floor]);
    return target === 0
      ? { slot: floor + 3, value: null }
      : { slot: floor + 2, value: { principalNavPerTokenNad: new BN(1_020_000_000), fundingAprEmaNad: new BN(0) } };
  }) as unknown as Parameters<typeof captureHlpPositions>[6];
  const positions = await captureHlpPositions(
    {} as Dusk,
    [{ market: market.toBase58(), side: 'quote', hlpMint: quoteHlp.toBase58(), amount: '100' }],
    [
      order(quoteHlp, 40, 1),
      order(quoteHlp, 10, 2),
      // Retained after execution or cancellation: it no longer escrows shares.
      order(quoteHlp, 500, 1, 2),
      order(baseHlp, 5, 2),
    ],
    payer,
    700,
    undefined,
    preview,
  );
  assert.deepEqual(positions, [
    { market: market.toBase58(), side: 'base', hlpMint: baseHlp.toBase58(), walletBalance: '0', protectedBalance: '5',
      hasStopLoss: false, hasStopRate: true, principalNavPerTokenNad: null, sourceSlot: 703 },
    { market: market.toBase58(), side: 'quote', hlpMint: quoteHlp.toBase58(), walletBalance: '100', protectedBalance: '50',
      hasStopLoss: true, hasStopRate: true, principalNavPerTokenNad: '1020000000', sourceSlot: 702 },
  ]);
  assert.deepEqual(quotes, [[0, '5', 700], [1, '150', 700]]);
});

test('without a preview payer the withdrawal price is unknown, and a foreign vault is refused', async () => {
  const [position] = await captureHlpPositions(
    {} as Dusk,
    [{ market: market.toBase58(), side: 'base', hlpMint: baseHlp.toBase58(), amount: '3' }],
    [],
    undefined,
    700,
  );
  assert.equal(position.principalNavPerTokenNad, null);
  assert.equal(position.sourceSlot, 700);
  await assert.rejects(captureHlpPositions({} as Dusk, [], [order(displayKey(43), 1, 1)], payer, 700), /Unknown hLP order vault/);
});

test('active and retired receipts for the same side remain separate and retired principal is zero', async () => {
  let calls = 0;
  const retired = displayKey(43).toBase58();
  const preview = (async () => { calls++; return { slot: 701, value: { principalNavPerTokenNad: new BN(1_000_000_000) } }; }) as unknown as Parameters<typeof captureHlpPositions>[6];
  const positions = await captureHlpPositions({} as Dusk, [
    { market: market.toBase58(), side: 'base', hlpMint: baseHlp.toBase58(), amount: '4' },
    { market: market.toBase58(), side: 'base', hlpMint: retired, amount: '9', retired: true },
  ], [], payer, 700, undefined, preview);
  assert.equal(calls, 1);
  assert.equal(positions.length, 2);
  assert.equal(positions.find((row) => row.hlpMint === retired)?.principalNavPerTokenNad, '0');
  assert.equal(positions.find((row) => row.hlpMint === baseHlp.toBase58())?.principalNavPerTokenNad, '1000000000');
});

test('rotation between discovery and preview cannot value old receipts against a new vault', async () => {
  const preview = (async () => ({ slot: 702, value: null, retired: true })) as Parameters<typeof captureHlpPositions>[6];
  const [position] = await captureHlpPositions({} as Dusk,
    [{ market: market.toBase58(), side: 'base', hlpMint: baseHlp.toBase58(), amount: '4' }], [], payer, 700, undefined, preview);
  assert.equal(position.retired, true);
  assert.equal(position.principalNavPerTokenNad, '0');
});

test('open orders from a retired cohort preserve escrow ownership without quoting new principal', async () => {
  const retiredOrder = order(displayKey(43), 7, 1);
  retiredOrder.retiredHlp = { targetAsset: 0 };
  const [position] = await captureHlpPositions({} as Dusk, [], [retiredOrder], payer, 700, undefined,
    (async () => { throw new Error('retired principal must not preview'); }) as Parameters<typeof captureHlpPositions>[6]);
  assert.equal(position.protectedBalance, '7');
  assert.equal(position.retired, true);
  assert.equal(position.principalNavPerTokenNad, '0');
});
