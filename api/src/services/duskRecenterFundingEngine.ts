/** Runs the recenter search against the exact production SBF on one captured bank. */
import { BN, BorshCoder } from '@coral-xyz/anchor';
import { ComputeBudgetProgram, PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { ACCOUNT_SIZE, AccountLayout, AccountState, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { address, getTransactionDecoder, lamports } from '@solana/kit';
import { Clock, FailedTransactionMetadata } from 'litesvm';
import { createFrozenProgramRuntime } from './duskFrozenProgramRuntime';
import { FrozenLeverageBank, quoteRuntimeBytes } from './duskLeverageMaximumInput';
import { duskRawIdl } from './duskMarketSimulation';
import { futarchyAuthority, programAddress, readCenterPriceE18, recenterFieldOffsets, searchRecenterFunding, RecenterFunding, RecenterFundingSelection, RecenterRun } from './duskRecenterFunding';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';

export interface FrozenRecenterFunding { market: string; slot: number; centerPriceNad: string; centerPriceE18: string; funding: RecenterFunding | null }

type DecodedMarket = Record<'base_side' | 'quote_side', { reserves: { live_reserve: BN } }>
  & Record<'base_hlp_vault' | 'quote_hlp_vault', { hlp_supply: BN; residual_exposure: BN }>;

/** Backs every reserve the search tries: the program refuses a bucket its vault does not hold. */
const VAULT_BALANCE = 1n << 62n;
const TRADER_BALANCE = 1n << 61n;
/** The run's swap, as a share of the quote reserve: enough to fill, too small to move the price. */
const SWAP_DIVISOR = 100_000n;

/**
 * Each run executes a minimal quote-for-base `swap`, whose first step applies
 * one due, funded controller target and saves it with the market. The
 * program's previews cannot stand in: their market account is read-only, so a
 * move they make is never written back.
 */
export function quoteRecenterFunding(bank: FrozenLeverageBank, selection: RecenterFundingSelection,
  deployment: Pick<DuskDeploymentEnvelope, 'programId' | 'programBinarySha256' | 'sourceSlot'>,
  limits = { steps: 64, budgetMs: 20_000 }): FrozenRecenterFunding {
  const idl = duskRawIdl(), binary = quoteRuntimeBytes(deployment.programId, deployment.programBinarySha256);
  if (bank.slot < deployment.sourceSlot || idl.address !== deployment.programId) throw new Error('Frozen recenter deployment differs');
  const captured = (key: string, name: string) => {
    const account = bank.accounts.find(entry => entry.address === key)?.account;
    if (!account || account.executable) throw new Error(`Frozen recenter bank has no ${name}`);
    return account;
  };
  const row = captured(selection.market, 'market');
  if (row.owner !== deployment.programId) throw new Error('Frozen recenter bank has no market');
  const coder = new BorshCoder(idl), market = Buffer.from(row.data, 'base64'), offsets = recenterFieldOffsets(idl);
  const decoded = coder.accounts.decode('Market', market) as DecodedMarket;
  const quoteLive = BigInt(decoded.quote_side.reserves.live_reserve.toString());
  const amountIn = quoteLive / SWAP_DIVISOR || 1n;
  // The program names the hLP accounts only while a vault is active.
  const activeHlp = [decoded.base_hlp_vault, decoded.quote_hlp_vault].some(vault => !vault.hlp_supply.isZero() || !vault.residual_exposure.isZero());

  const svm = createFrozenProgramRuntime(bank, deployment.programId, binary);
  const clock = svm.getClock();
  const put = (key: string, owner: string, balance: number | bigint, data: Uint8Array) => svm.setAccount({ address: address(key),
    programAddress: address(owner), lamports: lamports(BigInt(balance)), data, executable: false, space: BigInt(data.length) });
  // The trader and its two token accounts exist only in this runtime.
  put(selection.payer, SystemProgram.programId.toBase58(), 10_000_000_000n, new Uint8Array());
  const trader = new PublicKey(selection.payer);
  const [traderIn, traderOut] = ([['quote', selection.quoteMint, TRADER_BALANCE], ['base', selection.baseMint, 0n]] as const).map(([seed, mint, amount]) => {
    const data = Buffer.alloc(ACCOUNT_SIZE), key = PublicKey.findProgramAddressSync([Buffer.from(`recenter-${seed}`)], trader)[0].toBase58();
    AccountLayout.encode({ mint: new PublicKey(mint), owner: trader, amount, delegateOption: 0, delegate: PublicKey.default,
      state: AccountState.Initialized, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0,
      closeAuthority: PublicKey.default }, data);
    put(key, captured(mint, 'asset mint').owner, 10_000_000n, data);
    return key;
  });
  for (const key of [selection.baseVault, selection.quoteVault]) {
    const vault = captured(key, 'reserve vault'), data = Buffer.from(vault.data, 'base64');
    data.writeBigUInt64LE(VAULT_BALANCE, AccountLayout.offsetOf('amount')!);
    put(key, vault.owner, vault.lamports, data);
  }
  const meta = (key: string, isWritable = false, isSigner = false) => ({ pubkey: new PublicKey(key), isSigner, isWritable });
  const swap = new TransactionInstruction({
    programId: new PublicKey(deployment.programId),
    keys: [
      meta(selection.market, true), meta(futarchyAuthority(deployment.programId)), meta(selection.payer, true, true),
      meta(selection.quoteMint), meta(selection.baseMint), meta(selection.quoteVault, true), meta(selection.baseVault, true),
      meta(traderIn, true), meta(traderOut, true), meta(SYSVAR_INSTRUCTIONS_PUBKEY.toBase58()),
      meta(TOKEN_PROGRAM_ID.toBase58()), meta(TOKEN_2022_PROGRAM_ID.toBase58()),
      meta(programAddress('__event_authority', deployment.programId)), meta(deployment.programId),
      ...(activeHlp ? [selection.srlpMint, selection.baseHlpSrlpVault, selection.quoteHlpSrlpVault].map(key => meta(key, true)) : []),
    ],
    data: coder.instruction.encode('swap', { args: { exact_asset_in: new BN(amountIn.toString()), min_asset_out: new BN(0) } }),
  });
  const transaction = getTransactionDecoder().decode(new VersionedTransaction(new TransactionMessage({
    payerKey: trader, recentBlockhash: PublicKey.default.toBase58(),
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 }), swap],
  }).compileToV0Message()).serialize());

  const run: RecenterRun = (bytes, slot) => {
    put(selection.market, row.owner, row.lamports, bytes);
    if (BigInt(slot) !== svm.getClock().slot) {
      svm.warpToSlot(BigInt(slot));
      svm.setClock(new Clock(BigInt(slot), clock.epochStartTimestamp, clock.epoch, clock.leaderScheduleEpoch, clock.unixTimestamp));
    }
    const result = svm.simulateTransaction(transaction);
    if (result instanceof FailedTransactionMetadata) return null;
    const post = result.postAccounts().find(entry => entry.address === selection.market);
    return post ? Buffer.from(post.data) : null;
  };
  // The bank's own slot may already have decided its move; the next one has not.
  const first = bank.slot + 1;
  if (!run(market, first)) throw new Error('Frozen recenter swap refused');
  const funding = searchRecenterFunding(market, first, offsets, run, { steps: limits.steps, deadline: Date.now() + limits.budgetMs });
  const center = readCenterPriceE18(market, offsets);
  return { market: selection.market, slot: bank.slot, centerPriceNad: (center / 1_000_000_000n).toString(), centerPriceE18: center.toString(), funding };
}
