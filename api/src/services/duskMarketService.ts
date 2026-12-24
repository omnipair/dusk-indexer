import { projectBorrowController } from './duskBorrowController';
import { projectConcentratedCurve, withRecenterFunding, withRecenterTime } from './duskConcentratedCurve';
import { withBorrowRateOutlook } from './duskBorrowRateOutlook';
import { marketAccountLayout, marketLayoutVersion } from './duskProtocolSchema';
import { projectOraclePolicy, oracleReportAccounts } from './duskOraclePolicy';
/**
 * Market state, read from chain through the pinned IDL.
 *
 * Markets are discovered from the configured devnet program. Each market
 * carries its own mints, decimals and associated account addresses.
 *
 * Health values (effective debt, debt health) are not stored on the account —
 * they come from simulating the program's `preview_market` instruction, which
 * needs no signature and no funded payer beyond an account that exists.
 */

import * as anchor from '@coral-xyz/anchor';
import {
  Connection,
  PublicKey,
} from '@solana/web3.js';
import { readFileSync } from 'fs';
import { resolve } from 'path';

import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, unpackMint } from '@solana/spl-token';
import {
  DUSK_DEPLOYMENT_COMMITMENT,
  duskApiConfig, loadPinnedProtocol,
} from '../config/duskProtocol';
import { deploymentEnvelope } from './duskDeploymentService';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';
import { cache } from '../utils/cache';
import { captureLiveMarketSimulation, duskRawIdl, LiveMarketSimulationSnapshot } from './duskMarketSimulation';
import { CapacityDependencies, captureMarketCapacities, MarketCapacities } from './duskMarketCapacity';
import { withHlpRates } from './duskHlpRates';
import { indexedPortfolioDebt } from './duskPortfolioMath';
import { parsePriceReferences, projectMarketPrices } from './duskPriceMath';
import { priceE18String, priceNadField } from './duskPriceScale';
import { withProviderDisplayPrices } from './duskDisplayPrices';
import { leverageCollateralAddress, snapshotCollateralAmount, snapshotTokenMetadata, tokenMetadataAddress } from './duskMarketExtras';

const NAD = 1_000_000_000n;

/** Unit amplification is the constant-product curve; above it concentrates. */
function marketKindFromConfig(config: Record<string, unknown>): string {
  const amm = config.amm as Record<string, unknown> | undefined;
  const raw = amm?.peakAmplificationNad;
  try {
    return BigInt(String(raw ?? '0')) > NAD ? 'concentrated' : 'cpmm';
  } catch {
    return 'cpmm';
  }
}

/** Anchor decodes to camelCase; snake_case is accepted for hand-built data. */
function field<T = unknown>(
  source: unknown,
  camel: string,
  snake?: string,
): T {
  const record = (source ?? {}) as Record<string, unknown>;
  const legacy = (name: string) => name.replace(/srlp/g, 'ylp').replace(/Srlp/g, 'Ylp');
  const value = record[camel] ?? (snake ? record[snake] : undefined)
    ?? record[legacy(camel)] ?? (snake ? record[legacy(snake)] : undefined);
  return value as T;
}

/** Interest credited to LP holders and not yet claimed: the asset ledger's
 * `credited` less the current operator recipient's share. Interest is
 * credited at accrual, so this includes interest borrowers have not repaid. */
function creditedLpInterest(fees: unknown): string {
  const ledger = field(fees, 'ledger');
  const credited = BigInt(stringValue(field(ledger, 'credited')));
  const operator = BigInt(stringValue(field(ledger, 'operatorClaimable', 'operator_claimable')));
  if (operator > credited) throw new Error('Operator interest exceeds credited interest');
  return (credited - operator).toString();
}

/**
 * The market's outflow circuit breaker (layout 25), as stored. Null for an
 * account without one. Each side has two meters, [cash, custody]: `levelNad`
 * is today's metered outflow and `floorNad` the slow-moving balance floor the
 * daily cap (`capBps` of it) applies to. Borrows, claims and leverage payouts
 * share the payout lane, half the cap. Exact room needs the program's own
 * `preview_outflow`; these are the stored inputs, not that answer.
 */
function outflowBreakerProjection(marketAccount: unknown) {
  const outflow = field<Record<string, unknown> | undefined>(marketAccount, 'outflow');
  if (!outflow || typeof outflow !== 'object') return null;
  const sides = field<unknown[]>(outflow, 'sides') ?? [];
  const side = (index: number) => {
    const value = sides[index];
    const meters = (field<unknown[]>(value, 'meters') ?? []).map((meter) => ({
      levelNad: stringValue(field(meter, 'levelNad', 'level_nad')),
      floorNad: stringValue(field(meter, 'floorNad', 'floor_nad')),
      floorInitSlot: stringValue(field(meter, 'floorInitSlot', 'floor_init_slot')),
    }));
    return {
      cash: meters[0] ?? null,
      custody: meters[1] ?? null,
      observed: (field<unknown[]>(value, 'observed') ?? []).map(stringValue),
      leverageVault: stringValue(field(value, 'leverageVault', 'leverage_vault')),
      operatorCap: stringValue(field(value, 'operatorCap', 'operator_cap')),
    };
  };
  return {
    schemaVersion: 'dusk-outflow-breaker.v1',
    withdrawalsPaused: field(outflow, 'withdrawalsPaused', 'withdrawals_paused') === true,
    capBps: numberValue(field(outflow, 'capBps', 'cap_bps')),
    lastSlot: stringValue(field(outflow, 'lastSlot', 'last_slot')),
    base: side(0),
    quote: side(1),
  };
}

/** Curve-depth inputs the risk engine and depth refill use (NAD-scaled depth). */
function depthProjection(marketAccount: unknown) {
  const risk = field(marketAccount, 'risk'), amm = field(marketAccount, 'amm');
  const optional = (source: unknown, camel: string, snake: string) => {
    const value = field(source, camel, snake);
    return value === undefined || value === null ? null : stringValue(value);
  };
  return {
    observedCurveDepthNad: optional(risk, 'observedCurveDepthNad', 'observed_curve_depth_nad'),
    curveDepthEmaNad: optional(risk, 'curveDepthEmaNad', 'curve_depth_ema_nad'),
    admissionCurveDepthNad: optional(risk, 'admissionCurveDepthNad', 'admission_curve_depth_nad'),
    curveDepthPerShareNad: optional(amm, 'curveDepthPerShareNad', 'curve_depth_per_share_nad'),
    bucketPriceAnchor: field(amm, 'bucketPriceAnchor', 'bucket_price_anchor') === undefined
      ? null : field(amm, 'bucketPriceAnchor', 'bucket_price_anchor') === true,
  };
}

/** Anchor hands back BN, bigint, number or string depending on the width. */
function stringValue(value: unknown): string {
  if (value === null || value === undefined) return '0';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof (value as { toString?: unknown }).toString === 'function') {
    return (value as { toString(): string }).toString();
  }
  return '0';
}

function toBigInt(value: unknown): bigint {
  try {
    return BigInt(stringValue(value));
  } catch {
    return 0n;
  }
}

function numberValue(value: unknown, fallback = 0): number {
  const parsed = Number(stringValue(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

interface Runtime {
  connection: Connection;
  program: anchor.Program;
}

let runtime: Runtime | undefined;

function initializeRuntime(): Runtime {
  if (runtime) return runtime;
  const config = duskApiConfig();

  const connection = new Connection(config.rpcUrl, DUSK_DEPLOYMENT_COMMITMENT);
  const idlPath = resolve(
    process.env.DUSK_PROTOCOL_DIR?.trim() ||
      resolve(__dirname, '../../../protocol'),
    'idl/dusk.json',
  );
  const idl = JSON.parse(readFileSync(idlPath, 'utf8')) as anchor.Idl;

  // Reads and simulations only; no wallet is ever asked to sign.
  const provider = new anchor.AnchorProvider(
    connection,
    {} as anchor.Wallet,
    { commitment: DUSK_DEPLOYMENT_COMMITMENT },
  );
  const program = new anchor.Program(idl, provider);

  runtime = { connection, program };
  return runtime;
}

/** Cached complete snapshots may only satisfy reads at or after their floor. */
export async function currentMarketSnapshot(market: PublicKey, discovery: unknown, minSlot: number, identity: string,
  capture: typeof captureLiveMarketSimulation = captureLiveMarketSimulation): Promise<LiveMarketSimulationSnapshot> {
  const key = `dusk:market_snapshot:${identity}:${market.toBase58()}`;
  const previous = cache.get(key) as LiveMarketSimulationSnapshot | null;
  if (previous && previous.slot>=minSlot) return previous;
  const mints = ['base','quote'].map((side) => stringValue(field(field(discovery,`${side}Side`,`${side}_side`),'assetMint','asset_mint')));
  const collateral = ['base','quote'].map((side) => stringValue(field(field(discovery,`${side}Side`,`${side}_side`),'collateralVault','collateral_vault')));
  const reserves = ['base','quote'].map((side) => stringValue(field(field(discovery,`${side}Side`,`${side}_side`),'reserveVault','reserve_vault')));
  const hlpMints = ['base','quote'].map((side) => stringValue(field(field(discovery,`${side}Side`,`${side}_side`),'hlpMint','hlp_mint')));
  const srlpMint = stringValue(field(discovery,'srlpMint','srlp_mint'));
  const juniorMint = stringValue(field(discovery,'juniorMint','junior_mint'));
  const juniorExtras = (() => {
    try {
      const key = new PublicKey(juniorMint);
      return key.equals(PublicKey.default) ? [] : [key.toBase58()];
    } catch {
      return [];
    }
  })();
  const lpMints = [srlpMint,...hlpMints,...juniorExtras];
  const extras = [...new Set([...mints,...collateral,...reserves,
    ...mints.map((mint) => leverageCollateralAddress(market.toBase58(),mint)),
    ...mints.map(tokenMetadataAddress),...lpMints,...lpMints.map(tokenMetadataAddress)])];
  const snapshot = await cache.getOrSet(`${key}:floor:${minSlot}`,0,() => capture(market.toBase58(),minSlot,extras));
  if (snapshot.commitment !== 'confirmed' || snapshot.slot<minSlot || snapshot.market !== market.toBase58()
    || snapshot.deploymentIdentitySha256 !== identity) throw new Error('Live market snapshot identity or slot mismatch');
  const current = cache.get(key) as LiveMarketSimulationSnapshot | null;
  if (!current || current.slot<snapshot.slot) cache.set(key,snapshot,5000);
  return snapshot;
}

export function marketConfigPayload(marketAccount: unknown): Record<string, unknown> {
  const config = field<Record<string, unknown>>(marketAccount, 'config');
  const amm = field<Record<string, unknown>>(config, 'amm');
  const irm = field<Record<string, unknown>>(config, 'irm');
  const lowerUtilization = field(irm, 'lowerUtilizationBps', 'lower_utilization_bps');
  const upperUtilization = field(irm, 'upperUtilizationBps', 'upper_utilization_bps');
  const hasUtilizationBand = lowerUtilization !== undefined || upperUtilization !== undefined;
  if (hasUtilizationBand && (lowerUtilization === undefined || upperUtilization === undefined))
    throw new Error('Incomplete Dusk utilization target band');

  return {
    swapFeeBps: numberValue(field(config, 'swapFeeBps', 'swap_fee_bps')),
    divergenceFeeShareCapBps: numberValue(
      field(config, 'divergenceFeeShareCapBps', 'divergence_fee_share_cap_bps'),
    ),
    volatilityFeeShareCapBps: numberValue(
      field(config, 'volatilityFeeShareCapBps', 'volatility_fee_share_cap_bps'),
    ),
    targetHlpLeverageBps: numberValue(
      field(config, 'targetHlpLeverageBps', 'target_hlp_leverage_bps'),
    ),
    settlementDivergenceBps: numberValue(
      field(config, 'settlementDivergenceBps', 'settlement_divergence_bps'),
    ),
    emaHalfLifeMs: stringValue(field(config, 'emaHalfLifeMs', 'ema_half_life_ms')),
    directionalEmaHalfLifeMs: stringValue(
      field(config, 'directionalEmaHalfLifeMs', 'directional_ema_half_life_ms'),
    ),
    // The read model still calls this the q-EMA; on chain it is the curve
    // depth EMA. Same value, older name on the client.
    qEmaHalfLifeMs: stringValue(
      field(config, 'curveDepthEmaHalfLifeMs', 'curve_depth_ema_half_life_ms'),
    ),
    maxDailyBorrowBps: numberValue(
      field(config, 'maxDailyBorrowBps', 'max_daily_borrow_bps'),
    ),
    globalHealthContributionCapBps: numberValue(
      field(
        config,
        'globalHealthContributionCapBps',
        'global_health_contribution_cap_bps',
      ),
    ),
    // Removed in layout 25 (borrows have no market-health floor any more).
    // Kept for the response shape: null on current markets.
    borrowMarketHealthFloorBps: field(config, 'borrowMarketHealthFloorBps', 'borrow_market_health_floor_bps') === undefined
      ? null : numberValue(field(config, 'borrowMarketHealthFloorBps', 'borrow_market_health_floor_bps')),
    startTime: stringValue(field(config, 'startTime', 'start_time')),
    amm: {
      peakAmplificationNad: stringValue(
        field(amm, 'peakAmplificationNad', 'peak_amplification_nad'),
      ),
      coreHalfWidthBps: numberValue(
        field(amm, 'coreHalfWidthBps', 'core_half_width_bps'),
      ),
      fadeWidthBps: numberValue(field(amm, 'fadeWidthBps', 'fade_width_bps')),
      centerEmaHalfLifeMs: stringValue(
        field(amm, 'centerEmaHalfLifeMs', 'center_ema_half_life_ms'),
      ),
      volatilityHalfLifeMs: stringValue(
        field(amm, 'volatilityHalfLifeMs', 'volatility_half_life_ms'),
      ),
      adjustmentStepNad: stringValue(
        field(amm, 'adjustmentStepNad', 'adjustment_step_nad'),
      ),
      volatilityShockCapNad: stringValue(
        field(amm, 'volatilityShockCapNad', 'volatility_shock_cap_nad'),
      ),
      volatilityCapNad: stringValue(
        field(amm, 'volatilityCapNad', 'volatility_cap_nad'),
      ),
      divergenceFeeCoefficientNad: stringValue(
        field(amm, 'divergenceFeeCoefficientNad', 'divergence_fee_coefficient_nad'),
      ),
      volatilityFeeCoefficientNad: stringValue(
        field(amm, 'volatilityFeeCoefficientNad', 'volatility_fee_coefficient_nad'),
      ),
      // The fee family's governed values beyond the base fee: a proposal
      // drafted without them would reset the collection mode, compounding
      // share and launch schedule.
      swapFeeCollectMode: numberValue(field(amm, 'swapFeeCollectMode', 'swap_fee_collect_mode')),
      compoundingFeeBps: numberValue(field(amm, 'compoundingFeeBps', 'compounding_fee_bps')),
      launchFeeStartBps: numberValue(field(amm, 'launchFeeStartBps', 'launch_fee_start_bps')),
      launchFeeDurationSeconds: stringValue(field(amm, 'launchFeeDurationSeconds', 'launch_fee_duration_seconds')),
      launchFeeDecayMode: numberValue(field(amm, 'launchFeeDecayMode', 'launch_fee_decay_mode')),
      launchMarketPriceStepBps: numberValue(field(amm, 'launchMarketPriceStepBps', 'launch_market_price_step_bps')),
      launchMarketNumberOfPeriods: numberValue(field(amm, 'launchMarketNumberOfPeriods', 'launch_market_number_of_periods')),
      launchMarketReductionFactorBps: numberValue(field(amm, 'launchMarketReductionFactorBps', 'launch_market_reduction_factor_bps')),
      launchRateLimitAsset: numberValue(field(amm, 'launchRateLimitAsset', 'launch_rate_limit_asset')),
      launchRateLimitReferenceNad: stringValue(field(amm, 'launchRateLimitReferenceNad', 'launch_rate_limit_reference_nad')),
      launchRateLimitIncrementBps: numberValue(field(amm, 'launchRateLimitIncrementBps', 'launch_rate_limit_increment_bps')),
      launchRateLimitMaxFeeBps: numberValue(field(amm, 'launchRateLimitMaxFeeBps', 'launch_rate_limit_max_fee_bps')),
      launchRateLimitDurationSeconds: stringValue(field(amm, 'launchRateLimitDurationSeconds', 'launch_rate_limit_duration_seconds')),
      reserved: Array.from(
        (field<number[]>(amm, 'reserved') ?? []) as number[],
      ).map((byte) => Number(byte)),
    },
    irm: hasUtilizationBand ? {
      model: 'dual-target-bands.v1',
      lowerSignalNad: stringValue(field(irm, 'lowerSignalNad', 'lower_signal_nad')),
      upperSignalNad: stringValue(field(irm, 'upperSignalNad', 'upper_signal_nad')),
      lowerUtilizationBps: numberValue(lowerUtilization),
      upperUtilizationBps: numberValue(upperUtilization),
      halfLifeMs: stringValue(field(irm, 'halfLifeMs', 'half_life_ms')),
      initialAprNad: stringValue(field(irm, 'initialAprNad', 'initial_apr_nad')),
    } : field(irm, 'lowerSignalNad', 'lower_signal_nad') !== undefined ? {
      model: 'junior-coverage.v1',
      lowerSignalNad: stringValue(field(irm, 'lowerSignalNad', 'lower_signal_nad')),
      upperSignalNad: stringValue(field(irm, 'upperSignalNad', 'upper_signal_nad')),
      halfLifeMs: stringValue(field(irm, 'halfLifeMs', 'half_life_ms')),
      initialAprNad: stringValue(field(irm, 'initialAprNad', 'initial_apr_nad')),
      borrowUtilizationLimitBps: numberValue(
        field(irm, 'borrowUtilizationLimitBps', 'borrow_utilization_limit_bps'),
      ),
    } : {
      model: 'utilization.v1',
      targetUtilizationBps: numberValue(
        field(irm, 'targetUtilizationBps', 'target_utilization_bps'),
      ),
      curveSteepnessNad: stringValue(
        field(irm, 'curveSteepnessNad', 'curve_steepness_nad'),
      ),
      adjustmentSpeedPerYear: stringValue(
        field(irm, 'adjustmentSpeedPerYear', 'adjustment_speed_per_year'),
      ),
    },
  };
}

export interface DuskMarketAssociatedAddresses {
  baseMint: string;
  quoteMint: string;
  baseDecimals: number;
  quoteDecimals: number;
  baseTokenProgram: string;
  quoteTokenProgram: string;
  srlpMint: string;
  juniorMint: string | null;
  baseHlpMint: string;
  quoteHlpMint: string;
  baseReserveVault: string;
  quoteReserveVault: string;
  baseCollateralVault: string;
  quoteCollateralVault: string;
  baseHlpSrlpVault: string;
  quoteHlpSrlpVault: string;
}

function pda(seeds: (Buffer | Uint8Array)[], programId: PublicKey): string {
  return PublicKey.findProgramAddressSync(seeds, programId)[0].toBase58();
}

/**
 * Every address a market implies.
 *
 * The account already stores its mints, decimals, HLP mints and the reserve,
 * collateral and interest vaults, so almost nothing needs deriving — only the
 * HLP/SRLP vaults, whose seeds come from the IDL. The token
 * programs are the mints' owners, which is the one thing that has to be read.
 */
function associatedAddresses(
  market: PublicKey,
  marketAccount: unknown,
  snapshot: LiveMarketSimulationSnapshot,
): DuskMarketAssociatedAddresses {
  const programId = new PublicKey(loadPinnedProtocol().dusk.programId);
  const baseSide = field<Record<string, unknown>>(marketAccount, 'baseSide', 'base_side');
  const quoteSide = field<Record<string, unknown>>(marketAccount, 'quoteSide', 'quote_side');

  const baseMint = new PublicKey(stringValue(field(baseSide, 'assetMint', 'asset_mint')));
  const quoteMint = new PublicKey(stringValue(field(quoteSide, 'assetMint', 'asset_mint')));
  const baseHlpMint = stringValue(field(baseSide, 'hlpMint', 'hlp_mint'));
  const quoteHlpMint = stringValue(field(quoteSide, 'hlpMint', 'hlp_mint'));
  const srlpMint = stringValue(field(marketAccount, 'srlpMint', 'srlp_mint'));
  const juniorMintRaw = field(marketAccount, 'juniorMint', 'junior_mint');
  let juniorMint: string | null = null;
  try {
    const candidate = new PublicKey(stringValue(juniorMintRaw));
    if (!candidate.equals(PublicKey.default)) juniorMint = candidate.toBase58();
  } catch {
    // Pre-tranche revisions have no junior mint.
  }

  const readMint = (mint: PublicKey,decimals: number) => {
    const account = snapshot.accounts.find((entry) => entry.address === mint.toBase58())?.account;
    if (!account || account.executable) throw new Error('Market snapshot omits a mint');
    const owner = new PublicKey(account.owner);
    if (!owner.equals(TOKEN_PROGRAM_ID) && !owner.equals(TOKEN_2022_PROGRAM_ID)) throw new Error('Market mint has an invalid token program');
    const decoded = unpackMint(mint,{ owner,executable: false,data: Buffer.from(account.data,'base64'),lamports: 0 },owner);
    if (!decoded.isInitialized || decoded.decimals !== decimals) throw new Error('Market mint decimals or initialization mismatch');
    return { owner };
  };
  const baseDecimals = numberValue(field(baseSide,'assetDecimals','asset_decimals'));
  const quoteDecimals = numberValue(field(quoteSide,'assetDecimals','asset_decimals'));
  const baseMintInfo = readMint(baseMint,baseDecimals),quoteMintInfo = readMint(quoteMint,quoteDecimals);

  const marketBytes = market.toBuffer();
  const seed = (text: string) => Buffer.from(text, 'utf8');
  const hlpSrlpVault = (hlpMint: string) =>
    pda(
      [
        seed('hlp_ylp_vault'),
        marketBytes,
        new PublicKey(hlpMint).toBuffer(),
        new PublicKey(srlpMint).toBuffer(),
      ],
      programId,
    );

  return {
    baseMint: baseMint.toBase58(),
    quoteMint: quoteMint.toBase58(),
    baseDecimals,
    quoteDecimals,
    baseTokenProgram: baseMintInfo.owner.toBase58(),
    quoteTokenProgram: quoteMintInfo.owner.toBase58(),
    srlpMint,
    juniorMint,
    baseHlpMint,
    quoteHlpMint,
    baseReserveVault: stringValue(field(baseSide, 'reserveVault', 'reserve_vault')),
    quoteReserveVault: stringValue(field(quoteSide, 'reserveVault', 'reserve_vault')),
    baseCollateralVault: stringValue(field(baseSide, 'collateralVault', 'collateral_vault')),
    quoteCollateralVault: stringValue(field(quoteSide, 'collateralVault', 'collateral_vault')),
    baseHlpSrlpVault: hlpSrlpVault(baseHlpMint),
    quoteHlpSrlpVault: hlpSrlpVault(quoteHlpMint),
  };
}

/** Tranche state is absent on pre-tranche revisions. Keep the active devnet
 * readable while exposing the complete candidate state after promotion. */
function trancheProjection(marketAccount: unknown, sourceSlot: number) {
  const juniorMintRaw = field(marketAccount, 'juniorMint', 'junior_mint');
  let juniorMint: string;
  try {
    const key = new PublicKey(stringValue(juniorMintRaw));
    if (key.equals(PublicKey.default)) return null;
    juniorMint = key.toBase58();
  } catch {
    return null;
  }
  const capital = field<Record<string, unknown>>(marketAccount, 'tranches');
  const exit = field<Record<string, unknown>>(marketAccount, 'juniorExitConfig', 'junior_exit_config');
  const policy = field<Record<string, unknown> | undefined>(marketAccount, 'tranchePolicy', 'tranche_policy');
  const totalReserveShares = toBigInt(field(field(field(marketAccount, 'baseSide', 'base_side'), 'shares'), 'srlpSupply', 'srlp_supply'));
  const juniorReserveShares = toBigInt(field(capital, 'juniorReserveShares', 'junior_reserve_shares'));
  const juniorReceiptSupply = toBigInt(field(capital, 'juniorReceiptSupply', 'junior_receipt_supply'));
  if (juniorReserveShares > totalReserveShares) throw new Error('Junior reserve shares exceed market supply');
  return {
    schemaVersion: 'dusk-market-tranches.v1',
    sourceSlot,
    juniorMint,
    generation: stringValue(field(capital, 'generation')),
    totalReserveShares: totalReserveShares.toString(),
    seniorReserveShares: (totalReserveShares - juniorReserveShares).toString(),
    juniorReserveShares: juniorReserveShares.toString(),
    juniorReceiptSupply: juniorReceiptSupply.toString(),
    permanentReceipts: stringValue(field(capital, 'permanentReceipts', 'permanent_receipts')),
    queuedReceipts: stringValue(field(capital, 'queuedReceipts', 'queued_receipts')),
    juniorReserveSharesPerReceiptNad: juniorReceiptSupply === 0n
      ? null
      : (juniorReserveShares * NAD / juniorReceiptSupply).toString(),
    exit: {
      minimumNoticeSlots: stringValue(field(exit, 'minimumNoticeSlots', 'minimum_notice_slots')),
      maximumNoticeSlots: stringValue(field(exit, 'maximumNoticeSlots', 'maximum_notice_slots')),
      exerciseWindowSlots: stringValue(field(exit, 'exerciseWindowSlots', 'exercise_window_slots')),
      requestFeeBps: 50,
    },
    policy: policy && typeof policy === 'object' ? {
      juniorIncomeShareBps: numberValue(field(policy, 'juniorIncomeShareBps', 'junior_income_share_bps')),
      liquidationFeeBps: 300,
    } : null,
    rates: null,
  };
}

/** The market's ramp record, from the same bank as the rest of the payload.
 * `start` and `startSlot` are the shape applied so far and its
 * schedule position, not the shape the ramp started from; the concentration
 * ramp history keeps that. A ramp held back by a guard stays active after
 * `endSlot`, so completion is `active`, not the clock. */
function concentrationRampProjection(marketAccount: unknown, sourceSlot: number) {
  const ramp = field(field(marketAccount, 'amm'), 'concentrationRamp', 'concentration_ramp');
  if (!ramp || typeof ramp !== 'object') return null;
  const active = field(ramp, 'active');
  if (typeof active !== 'boolean') throw new Error('Invalid concentration ramp state');
  const shape = (value: unknown) => ({
    peakAmplificationNad: stringValue(field(value, 'peakAmplificationNad', 'peak_amplification_nad')),
    coreHalfWidthBps: numberValue(field(value, 'coreHalfWidthBps', 'core_half_width_bps')),
    fadeWidthBps: numberValue(field(value, 'fadeWidthBps', 'fade_width_bps')),
  });
  return {
    schemaVersion: 'dusk-concentration-ramp.v1',
    sourceSlot,
    active,
    start: shape(field(ramp, 'start')),
    target: shape(field(ramp, 'target')),
    startSlot: stringValue(field(ramp, 'startSlot', 'start_slot')),
    endSlot: stringValue(field(ramp, 'endSlot', 'end_slot')),
    lastAttemptSlot: stringValue(field(ramp, 'lastAttemptSlot', 'last_attempt_slot')),
  };
}

/** Capacity previews belong to one captured market bank and share its cache
 * lifetime; a later snapshot quotes them again. */
export async function currentMarketCapacities(snapshot: LiveMarketSimulationSnapshot, payer: string | null,
  capture: typeof captureMarketCapacities = captureMarketCapacities,
  rpc: () => CapacityDependencies['rpc'] = () => initializeRuntime().connection): Promise<MarketCapacities | null> {
  if (!payer) return null;
  const decoded = new anchor.BorshCoder(duskRawIdl()).accounts.decode('Market',Buffer.from(snapshot.marketAccount.data,'base64'));
  const side = (name: 'base' | 'quote') => field<Record<string, unknown>>(decoded,`${name}Side`,`${name}_side`);
  const input = { market: snapshot.market,oracleAccounts: oracleReportAccounts(projectOraclePolicy(decoded)),
    baseMint: stringValue(field(side('base'),'assetMint','asset_mint')),quoteMint: stringValue(field(side('quote'),'assetMint','asset_mint')),
    baseDecimals: numberValue(field(side('base'),'assetDecimals','asset_decimals')),quoteDecimals: numberValue(field(side('quote'),'assetDecimals','asset_decimals')),
    baseHlpMint: stringValue(field(side('base'),'hlpMint','hlp_mint')),quoteHlpMint: stringValue(field(side('quote'),'hlpMint','hlp_mint')) };
  return cache.getOrSet(`dusk:market_capacity:${snapshot.deploymentIdentitySha256}:${snapshot.market}:${snapshot.slot}`,5000,
    () => capture(input,snapshot.slot,{ rpc: rpc(),payer }));
}

export async function marketPayload(
  market: PublicKey,
  marketAccount: unknown,
  sourceSlot: number,
  deployment?: Pick<DuskDeploymentEnvelope, 'deploymentIdentitySha256' | 'programUpgradeAuthority'>,
): Promise<Record<string, unknown>> {
  const envelope = deployment ?? (await deploymentEnvelope());
  const snapshot = await currentMarketSnapshot(market,marketAccount,sourceSlot,envelope.deploymentIdentitySha256);
  const capacities = await currentMarketCapacities(snapshot,
    process.env.DUSK_PREVIEW_PAYER?.trim() || envelope.programUpgradeAuthority);
  const projected = await withProviderDisplayPrices(projectMarketSnapshot(snapshot,undefined,capacities),envelope.deploymentIdentitySha256);
  const fullEnvelope = async () => ('programBinarySha256' in envelope ? envelope as DuskDeploymentEnvelope : deploymentEnvelope());
  const placed = withRecenterFunding(await withRecenterTime(projected,() => initializeRuntime().connection),fullEnvelope);
  const outlooked = withBorrowRateOutlook(placed,marketAccount,fullEnvelope);
  const withHlp = await withHlpRates(outlooked,envelope.deploymentIdentitySha256);
  const { withTrancheRates } = await import('./duskTrancheRates');
  return withTrancheRates(withHlp,envelope.deploymentIdentitySha256);
}

/** The highest bank one market payload read, including its capacity previews. */
export function marketPayloadSourceSlot(payload: Record<string, unknown>): number {
  type Slot = { sourceSlot: number } | null;
  const state = payload.state as Record<string, unknown>;
  const hlp = payload.hlp as Record<'base' | 'quote', { capacity: Slot }> | null | undefined;
  const borrow = payload.borrow as Record<'base' | 'quote', Slot> | null | undefined;
  return Math.max(Number(state.sourceSlot ?? 0),Number(state.healthSourceSlot ?? 0),
    ...[hlp?.base.capacity,hlp?.quote.capacity,borrow?.base,borrow?.quote].map((value) => value?.sourceSlot ?? 0));
}

/** Each vault's supply, NAV and funding EMA after the preview's lazy update,
 * with its hLP mint read in the same bank. */
function hlpProjection(market: PublicKey,marketAccount: unknown,addresses: DuskMarketAssociatedAddresses,
  snapshot: LiveMarketSimulationSnapshot,capacities: MarketCapacities | null | undefined) {
  const side = (name: 'base' | 'quote') => {
    const mint = addresses[`${name}HlpMint`],decimals = addresses[`${name}Decimals`];
    const account = snapshot.accounts.find((entry) => entry.address === mint)?.account;
    if (!account || account.executable || account.owner !== TOKEN_2022_PROGRAM_ID.toBase58()) throw new Error('Market snapshot omits a valid hLP mint');
    const decoded = unpackMint(new PublicKey(mint),{ owner: TOKEN_2022_PROGRAM_ID,executable: false,data: Buffer.from(account.data,'base64'),lamports: 0 },TOKEN_2022_PROGRAM_ID);
    if (!decoded.isInitialized || !decoded.mintAuthority?.equals(market) || decoded.decimals !== decimals)
      throw new Error('hLP mint authority or decimals mismatch');
    const vault = field(marketAccount,`${name}HlpVault`,`${name}_hlp_vault`);
    return {
      mint,
      decimals,
      mintSupply: decoded.supply.toString(),
      hlpSupply: stringValue(field(vault,'hlpSupply','hlp_supply')),
      lastNavNad: stringValue(field(vault,'lastNavNad','last_nav_nad')),
      fundingAprEmaNad: stringValue(field(vault,'fundingAprEmaNad','funding_apr_ema_nad')),
      fundingAprEmaLastSlot: stringValue(field(vault,'fundingAprEmaLastSlot','funding_apr_ema_last_slot')),
      capacity: capacities?.hlp[name] ?? null,
    };
  };
  return { schemaVersion: 'dusk-market-hlp.v1',sourceSlot: snapshot.slot,base: side('base'),quote: side('quote') };
}

/** One bank supplies the updated market, its preview, and both mint accounts. */
export function projectMarketSnapshot(snapshot: LiveMarketSimulationSnapshot, referencesInput?: unknown,
  capacities?: MarketCapacities | null): Record<string, unknown> {
  const market = new PublicKey(snapshot.market),sourceSlot = snapshot.slot,decoder = new anchor.BorshCoder(duskRawIdl());
  const marketAccount = decoder.accounts.decode('Market',Buffer.from(snapshot.marketAccount.data,'base64'));
  const preview = snapshot.preview === null ? null : decoder.types.decode('MarketPreview',Buffer.from(snapshot.preview,'base64'));
  const health = field(preview,'health');
  const healthValue = (camel: string,snake: string) => preview === null ? null : stringValue(field(health,camel,snake));
  const previewValue = (side: 'base' | 'quote',camel: string,snake: string) => preview === null ? null : stringValue(field(field(preview,side),camel,snake));
  // Previews carry prices at 1e18 since layout 25 (`*_e18`); `*Nad` keeps its meaning, floored.
  const previewPriceNad = (side: 'base' | 'quote',camel: string,snake: string) => preview === null ? null : priceNadField(field(preview,side),camel,snake);
  const previewPriceE18 = (side: 'base' | 'quote',camel: string,snake: string) => preview === null ? null : priceE18String(field(preview,side),camel,snake);
  const config = marketConfigPayload(marketAccount);
  const addresses = associatedAddresses(market,marketAccount,snapshot);
  const pin = loadPinnedProtocol();
  const references = parsePriceReferences(referencesInput ?? JSON.parse(readFileSync(process.env.DUSK_PRICE_REFERENCES_FILE?.trim()
    || resolve(process.env.DUSK_PROTOCOL_DIR?.trim() || resolve(__dirname,'../../../protocol'),'mainnet-price-references.json'),'utf8')),pin);
  const priceProjection = preview === null ? null : projectMarketPrices({ pin,marketAddress: snapshot.market,market: marketAccount,
    preview,slot: sourceSlot,blockTime: snapshot.blockTime,references });

  const baseSide = field<Record<string, unknown>>(marketAccount, 'baseSide', 'base_side');
  const quoteSide = field<Record<string, unknown>>(marketAccount, 'quoteSide', 'quote_side');
  const baseReserves = field(baseSide, 'reserves');
  const quoteReserves = field(quoteSide, 'reserves');
  const baseFees = field(baseSide, 'fees');
  const quoteFees = field(quoteSide, 'fees');
  const baseBucket = field(baseSide, 'dailyBorrowBucket', 'daily_borrow_bucket');
  const quoteBucket = field(quoteSide, 'dailyBorrowBucket', 'daily_borrow_bucket');
  const debt = field(marketAccount, 'debt');

  const fixedBaseShares = toBigInt(field(debt, 'fixedBaseShares', 'fixed_base_shares'));
  const fixedQuoteShares = toBigInt(field(debt, 'fixedQuoteShares', 'fixed_quote_shares'));
  const baseBorrowIndexNad = toBigInt(
    field(debt, 'baseBorrowIndexNad', 'base_borrow_index_nad'),
  );
  const quoteBorrowIndexNad = toBigInt(
    field(debt, 'quoteBorrowIndexNad', 'quote_borrow_index_nad'),
  );

  return {
    label: `${addresses.baseMint.slice(0, 4)}/${addresses.quoteMint.slice(0, 4)}`,
    marketKind: marketKindFromConfig(config),
    marketAddress: market.toBase58(),
    liquidityStatus: field(field(marketAccount, 'amm'), 'initialized') === true ? 'active' : 'empty',
    ...addresses,
    tokenMetadata: { schemaVersion: 'dusk-token-labels.v2',sourceSlot,
      base: snapshotTokenMetadata(snapshot,addresses.baseMint),quote: snapshotTokenMetadata(snapshot,addresses.quoteMint),
      srlp: snapshotTokenMetadata(snapshot,addresses.srlpMint),
      junior: addresses.juniorMint ? snapshotTokenMetadata(snapshot,addresses.juniorMint) : null,
      baseHlp: snapshotTokenMetadata(snapshot,addresses.baseHlpMint),
      quoteHlp: snapshotTokenMetadata(snapshot,addresses.quoteHlpMint) },
    deposits: { schemaVersion: 'dusk-market-deposits.v1',sourceSlot,basis: 'reserve-and-collateral-custody.v1',
      baseReserveAmount: snapshotCollateralAmount(snapshot,addresses.baseReserveVault,addresses.baseMint,addresses.baseTokenProgram),
      quoteReserveAmount: snapshotCollateralAmount(snapshot,addresses.quoteReserveVault,addresses.quoteMint,addresses.quoteTokenProgram),
      baseCollateralAmount: snapshotCollateralAmount(snapshot,addresses.baseCollateralVault,addresses.baseMint,addresses.baseTokenProgram),
      quoteCollateralAmount: snapshotCollateralAmount(snapshot,addresses.quoteCollateralVault,addresses.quoteMint,addresses.quoteTokenProgram),
      baseLeverageAmount: snapshotCollateralAmount(snapshot,leverageCollateralAddress(snapshot.market,addresses.baseMint),addresses.baseMint,addresses.baseTokenProgram,true),
      quoteLeverageAmount: snapshotCollateralAmount(snapshot,leverageCollateralAddress(snapshot.market,addresses.quoteMint),addresses.quoteMint,addresses.quoteTokenProgram,true) },
    // Vault state is only current after the preview's lazy update, so a
    // market whose preview is rejected publishes no hLP vault values.
    hlp: preview === null ? null : hlpProjection(market,marketAccount,addresses,snapshot,capacities),
    borrow: capacities ? { schemaVersion: 'dusk-market-borrow.v1',base: capacities.borrow.base,quote: capacities.borrow.quote } : null,
    targetHlpLeverageBps: config.targetHlpLeverageBps,
    swapFeeBps: config.swapFeeBps,
    config,
    concentrationRamp: concentrationRampProjection(marketAccount, sourceSlot),
    tranches: trancheProjection(marketAccount, sourceSlot),
    concentratedCurve: marketKindFromConfig(config) === 'concentrated' ? projectConcentratedCurve(marketAccount, sourceSlot) : null,
    borrowController: preview === null ? null : projectBorrowController(marketAccount,sourceSlot),
    tranchePolicy: (() => {
      const policy = field<Record<string, unknown> | undefined>(marketAccount, 'tranchePolicy', 'tranche_policy');
      if (!policy || typeof policy !== 'object') return null;
      return {
        juniorIncomeShareBps: numberValue(field(policy, 'juniorIncomeShareBps', 'junior_income_share_bps')),
        requestFeeBps: 50,
        liquidationFeeBps: 300,
      };
    })(),
    oraclePolicy: projectOraclePolicy(marketAccount),
    operator: (() => {
      const operator = field(marketAccount, 'operator');
      const optionalKey = (name: string, snake: string) => {
        const value = stringValue(field(operator, name, snake));
        return value === PublicKey.default.toBase58() ? null : value;
      };
      return {
        authority: optionalKey('authority', 'authority'),
        manager: optionalKey('manager', 'manager'),
        epoch: stringValue(field(operator, 'epoch')),
        nextNonce: stringValue(field(operator, 'nextNonce', 'next_nonce')),
        pending: optionalKey('pending', 'pending'),
        pendingAuthor: optionalKey('pendingAuthor', 'pending_author'),
        revenueEpoch: stringValue(field(operator, 'revenueEpoch', 'revenue_epoch')),
        revenueRecipient: stringValue(field(operator, 'revenueRecipient', 'revenue_recipient')),
        interestShareBps: numberValue(field(operator, 'interestShareBps', 'interest_share_bps')),
      };
    })(),
    parameterRevisions: Array.from(
      (field<unknown[]>(marketAccount, 'parameterRevisions', 'parameter_revisions') ??
        []) as unknown[],
    ).map(stringValue),
    paramsHash: Buffer.from(
      (field<number[]>(marketAccount, 'paramsHash', 'params_hash') ?? []) as number[],
    ).toString('hex'),
    version: numberValue(field(marketAccount, 'version'), 1),
    reduceOnly: Boolean(field(marketAccount, 'reduceOnly', 'reduce_only') ?? false),
    outflowBreaker: outflowBreakerProjection(marketAccount),
    depth: depthProjection(marketAccount),
    createdTxSig: null,
    createdSlot: null,
    createdAt: null,
    updatedAt: null,
    observedAt: snapshot.blockTime,
    swapCount: 0,
    lastSwapAt: null,
    displayPrices: { schemaVersion: 'dusk-market-prices.v1',protocolRevision: pin.revision,sourceSlot,
      observedAt: snapshot.blockTime,referenceEffectiveFrom: references.effectiveFrom,
      referenceHash: priceProjection?.referenceHash ?? null,prices: priceProjection?.prices ?? [] },
    state: {
      baseLiveReserve: stringValue(field(baseReserves, 'liveReserve', 'live_reserve')),
      quoteLiveReserve: stringValue(field(quoteReserves, 'liveReserve', 'live_reserve')),
      baseCashReserve: stringValue(field(baseReserves, 'cashReserve', 'cash_reserve')),
      quoteCashReserve: stringValue(field(quoteReserves, 'cashReserve', 'cash_reserve')),
      // Payouts the outflow breaker parked in positions, owed from this side (raw atoms).
      baseParkedPayoutLiability: stringValue(field(baseReserves, 'parkedPayoutLiability', 'parked_payout_liability')),
      quoteParkedPayoutLiability: stringValue(field(quoteReserves, 'parkedPayoutLiability', 'parked_payout_liability')),
      baseSideSrlpSupply: stringValue(
        field(field(baseSide, 'shares'), 'srlpSupply', 'srlp_supply'),
      ),
      quoteSideSrlpSupply: stringValue(
        field(field(quoteSide, 'shares'), 'srlpSupply', 'srlp_supply'),
      ),
      fixedBaseShares: fixedBaseShares.toString(),
      fixedQuoteShares: fixedQuoteShares.toString(),
      fixedBaseDebt: indexedPortfolioDebt(fixedBaseShares,baseBorrowIndexNad).toString(),
      fixedQuoteDebt: indexedPortfolioDebt(fixedQuoteShares,quoteBorrowIndexNad).toString(),
      fixedBasePrincipal: stringValue(field(debt, 'fixedBasePrincipal', 'fixed_base_principal')),
      fixedQuotePrincipal: stringValue(field(debt, 'fixedQuotePrincipal', 'fixed_quote_principal')),
      baseBorrowIndexNad: baseBorrowIndexNad.toString(),
      quoteBorrowIndexNad: quoteBorrowIndexNad.toString(),
      isolatedBaseShares: stringValue(field(debt, 'isolatedBaseShares', 'isolated_base_shares')),
      isolatedQuoteShares: stringValue(field(debt, 'isolatedQuoteShares', 'isolated_quote_shares')),
      isolatedBasePrincipal: stringValue(
        field(debt, 'isolatedBasePrincipal', 'isolated_base_principal'),
      ),
      isolatedQuotePrincipal: stringValue(
        field(debt, 'isolatedQuotePrincipal', 'isolated_quote_principal'),
      ),
      // Gross collateral atoms held by debt-bearing leverage positions, per
      // collateral mint. The program prices new leverage margin from this
      // exposure against its reference depth.
      leverageBaseCollateral: stringValue(
        field(debt, 'leverageBaseCollateral', 'leverage_base_collateral'),
      ),
      leverageQuoteCollateral: stringValue(
        field(debt, 'leverageQuoteCollateral', 'leverage_quote_collateral'),
      ),
      baseSwapFeeCustodyBalance: stringValue(
        field(baseFees, 'swapFeeCustodyBalance', 'swap_fee_custody_balance'),
      ),
      quoteSwapFeeCustodyBalance: stringValue(
        field(quoteFees, 'swapFeeCustodyBalance', 'swap_fee_custody_balance'),
      ),
      baseSwapProtocolFeeLiability: stringValue(
        field(baseFees, 'swapProtocolFeeLiability', 'swap_protocol_fee_liability'),
      ),
      quoteSwapProtocolFeeLiability: stringValue(
        field(quoteFees, 'swapProtocolFeeLiability', 'swap_protocol_fee_liability'),
      ),
      baseInterestProtocolFeeLiability: stringValue(
        field(baseFees, 'interestProtocolFeeLiability', 'interest_protocol_fee_liability'),
      ),
      quoteInterestProtocolFeeLiability: stringValue(
        field(quoteFees, 'interestProtocolFeeLiability', 'interest_protocol_fee_liability'),
      ),
      baseSwapBuybackFeeLiability: stringValue(
        field(baseFees, 'swapBuybackFeeLiability', 'swap_buyback_fee_liability'),
      ),
      quoteSwapBuybackFeeLiability: stringValue(
        field(quoteFees, 'swapBuybackFeeLiability', 'swap_buyback_fee_liability'),
      ),
      baseInterestBuybackFeeLiability: stringValue(
        field(baseFees, 'interestBuybackFeeLiability', 'interest_buyback_fee_liability'),
      ),
      quoteInterestBuybackFeeLiability: stringValue(
        field(quoteFees, 'interestBuybackFeeLiability', 'interest_buyback_fee_liability'),
      ),
      baseLpSwapFeeLiability: stringValue(field(baseFees, 'swapFeeLiability', 'swap_fee_liability')),
      quoteLpSwapFeeLiability: stringValue(
        field(quoteFees, 'swapFeeLiability', 'swap_fee_liability'),
      ),
      baseLpInterestFeeLiability: creditedLpInterest(baseFees),
      quoteLpInterestFeeLiability: creditedLpInterest(quoteFees),
      baseUnallocatedSwapFeeLiability: stringValue(
        field(baseFees, 'unallocatedSwapFeeLiability', 'unallocated_swap_fee_liability'),
      ),
      quoteUnallocatedSwapFeeLiability: stringValue(
        field(quoteFees, 'unallocatedSwapFeeLiability', 'unallocated_swap_fee_liability'),
      ),
      baseDailyBorrowedBucket: stringValue(
        field(baseBucket, 'borrowedBucket', 'borrowed_bucket'),
      ),
      quoteDailyBorrowedBucket: stringValue(
        field(quoteBucket, 'borrowedBucket', 'borrowed_bucket'),
      ),
      baseDailyLastDecaySlot: stringValue(
        field(baseBucket, 'lastDecaySlot', 'last_decay_slot'),
      ),
      quoteDailyLastDecaySlot: stringValue(
        field(quoteBucket, 'lastDecaySlot', 'last_decay_slot'),
      ),
      baseDailyDecayRemainderMs: stringValue(
        field(baseBucket, 'decayRemainderMs', 'decay_remainder_ms'),
      ),
      quoteDailyDecayRemainderMs: stringValue(
        field(quoteBucket, 'decayRemainderMs', 'decay_remainder_ms'),
      ),
      globalHealthBaseContributionForQuoteDebt: stringValue(
        field(
          debt,
          'globalHealthBaseContributionForQuoteDebt',
          'global_health_base_contribution_for_quote_debt',
        ),
      ),
      globalHealthQuoteContributionForBaseDebt: stringValue(
        field(
          debt,
          'globalHealthQuoteContributionForBaseDebt',
          'global_health_quote_contribution_for_base_debt',
        ),
      ),
      effectiveBaseDebtNad: healthValue('effectiveBaseDebtNad','effective_base_debt_nad'),
      effectiveQuoteDebtNad: healthValue('effectiveQuoteDebtNad','effective_quote_debt_nad'),
      baseDebtHealthBps: healthValue('baseDebtHealthBps','base_debt_health_bps'),
      quoteDebtHealthBps: healthValue('quoteDebtHealthBps','quote_debt_health_bps'),
      baseBorrowAprNad: previewValue('base','borrowAprNad','borrow_apr_nad'),
      quoteBorrowAprNad: previewValue('quote','borrowAprNad','borrow_apr_nad'),
      baseUtilizationBps: previewValue('base','utilizationBps','utilization_bps'),
      quoteUtilizationBps: previewValue('quote','utilizationBps','utilization_bps'),
      basePriceEmaNad: previewPriceNad('base','priceEma','price_ema'),
      quotePriceEmaNad: previewPriceNad('quote','priceEma','price_ema'),
      baseSpotPriceNad: previewPriceNad('base','spotPrice','spot_price'),
      quoteSpotPriceNad: previewPriceNad('quote','spotPrice','spot_price'),
      basePriceEmaE18: previewPriceE18('base','priceEma','price_ema'),
      quotePriceEmaE18: previewPriceE18('quote','priceEma','price_ema'),
      baseSpotPriceE18: previewPriceE18('base','spotPrice','spot_price'),
      quoteSpotPriceE18: previewPriceE18('quote','spotPrice','spot_price'),
      baseTotalDebt: previewValue('base','totalDebt','total_debt'),
      quoteTotalDebt: previewValue('quote','totalDebt','total_debt'),
      baseIsolatedDebt: previewValue('base','isolatedDebt','isolated_debt'),
      quoteIsolatedDebt: previewValue('quote','isolatedDebt','isolated_debt'),
      baseHlpFundingDebt: previewValue('base','hlpFundingDebt','hlp_funding_debt'),
      quoteHlpFundingDebt: previewValue('quote','hlpFundingDebt','hlp_funding_debt'),
      // Borrow underwriting inputs, as the preview returned them. Market health
      // values collateral at the lower of the two price EMAs; the conservative
      // depth is the debt-token depth of the pessimistic pool copy (in NAD),
      // and the daily borrow limit is a governed share of it (raw atoms).
      baseDirectionalPriceEmaNad: previewPriceNad('base','directionalPriceEma','directional_price_ema'),
      quoteDirectionalPriceEmaNad: previewPriceNad('quote','directionalPriceEma','directional_price_ema'),
      baseDirectionalPriceEmaE18: previewPriceE18('base','directionalPriceEma','directional_price_ema'),
      quoteDirectionalPriceEmaE18: previewPriceE18('quote','directionalPriceEma','directional_price_ema'),
      baseConservativeDepthNad: previewValue('base','conservativeDepthNad','conservative_depth_nad'),
      quoteConservativeDepthNad: previewValue('quote','conservativeDepthNad','conservative_depth_nad'),
      baseDailyBorrowLimit: previewValue('base','dailyBorrowLimit','daily_borrow_limit'),
      quoteDailyBorrowLimit: previewValue('quote','dailyBorrowLimit','daily_borrow_limit'),
      baseDailyBorrowRemaining: previewValue('base','dailyBorrowRemaining','daily_borrow_remaining'),
      quoteDailyBorrowRemaining: previewValue('quote','dailyBorrowRemaining','daily_borrow_remaining'),
      stateBasis: snapshot.basis,
      previewStatus: preview === null ? 'unavailable' : 'available',
      // Why the preview failed, beside the status it explains. Null while it
      // runs, and when a capture made before this field cannot say.
      previewFailure: preview === null && snapshot.previewFailure
        ? { reason: snapshot.previewFailure.reason,errorName: snapshot.previewFailure.errorName,
          errorCode: snapshot.previewFailure.errorCode }
        : null,
      healthSourceSlot: preview === null ? null : sourceSlot,
      healthObservedAt: preview === null ? null : snapshot.blockTime,
      sourceTxSig: null,
      sourceSlot,
      observedAt: snapshot.blockTime,
    },
  };
}

export interface DiscoveredMarket {
  address: PublicKey;
  account: unknown;
}

// `/config` takes its envelope slot from this discovery, and a client signing
// a prepared transaction rejects an envelope whose slot went backwards. A
// lagging RPC replica must therefore never answer below a bank already served.
let discoveryFloor = 0;

/** Every Market account the program owns, at the observed slot. */
export async function discoverMarkets(): Promise<{
  markets: DiscoveredMarket[];
  sourceSlot: number;
}> {
  const { connection, program } = initializeRuntime();
  const floor = discoveryFloor, layout = marketAccountLayout();
  const read = () => connection.getProgramAccounts(program.programId, {
    commitment: DUSK_DEPLOYMENT_COMMITMENT,
    withContext: true,
    minContextSlot: floor || undefined,
    filters: [{ dataSize: layout.accountBytes }, { memcmp: program.coder.accounts.memcmp('market') },
      { memcmp: { offset: layout.versionOffset, bytes: anchor.utils.bytes.bs58.encode(Buffer.from([marketLayoutVersion()])) } }],
  });
  let observation: Awaited<ReturnType<typeof read>>;
  for (let attempt = 0; ; attempt++) {
    try { observation = await read(); break; }
    catch (error) {
      if (attempt>=3 || !(error instanceof Error) || !error.message.includes('Minimum context slot has not been reached')) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve,500*(attempt+1)));
    }
  }
  discoveryFloor = Math.max(discoveryFloor, observation.context.slot);
  return {
    markets: observation.value.map((entry) => {
      if (!entry.account.owner.equals(program.programId) || entry.account.data.length !== layout.accountBytes
        || entry.account.data[layout.versionOffset] !== marketLayoutVersion()) throw new Error('Market account owner or layout mismatch');
      return { address: entry.pubkey, account: program.coder.accounts.decode('market', entry.account.data) };
    }),
    sourceSlot: observation.context.slot,
  };
}

export async function fetchMarket(address: PublicKey): Promise<{
  account: unknown;
  sourceSlot: number;
}> {
  const { program } = initializeRuntime();
  const namespace = program.account as unknown as Record<
    string,
    {
      fetchAndContext(
        address: PublicKey,
        commitment: string,
      ): Promise<{ data: unknown; context: { slot: number } }>;
    }
  >;
  const observation = await namespace.market.fetchAndContext(
    address,
    DUSK_DEPLOYMENT_COMMITMENT,
  );
  return { account: observation.data, sourceSlot: observation.context.slot };
}
