import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { loadProtocolAt } from '../config/duskProtocol';
import { sbfSkip, unlessSkipped } from './duskQuoteRuntimeGate';
import type * as LeverageEngine from '../services/duskLeverageMaximumEngine';
import type { FrozenLeverageBank, LeverageMaximumInput } from '../services/duskLeverageMaximumInput';
import { parseLeverageMaximumInput, quoteRuntimeBytes } from '../services/duskLeverageMaximumInput';
import { runLeverageMaximumProcess } from '../services/duskLeverageMaximum';
import { BN, BorshInstructionCoder } from '@coral-xyz/anchor';
import { convertIdlToCamelCase } from '@coral-xyz/anchor/dist/cjs/idl';
import { VersionedTransaction } from '@solana/web3.js';
// These tests execute the active lock's vendored runtime against captured banks.
const skip = sbfSkip(undefined, resolve(__dirname, '../../src/tests/fixtures/leverage-mainnet-layout19-usdv.json.gz'));
const { NativeLeverageBalanceRejection,NativeLeverageRejection,NativeLeverageInputRejection,
  quoteFrozenLeverageEntry,searchFrozenLeverageMaximum,searchFrozenLeverageSize } =
  unlessSkipped(skip, (): typeof LeverageEngine => require('../services/duskLeverageMaximumEngine'));

const root=resolve(__dirname,'../../../protocol');
const pin=loadProtocolAt(root),idl=JSON.parse(readFileSync(resolve(root,'idl/dusk.json'),'utf8'));
const fixture=()=>JSON.parse(gunzipSync(readFileSync(resolve(__dirname,'../../src/tests/fixtures/leverage-mainnet-layout19-usdv.json.gz'))).toString()) as {input:LeverageMaximumInput;bank:FrozenLeverageBank;capture:{protocolRevision:string;transactionsSent:number}};
const binary=()=>quoteRuntimeBytes(pin.dusk.programId,pin.dusk.binarySha256,resolve(root,'quote-runtime'));
test('the actual layout-19 USDv bank reports wallet funding separately from market capacity', { skip }, ()=>{
 const f=fixture();assert.equal(f.capture.protocolRevision,pin.revision);assert.equal(f.capture.transactionsSent,0);
 const original=createHash('sha256').update(JSON.stringify(f.bank)).digest('hex');
 assert.throws(()=>quoteFrozenLeverageEntry(f.input,f.bank,idl,binary(),'35000','4000000'),(e:unknown)=>e instanceof NativeLeverageBalanceRejection&&!(e instanceof NativeLeverageRejection));
 assert.throws(()=>searchFrozenLeverageSize(f.input,f.bank,idl,binary()),NativeLeverageBalanceRejection);
 assert.equal(original,createHash('sha256').update(JSON.stringify(f.bank)).digest('hex'));
});
test('a small requested size still converges when its initial margin estimate exceeds wallet funding', { skip }, ()=>{
 const f=fixture(),input={...f.input,size:{...f.input.size!,amount:'10000000'}};
 const result=searchFrozenLeverageSize(input,f.bank,idl,binary());
 assert.equal(result.multiplierBps,'35000');assert.ok(BigInt(result.marginAmount)<987875n);assert.ok(BigInt(result.sizeAmount)>=10000000n);
 assert.ok(quoteFrozenLeverageEntry(input,f.bank,idl,binary(),'35000',String(BigInt(result.marginAmount)-1n)).collateral<10000000n);
});
test('the isolated evaluator preserves the balance outcome and never returns a feasible quote', { skip }, async()=>{
 const f=fixture();const result=await runLeverageMaximumProcess(f.input,f.bank,idl,pin.dusk.programId,pin.dusk.binarySha256);
 assert.deepEqual(result,{kind:'balance',rejection:'InsufficientBalance'});
});


function withMargin(marginAmount: string, size?: LeverageMaximumInput['size']) {
  const { input, bank } = fixture();
  const { parsed } = parseLeverageMaximumInput(input, idl);
  const tx = VersionedTransaction.deserialize(Buffer.from(input.transaction, 'base64'));
  const coder = new BorshInstructionCoder(convertIdlToCamelCase(idl));
  tx.message.compiledInstructions[parsed.entryIndex].data = coder.encode('openLeverage', { args: {
    ...parsed.args, marginAmount: new BN(marginAmount), multiplierBps: new BN(size?.multiplierBps ?? '10100'),
  } });
  return { bank, input: { ...input, size, marginAmount, transaction: Buffer.from(tx.serialize()).toString('base64') } };
}

test('an empty debt at 1.01x is a lower bound, not an outage or the maximum', { skip }, () => {
  const { input, bank } = withMargin('5');
  const program = binary();
  const read = (bps: string) => quoteFrozenLeverageEntry(input, bank, idl, program, bps, input.marginAmount);
  assert.throws(() => read('10100'), NativeLeverageInputRejection);
  const max = searchFrozenLeverageMaximum(input, bank, idl, program);
  assert.equal(max.multiplierBps, '83900');
  assert.ok(read(max.multiplierBps).collateral > 0n);
  assert.throws(() => read('84000'), NativeLeverageRejection);
});

test('a size search starting below the minimum finds a native receipt at the original multiplier', { skip }, () => {
  const { input, bank } = withMargin('1', { kind: 'notional', amount: '101', multiplierBps: '10100' });
  const program = binary();
  const result = searchFrozenLeverageSize(input, bank, idl, program);
  assert.equal(result.multiplierBps, '10100');
  assert.equal(result.marginAmount, '100');
  assert.equal(quoteFrozenLeverageEntry(input, bank, idl, program, '10100', result.marginAmount).notional, 101n);
  assert.throws(() => quoteFrozenLeverageEntry(input, bank, idl, program, '10100', '99'), NativeLeverageInputRejection);
});

test('each worker job uses a new bank, reports input failures and keeps VM faults unavailable', { skip }, async () => {
  const tiny = withMargin('1'), funded = withMargin('1000');
  const run = (f: typeof tiny) => runLeverageMaximumProcess(f.input, f.bank, idl, pin.dusk.programId, pin.dusk.binarySha256);
  assert.deepEqual(await run(tiny), { kind: 'input', rejection: 'AmountZero' });
  assert.equal((await run(funded)).kind, 'maximum');
  const wallet = funded.bank.accounts.find(row => row.address === funded.input.owner)!;
  const original = wallet.account!;
  for (const lamports of [10, 10000]) {
    wallet.account = { ...original, lamports };
    assert.deepEqual(await run(funded), { kind: 'input', rejection: 'InsufficientSOL' });
  }
  wallet.account = null;
  assert.deepEqual(await run(funded), { kind: 'input', rejection: 'InsufficientSOL' });
  wallet.account = original;
  assert.equal((await run(funded)).kind, 'maximum');
  funded.bank.slot++;
  assert.deepEqual(await run(funded), { kind: 'unavailable', stage: 'evaluation' });
});
