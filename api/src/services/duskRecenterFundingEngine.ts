/** Runs the recenter search against the exact production SBF on one captured bank. */
import { BN, BorshCoder } from '@coral-xyz/anchor';
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { address, getTransactionDecoder, lamports } from '@solana/kit';
import { Clock, FailedTransactionMetadata } from 'litesvm';
import { createFrozenProgramRuntime } from './duskFrozenProgramRuntime';
import { FrozenLeverageBank, quoteRuntimeBytes } from './duskLeverageMaximumInput';
import { duskRawIdl } from './duskMarketSimulation';
import { readCenterPriceE18, recenterFieldOffsets, searchRecenterFunding, RecenterFunding, RecenterRun } from './duskRecenterFunding';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';

export interface RecenterFundingSelection { market: string; baseMint: string; quoteMint: string; oracleAccounts: string[]; payer: string }
export interface FrozenRecenterFunding { market: string; slot: number; centerPriceNad: string; centerPriceE18: string; funding: RecenterFunding | null }

const U64_MAX = (1n << 64n) - 1n;

/**
 * Each run executes `preview_add_liquidity`, whose liquidity-change update
 * applies one due, funded controller target to the (writable) market and
 * leaves every hypothetical deposit on its own copy. The deposit is the
 * market's own live reserves, so the projected add always mints.
 */
export function quoteRecenterFunding(bank: FrozenLeverageBank, selection: RecenterFundingSelection,
  deployment: Pick<DuskDeploymentEnvelope, 'programId' | 'programBinarySha256' | 'sourceSlot'>,
  limits = { steps: 64, budgetMs: 20_000 }): FrozenRecenterFunding {
  const idl = duskRawIdl(), binary = quoteRuntimeBytes(deployment.programId, deployment.programBinarySha256);
  if (bank.slot < deployment.sourceSlot || idl.address !== deployment.programId) throw new Error('Frozen recenter deployment differs');
  const row = bank.accounts.find(entry => entry.address === selection.market)?.account;
  if (!row || row.owner !== deployment.programId || row.executable) throw new Error('Frozen recenter bank has no market');
  const coder = new BorshCoder(idl), market = Buffer.from(row.data, 'base64'), offsets = recenterFieldOffsets(idl);
  const decoded = coder.accounts.decode('Market', market) as Record<string, { reserves: { live_reserve: BN } } & Record<string, unknown>>;
  const deposit = (side: 'base' | 'quote') => {
    const live = BigInt(decoded[`${side}_side`].reserves.live_reserve.toString());
    return new BN((live === 0n ? 1n : live > U64_MAX ? U64_MAX : live).toString());
  };
  const instruction = new TransactionInstruction({
    programId: new PublicKey(deployment.programId),
    keys: [
      { pubkey: new PublicKey(selection.market), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(selection.baseMint), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(selection.quoteMint), isSigner: false, isWritable: false },
      ...selection.oracleAccounts.map(key => ({ pubkey: new PublicKey(key), isSigner: false, isWritable: false })),
    ],
    data: coder.instruction.encode('preview_add_liquidity', { args: { base_deposit_amount: deposit('base'), quote_deposit_amount: deposit('quote') } }),
  });
  const transaction = getTransactionDecoder().decode(new VersionedTransaction(new TransactionMessage({
    payerKey: new PublicKey(selection.payer), recentBlockhash: PublicKey.default.toBase58(),
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), instruction],
  }).compileToV0Message()).serialize());

  const svm = createFrozenProgramRuntime(bank, deployment.programId, binary);
  const clock = svm.getClock();
  // The fee payer only pays the simulated fee; it never touches market state.
  svm.setAccount({ address: address(selection.payer), programAddress: address(SystemProgram.programId.toBase58()),
    lamports: lamports(10_000_000_000n), data: new Uint8Array(), executable: false, space: 0n });
  const run: RecenterRun = (bytes, slot) => {
    svm.setAccount({ address: address(selection.market), programAddress: address(row.owner), lamports: lamports(BigInt(row.lamports)),
      data: bytes, executable: false, space: BigInt(bytes.length) });
    if (BigInt(slot) !== svm.getClock().slot) {
      svm.warpToSlot(BigInt(slot));
      svm.setClock(new Clock(BigInt(slot), clock.epochStartTimestamp, clock.epoch, clock.leaderScheduleEpoch, clock.unixTimestamp));
    }
    const result = svm.simulateTransaction(transaction);
    if (result instanceof FailedTransactionMetadata) return null;
    const post = result.postAccounts().find(entry => entry.address === selection.market);
    return post ? Buffer.from(post.data) : null;
  };
  const funding = searchRecenterFunding(market, bank.slot, offsets, run, { steps: limits.steps, deadline: Date.now() + limits.budgetMs });
  const center = readCenterPriceE18(market, offsets);
  return { market: selection.market, slot: bank.slot, centerPriceNad: (center / 1_000_000_000n).toString(), centerPriceE18: center.toString(), funding };
}
