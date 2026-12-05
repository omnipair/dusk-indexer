import test from 'node:test';
import assert from 'node:assert/strict';
import { convertIdlToCamelCase } from '@coral-xyz/anchor/dist/cjs/idl';
import { BorshCoder, BN } from '@coral-xyz/anchor';
import { portfolioFixture } from './duskPortfolioFixtures';
import { duskRawIdl } from '../services/duskMarketSimulation';
import { rateInputsKey, resetBorrowRateOutlook, withBorrowRateOutlook } from '../services/duskBorrowRateOutlook';
import type { FrozenRateOutlook } from '../services/duskBorrowRateOutlookEngine';
import type { DuskDeploymentEnvelope } from '../services/duskDeploymentService';

const raw = () => Buffer.from(portfolioFixture().source.groups[0].marketAccount.data, 'base64');
/** The same account as the API's raw coder (snake_case) and the SDK (camelCase) decode it. */
const snake = () => new BorshCoder(duskRawIdl()).accounts.decode('Market', raw()) as Record<string, any>;
const camel = () => new BorshCoder(convertIdlToCamelCase(duskRawIdl())).accounts.decode('market', raw()) as Record<string, any>;

test('reads the same rate inputs from either decoder, and sees any change to them', () => {
  assert.equal(rateInputsKey(snake()), rateInputsKey(camel()));
  const borrowed = camel();
  borrowed.debt.fixedQuoteShares = borrowed.debt.fixedQuoteShares.add(new BN(1));
  assert.notEqual(rateInputsKey(borrowed), rateInputsKey(camel()));
  const deposited = camel();
  deposited.quoteSide.reserves.cashReserve = deposited.quoteSide.reserves.cashReserve.add(new BN(1));
  assert.notEqual(rateInputsKey(deposited), rateInputsKey(camel()));
  // A field the rate never reads (the AMM's last observation) leaves it unchanged.
  const traded = camel();
  traded.amm.lastObservationSlot = traded.amm.lastObservationSlot.add(new BN(1));
  assert.equal(rateInputsKey(traded), rateInputsKey(camel()));
});

const MARKET = 'GWrmPqBcmBgX3fcE3GPA6xgCUP3Cbd4DRvXHyfwu1795';
const payload = (sourceSlot = 200) => ({ marketAddress: MARKET, state: { sourceSlot }, borrowController: { sourceSlot },
  oraclePolicy: null });
const deployment = async () => ({}) as DuskDeploymentEnvelope;
const outlook = (inputsKey: string, slot = 150): FrozenRateOutlook => ({ market: MARKET, slot, inputsKey,
  horizons: [1, 3, 7].map(days => ({ days, slot: slot + days * 432_000, baseBorrowAprNad: String(20_000_000 - days), quoteBorrowAprNad: String(21_000_000 - days) })) });
const settle = () => new Promise(resolve => setImmediate(resolve));

test('publishes the program’s outlook only while the market is the one it ran on', async () => {
  resetBorrowRateOutlook();
  const market = camel(), key = rateInputsKey(market);
  let calls = 0;
  const capture = async (selection: { market: string; oracleAccounts: string[] }, minimumSlot: number) => {
    calls++;
    assert.deepEqual(selection, { market: MARKET, oracleAccounts: [] });
    assert.equal(minimumSlot, 200);
    return outlook(key);
  };
  let clock = 0;
  const now = () => clock;
  // The first read starts the search and publishes nothing yet.
  assert.equal(withBorrowRateOutlook(payload(), market, deployment, capture, now).borrowRateOutlook, null);
  await settle();
  assert.equal(calls, 1);
  assert.deepEqual(withBorrowRateOutlook(payload(), market, deployment, capture, now).borrowRateOutlook, {
    schemaVersion: 'dusk-borrow-rate-outlook.v1',
    basis: 'program-preview-without-activity.v1',
    sourceSlot: 150,
    horizons: [
      { afterSeconds: 86_400, slot: 432_150, baseBorrowAprNad: '19999999', quoteBorrowAprNad: '20999999' },
      { afterSeconds: 259_200, slot: 1_296_150, baseBorrowAprNad: '19999997', quoteBorrowAprNad: '20999997' },
      { afterSeconds: 604_800, slot: 3_024_150, baseBorrowAprNad: '19999993', quoteBorrowAprNad: '20999993' },
    ],
  });
  assert.equal(calls, 1, 'a fresh result is reused for a minute');

  // A borrow since the bank: the outlook describes a market that no longer exists.
  const moved = camel();
  moved.debt.fixedQuoteShares = moved.debt.fixedQuoteShares.add(new BN(1));
  assert.equal(withBorrowRateOutlook(payload(), moved, deployment, capture, now).borrowRateOutlook, null);
  clock = 14_999;
  withBorrowRateOutlook(payload(), moved, deployment, capture, now);
  assert.equal(calls, 1);
  clock = 15_000;
  withBorrowRateOutlook(payload(), moved, deployment, capture, now);
  await settle();
  assert.equal(calls, 2, 'a moved market is searched again after 15 s');

  // A bank newer than the state it would decorate is never attached.
  assert.equal(withBorrowRateOutlook(payload(100), market, deployment, capture, now).borrowRateOutlook, null);
});

test('a market without a borrow controller publishes no outlook, and a failed search publishes nothing', async () => {
  resetBorrowRateOutlook();
  let calls = 0;
  const failing = async () => { calls++; throw new Error('worker unavailable'); };
  assert.equal(withBorrowRateOutlook({ ...payload(), borrowController: null }, camel(), deployment, failing, () => 0).borrowRateOutlook, null);
  assert.equal(calls, 0);
  assert.equal(withBorrowRateOutlook(payload(), camel(), deployment, failing, () => 0).borrowRateOutlook, null);
  await settle();
  assert.equal(calls, 1);
  assert.equal(withBorrowRateOutlook(payload(), camel(), deployment, failing, () => 1).borrowRateOutlook, null);
});
