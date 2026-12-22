import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { sbfSkip, unlessSkipped } from './duskQuoteRuntimeGate';
import type * as RecenterFundingEngine from '../services/duskRecenterFundingEngine';
import { runFrozenRecenterProcess } from '../services/duskFrozenVirtualBookWorker';
import type { FrozenLeverageBank } from '../services/duskLeverageMaximumInput';
import type { RecenterFundingSelection } from '../services/duskRecenterFundingEngine';
// These tests execute the active lock's vendored runtime against captured banks.
const skip = sbfSkip(undefined, resolve(__dirname, '../../src/tests/fixtures/recenter-mainnet-omfg-bank.json.gz'));
const { quoteRecenterFunding } =
  unlessSkipped(skip, (): typeof RecenterFundingEngine => require('../services/duskRecenterFundingEngine'));

const protocol = resolve(__dirname, '../../../protocol');
process.env.DUSK_PROTOCOL_DIR = protocol;
/** One confirmed mainnet bank (slot 477460221): the OMFG/USDV market stranded
 * at its launch center, both mints, Clock and Rent. */
const fixture = () => JSON.parse(gunzipSync(readFileSync(resolve(__dirname, '../../src/tests/fixtures/recenter-mainnet-omfg-bank.json.gz'))).toString()) as {
  bank: FrozenLeverageBank; selection: RecenterFundingSelection;
  deployment: { programId: string; programBinarySha256: string; sourceSlot: number };
};

/** The program's own controller sequence (`update_for_liquidity_change`) on the
 * same market bytes and slot, run natively from the deployed commit aa196e34. */
const EXPECTED = { asset: 'quote', nextStepRaw: '3973504', walkSteps: 26, walkRaw: '35283030',
  walkEndCenterPriceNad: '91015941', complete: true };

test('the exact production SBF measures the stranded mainnet market\'s recenter funding', { skip }, () => {
  const f = fixture(), original = JSON.stringify(f.bank);
  const result = quoteRecenterFunding(f.bank, f.selection, f.deployment, { steps: 64, budgetMs: 120_000 });
  assert.equal(result.slot, f.bank.slot);
  assert.equal(result.market, f.selection.market);
  assert.equal(result.centerPriceNad, '136654049');
  assert.deepEqual(result.funding, EXPECTED);
  assert.equal(JSON.stringify(f.bank), original);
});

test('the isolated worker answers the same next step from the same bank', { skip }, async () => {
  const f = fixture();
  const result = await runFrozenRecenterProcess(f.bank, f.selection, f.deployment);
  assert.equal(result.slot, f.bank.slot);
  assert.equal(result.funding?.nextStepRaw, EXPECTED.nextStepRaw);
  if (result.funding?.complete) assert.deepEqual(result.funding, EXPECTED);
});

test('a bank before the deployment, or without its market, is refused', { skip }, () => {
  const f = fixture();
  assert.throws(() => quoteRecenterFunding(f.bank, f.selection, { ...f.deployment, sourceSlot: f.bank.slot + 1 }), /deployment differs/);
  assert.throws(() => quoteRecenterFunding({ ...f.bank, accounts: f.bank.accounts.filter(row => row.address !== f.selection.market) },
    f.selection, f.deployment), /no market/);
});
