import { marketLayoutVersion } from './duskProtocolSchema';
import {
  createInitializeAccount3Instruction,
  getAccountLenForMint,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  unpackAccount,
  unpackMint,
} from '@solana/spl-token';
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import type { AccountInfo } from '@solana/web3.js';
import {
  type Dusk,
  type LeveragePosition,
  type Market,
} from '@omnipair/dusk-sdk';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';
import { displayPublicKey } from './duskOwnerAccounts';
import { readDuskLeverageCloseReceipt } from './duskLeverageCloseReceipt';
import { boundedDuskRpcRead } from './virtualBook/native';
import { readAtWalletSlot } from './duskWalletRpc';

/** A confirmed program rejection is an explicit unavailable quote, not a
 * transport failure. Wallet batches can publish the other positions together. */
export class DuskLeverageValuationUnavailable extends Error {
  constructor(
    readonly address: string,
    readonly sourceSlot: number,
  ) {
    super('Leverage close valuation cannot execute');
  }
}

export interface LeverageValuationSelection {
  owner: string;
  address: string;
}
export function leverageValuationSelection(
  owner: unknown,
  address: unknown,
): LeverageValuationSelection {
  return { owner: displayPublicKey(owner), address: displayPublicKey(address) };
}

/** Backend-only, unsigned full-close simulation. The fresh recipient measures
 * the owner's exact receipt after accrued debt, curve execution and token fees.
 * No spot-price PnL approximation or transaction submission is used. */
export async function captureLeverageValuation(
  dusk: Dusk,
  selection: LeverageValuationSelection,
  deployment: DuskDeploymentEnvelope,
  signal?: AbortSignal,
) {
  const observedAt = Date.now();
  const rpc = dusk.program.provider.connection;
  const readAccount = <T>(minimumSlot: number, operation: () => Promise<T>) =>
    readAtWalletSlot({ readKind: 'close-account', rpcMethod: 'getAccountInfo', minimumSlot }, operation, signal);
  if (dusk.program.programId.toBase58() !== deployment.programId)
    throw new Error('Valuation SDK deployment mismatch');
  const address = new PublicKey(selection.address);
  const initial = await readAccount(deployment.sourceSlot, () =>
    rpc.getAccountInfoAndContext(address, {
      commitment: 'confirmed',
      minContextSlot: deployment.sourceSlot,
    }),
  );
  const assertProgramAccount = (
    account: AccountInfo<Buffer> | null,
  ): AccountInfo<Buffer> => {
    if (
      !account ||
      account.executable ||
      !account.owner.equals(dusk.program.programId)
    )
      throw new Error('Valuation program account unavailable');
    return account;
  };
  if (
    !Number.isSafeInteger(initial.context.slot) ||
    initial.context.slot < deployment.sourceSlot
  )
    throw new Error('Regressed valuation position slot');
  const positionBytes = assertProgramAccount(initial.value).data;
  const position = dusk.program.coder.accounts.decode<LeveragePosition>(
    'leveragePosition',
    positionBytes,
  );
  if (
    position.owner.toBase58() !== selection.owner ||
    ![0, 1].includes(position.debtAsset) ||
    !address.equals(
      dusk.get.pda.leveragePosition(position.market, position.owner, position.positionId, position.namespaceAuthority)[0],
    ) ||
    position.collateralAmount.isZero() ||
    position.debtShares.isZero()
  )
    throw new Error('Valuation position identity changed or is closed');
  const marketRead = await readAccount(initial.context.slot, () =>
    rpc.getAccountInfoAndContext(position.market, {
      commitment: 'confirmed',
      minContextSlot: initial.context.slot,
    }),
  );
  if (
    !Number.isSafeInteger(marketRead.context.slot) ||
    marketRead.context.slot < initial.context.slot
  )
    throw new Error('Regressed valuation market slot');
  const market = dusk.program.coder.accounts.decode<Market>(
    'market',
    assertProgramAccount(marketRead.value).data,
  );
  if (market.version !== marketLayoutVersion())
    throw new Error('Unsupported valuation market');
  const debtSide = position.debtAsset === 0 ? 'baseSide' : 'quoteSide';
  const collateralSide = position.debtAsset === 0 ? 'quoteSide' : 'baseSide';
  const mintAddress = market[debtSide].assetMint;
  const mintRead = await readAccount(marketRead.context.slot, () =>
    rpc.getAccountInfoAndContext(mintAddress, {
      commitment: 'confirmed',
      minContextSlot: marketRead.context.slot,
    }),
  );
  const mintInfo = mintRead.value;
  if (
    !Number.isSafeInteger(mintRead.context.slot) ||
    mintRead.context.slot < marketRead.context.slot ||
    !mintInfo ||
    mintInfo.executable ||
    (!mintInfo.owner.equals(TOKEN_PROGRAM_ID) &&
      !mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID))
  )
    throw new Error('Valuation debt mint unavailable');
  const mint = unpackMint(mintAddress, mintInfo, mintInfo.owner);
  if (!mint.isInitialized || mint.decimals !== market[debtSide].assetDecimals)
    throw new Error('Valuation token precision changed');
  const payerAddress =
    process.env.DUSK_PREVIEW_PAYER?.trim() ||
    deployment.programUpgradeAuthority;
  if (!payerAddress)
    throw new Error('A read-only preview payer must be configured');
  const payer = new PublicKey(payerAddress),
    recipient = Keypair.generate().publicKey;
  const space = getAccountLenForMint(mint);
  const rent = await boundedDuskRpcRead(
    () => rpc.getMinimumBalanceForRentExemption(space, 'confirmed'),
    signal,
  );
  const close = await boundedDuskRpcRead(
    () => dusk.write.closeLeverageInstruction({
      owner: position.owner,
      positionOwner: position.owner,
      market: position.market,
      positionId: position.positionId,
      leveragePosition: address,
      debtAsset: position.debtAsset === 0 ? 'base' : 'quote',
      debtMint: mintAddress,
      collateralMint: market[collateralSide].assetMint,
      ownerDebtAccount: recipient,
      referralPartner: position.referralPartner.equals(PublicKey.default)
        ? undefined
        : position.referralPartner,
      minAmountOut: 0n,
    }),
    signal,
  );
  const transaction = new VersionedTransaction(
    new TransactionMessage({
      payerKey: payer,
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: [
        ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 }),
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        SystemProgram.createAccount({
          fromPubkey: payer,
          newAccountPubkey: recipient,
          lamports: rent,
          space,
          programId: mintInfo.owner,
        }),
        createInitializeAccount3Instruction(
          recipient,
          mintAddress,
          position.owner,
          mintInfo.owner,
        ),
        close,
      ],
    }).compileToV0Message(),
  );
  const result = await readAtWalletSlot(
    { readKind: 'close-simulation', rpcMethod: 'simulateTransaction', minimumSlot: mintRead.context.slot },
    () => rpc.simulateTransaction(transaction, {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: 'confirmed',
      minContextSlot: mintRead.context.slot,
      innerInstructions: true,
      accounts: {
        encoding: 'base64',
        addresses: [
          selection.address,
          recipient.toBase58(),
          position.market.toBase58(),
        ],
      },
    }),
    signal,
  );
  const slot = result.context.slot;
  if (!Number.isSafeInteger(slot) || slot < mintRead.context.slot)
    throw new Error('Leverage close valuation cannot execute');
  if (result.value.err) {
    const error = result.value.err as { InstructionError?: unknown[] };
    const instruction = error.InstructionError;
    if (
      Array.isArray(instruction) &&
      instruction[0] === 4 &&
      typeof instruction[1] === 'object' &&
      instruction[1] !== null &&
      Number.isSafeInteger((instruction[1] as { Custom?: number }).Custom)
    )
      throw new DuskLeverageValuationUnavailable(selection.address, slot);
    throw new Error('Leverage close valuation cannot execute');
  }
  if (result.value.accounts?.length !== 3)
    throw new Error('Valuation simulation accounts unavailable');
  const accountAt = (index: number): AccountInfo<Buffer> | null => {
    const value = result.value.accounts![index];
    if (!value) return null;
    if (
      value.executable ||
      value.data.length !== 2 ||
      value.data[1] !== 'base64' ||
      Buffer.from(value.data[0], 'base64').toString('base64') !== value.data[0]
    )
      throw new Error('Invalid valuation simulation account');
    return {
      owner: new PublicKey(value.owner),
      data: Buffer.from(value.data[0], 'base64'),
      executable: false,
      lamports: value.lamports,
    };
  };
  // Since layout 25 a full close keeps the account while the outflow breaker
  // parks part of the payout (`parked_payout`), withdrawn later by the owner.
  // It must then hold nothing else: no collateral and no debt.
  const remaining = accountAt(0);
  let parkedPayout = 0n;
  if (remaining && remaining.lamports > 0) {
    const after = dusk.program.coder.accounts.decode<LeveragePosition>('leveragePosition', assertProgramAccount(remaining).data);
    parkedPayout = BigInt((after as unknown as { parkedPayout: { toString(): string } }).parkedPayout.toString());
    if (!after.owner.equals(position.owner) || !after.market.equals(position.market)
      || BigInt(after.collateralAmount.toString()) !== 0n || BigInt(after.debtShares.toString()) !== 0n || parkedPayout <= 0n)
      throw new Error('Valuation simulation did not close the position');
  }
  const received = accountAt(1);
  if (!received || !received.owner.equals(mintInfo.owner))
    throw new Error('Valuation receipt missing');
  const token = unpackAccount(recipient, received, mintInfo.owner);
  if (
    !token.isInitialized ||
    token.isFrozen ||
    !token.owner.equals(position.owner) ||
    !token.mint.equals(mintAddress)
  )
    throw new Error('Valuation receipt token identity changed');
  const afterMarket = dusk.program.coder.accounts.decode<Market>(
    'market',
    assertProgramAccount(accountAt(2)).data,
  );
  if (
    afterMarket.version !== marketLayoutVersion() ||
    !afterMarket.srlpMint.equals(market.srlpMint) ||
    !afterMarket.baseSide.assetMint.equals(market.baseSide.assetMint) ||
    !afterMarket.quoteSide.assetMint.equals(market.quoteSide.assetMint) ||
    afterMarket.baseSide.assetDecimals !== market.baseSide.assetDecimals ||
    afterMarket.quoteSide.assetDecimals !== market.quoteSide.assetDecimals
  )
    throw new Error('Valuation market identity changed');
  const receipt = readDuskLeverageCloseReceipt(
    result.value,
    dusk,
    address,
    position,
    afterMarket,
    slot,
    token.amount,
  );
  // Changes to margin, shares or collateral during capture invalidate the result.
  const unchanged = await readAccount(slot, () =>
    rpc.getAccountInfoAndContext(address, {
      commitment: 'confirmed',
      minContextSlot: slot,
    }),
  );
  if (
    !Number.isSafeInteger(unchanged.context.slot) ||
    unchanged.context.slot < slot ||
    !assertProgramAccount(unchanged.value).data.equals(positionBytes)
  )
    throw new Error('Leverage position changed during valuation');
  signal?.throwIfAborted();
  return {
    schemaVersion: 'dusk-leverage-valuation.v1' as const,
    sourceSlot: slot,
    verificationSlot: unchanged.context.slot,
    observedAt,
    expiresAt: observedAt + 15_000,
    /** Paid to the owner by the close now. */
    netOutputRaw: token.amount.toString(),
    /** Left parked in the position after the close (including any parked
     * earlier), withdrawn with `withdraw_parked_payout`. The owner's close
     * value is `netOutputRaw + parkedPayoutRaw` (before the withdrawal's transfer fee). */
    parkedPayoutRaw: parkedPayout.toString(),
    grossCloseoutRaw: receipt.grossCloseoutRaw.toString(),
    triggerCloseoutPriceNad:
      receipt.triggerCloseoutPriceNad?.toString() ?? null,
    collateralDecimals: receipt.collateralDecimals,
    debtDecimals: mint.decimals,
    debtMint: mintAddress.toBase58(),
    marketAccount: marketRead.value!.data.toString('base64'),
    position: {
      ...selection,
      market: position.market.toBase58(),
      positionId: position.positionId.toBase58(),
      debtAsset: position.debtAsset,
      collateralRaw: position.collateralAmount.toString(),
      marginRaw: position.marginAmount.toString(),
      notionalRaw: position.openNotional.toString(),
      debtShares: position.debtShares.toString(),
      debtPrincipal: position.debtPrincipal.toString(),
    },
  };
}
