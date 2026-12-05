/** Runs the program's own `preview_market` ahead of time on one captured bank. */
import { BN, BorshCoder } from '@coral-xyz/anchor';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { address, getTransactionDecoder, lamports } from '@solana/kit';
import { Clock, FailedTransactionMetadata } from 'litesvm';
import { createFrozenProgramRuntime } from './duskFrozenProgramRuntime';
import { FrozenLeverageBank, quoteRuntimeBytes } from './duskLeverageMaximumInput';
import { duskRawIdl } from './duskMarketSimulation';
import { RATE_OUTLOOK_DAYS, rateInputsKey } from './duskBorrowRateOutlook';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';

export interface RateOutlookSelection { market: string; oracleAccounts: string[]; payer: string }
export interface RateOutlookHorizon { days: number; slot: number; baseBorrowAprNad: string; quoteBorrowAprNad: string }
export interface FrozenRateOutlook {
  market: string;
  slot: number;
  /** `rateInputsKey` of the market the program ran on. */
  inputsKey: string;
  horizons: RateOutlookHorizon[];
}

/** The program's clock: time is the slot count at its target 200 ms. */
const MS_PER_SLOT = 200;
const SLOTS_PER_DAY = 86_400_000 / MS_PER_SLOT;

type PreviewSide = { borrow_apr_nad: BN };
type Preview = { slot: BN; base: PreviewSide; quote: PreviewSide };

/**
 * Each horizon warps the bank's clock ahead (slot and Unix time together) and
 * simulates `preview_market` on the unchanged market, so the program accrues
 * one interval from the market's own checkpoint, exactly as it would if the
 * next transaction landed then. Any failed horizon fails the whole outlook.
 */
export function quoteBorrowRateOutlook(bank: FrozenLeverageBank, selection: RateOutlookSelection,
  deployment: Pick<DuskDeploymentEnvelope, 'programId' | 'programBinarySha256' | 'sourceSlot'>,
  days: readonly number[] = RATE_OUTLOOK_DAYS): FrozenRateOutlook {
  const idl = duskRawIdl(), binary = quoteRuntimeBytes(deployment.programId, deployment.programBinarySha256);
  if (bank.slot < deployment.sourceSlot || idl.address !== deployment.programId) throw new Error('Frozen rate outlook deployment differs');
  const row = bank.accounts.find(entry => entry.address === selection.market)?.account;
  if (!row || row.owner !== deployment.programId || row.executable) throw new Error('Frozen rate outlook bank has no market');
  const coder = new BorshCoder(idl);
  const inputsKey = rateInputsKey(coder.accounts.decode('Market', Buffer.from(row.data, 'base64')));
  const instruction = new TransactionInstruction({
    programId: new PublicKey(deployment.programId),
    keys: [
      { pubkey: new PublicKey(selection.market), isSigner: false, isWritable: true },
      ...selection.oracleAccounts.map(key => ({ pubkey: new PublicKey(key), isSigner: false, isWritable: false })),
    ],
    data: coder.instruction.encode('preview_market', {}),
  });
  const transaction = getTransactionDecoder().decode(new VersionedTransaction(new TransactionMessage({
    payerKey: new PublicKey(selection.payer), recentBlockhash: PublicKey.default.toBase58(),
    instructions: [ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), instruction],
  }).compileToV0Message()).serialize());

  const svm = createFrozenProgramRuntime(bank, deployment.programId, binary);
  const clock = svm.getClock();
  // The fee payer only pays the simulated fee; it never touches market state.
  svm.setAccount({ address: address(selection.payer), programAddress: address(SystemProgram.programId.toBase58()),
    lamports: lamports(10_000_000_000n), data: new Uint8Array(), executable: false, space: 0n });
  const horizons = days.map(count => {
    if (!Number.isSafeInteger(count) || count <= 0) throw new Error('Invalid rate outlook horizon');
    const slot = bank.slot + count * SLOTS_PER_DAY;
    svm.warpToSlot(BigInt(slot));
    svm.setClock(new Clock(BigInt(slot), clock.epochStartTimestamp, clock.epoch, clock.leaderScheduleEpoch,
      clock.unixTimestamp + BigInt(count * 86_400)));
    const result = svm.simulateTransaction(transaction);
    if (result instanceof FailedTransactionMetadata) throw new Error('Rate outlook preview failed');
    const returned = result.meta().returnData();
    if (new PublicKey(returned.programId()).toBase58() !== deployment.programId) throw new Error('Rate outlook preview returned no program data');
    const preview = coder.types.decode('MarketPreview', Buffer.from(returned.data())) as Preview;
    if (preview.slot.toString() !== String(slot)) throw new Error('Rate outlook preview slot differs');
    return { days: count, slot, baseBorrowAprNad: preview.base.borrow_apr_nad.toString(), quoteBorrowAprNad: preview.quote.borrow_apr_nad.toString() };
  });
  return { market: selection.market, slot: bank.slot, inputsKey, horizons };
}
