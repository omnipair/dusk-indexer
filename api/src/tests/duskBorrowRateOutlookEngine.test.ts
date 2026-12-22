import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BorshCoder } from '@coral-xyz/anchor';
import { sbfSkip, unlessSkipped } from './duskQuoteRuntimeGate';
import type * as RateOutlookEngine from '../services/duskBorrowRateOutlookEngine';
import { rateInputsKey } from '../services/duskBorrowRateOutlook';
import { runFrozenRateOutlookProcess } from '../services/duskFrozenVirtualBookWorker';
import { duskRawIdl } from '../services/duskMarketSimulation';
import type { FrozenLeverageBank } from '../services/duskLeverageMaximumInput';
// These tests execute the active lock's vendored runtime against captured banks.
const skip = sbfSkip(undefined, resolve(__dirname, '../../src/tests/fixtures/recenter-mainnet-omfg-bank.json.gz'));
const { quoteBorrowRateOutlook } =
  unlessSkipped(skip, (): typeof RateOutlookEngine => require('../services/duskBorrowRateOutlookEngine'));

const protocol = resolve(__dirname, '../../../protocol');
process.env.DUSK_PROTOCOL_DIR = protocol;
/** One confirmed mainnet bank (slot 477460221): the OMFG/USDV market, both
 * mints, Clock and Rent. The market is native-priced, so it has no oracle. */
const fixture = () => JSON.parse(gunzipSync(readFileSync(resolve(__dirname, '../../src/tests/fixtures/recenter-mainnet-omfg-bank.json.gz'))).toString()) as {
  bank: FrozenLeverageBank; selection: { market: string; oracleAccounts: string[]; payer: string };
  deployment: { programId: string; programBinarySha256: string; sourceSlot: number };
};
const selection = (f: ReturnType<typeof fixture>) => ({ market: f.selection.market, oracleAccounts: f.selection.oracleAccounts, payer: f.selection.payer });

/** The program's own `update_at_slot` on the same market bytes, 1, 3 and 7
 * days (432,000 slots a day) after the bank, run natively from the deployed
 * commit aa196e34. The APR halves every 14 days while coverage and
 * utilization are both comfortable. */
const EXPECTED = [
  { days: 1, slot: 477_892_221, baseBorrowAprNad: '19696333', quoteBorrowAprNad: '19696620' },
  { days: 3, slot: 478_756_221, baseBorrowAprNad: '17839435', quoteBorrowAprNad: '17839694' },
  { days: 7, slot: 480_484_221, baseBorrowAprNad: '14634319', quoteBorrowAprNad: '14634532' },
];

test('the exact production SBF projects the mainnet market’s borrow APR', { skip }, () => {
  const f = fixture(), original = JSON.stringify(f.bank);
  const result = quoteBorrowRateOutlook(f.bank, selection(f), f.deployment);
  assert.equal(result.slot, f.bank.slot);
  assert.equal(result.market, f.selection.market);
  assert.deepEqual(result.horizons, EXPECTED);
  const market = f.bank.accounts.find(row => row.address === f.selection.market)!.account!;
  assert.equal(result.inputsKey, rateInputsKey(new BorshCoder(duskRawIdl()).accounts.decode('Market', Buffer.from(market.data, 'base64'))));
  assert.equal(JSON.stringify(f.bank), original);
});

test('the isolated worker answers the same outlook from the same bank', { skip }, async () => {
  const f = fixture();
  const result = await runFrozenRateOutlookProcess(f.bank, selection(f), f.deployment);
  assert.equal(result.slot, f.bank.slot);
  assert.deepEqual(result.horizons, EXPECTED);
});

test('a bank before the deployment, or without its market, is refused', { skip }, () => {
  const f = fixture();
  assert.throws(() => quoteBorrowRateOutlook(f.bank, selection(f), { ...f.deployment, sourceSlot: f.bank.slot + 1 }), /deployment differs/);
  assert.throws(() => quoteBorrowRateOutlook({ ...f.bank, accounts: f.bank.accounts.filter(row => row.address !== f.selection.market) },
    selection(f), f.deployment), /no market/);
});
