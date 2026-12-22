import { MIN_AMOUNT_DECIMALS } from '@omnipair/dusk-sdk';
import { PublicKey } from '@solana/web3.js';
import { DuskPinnedProtocol } from '../config/duskProtocol';
import { priceMarketBindings, projectMarketPrices } from './duskPriceMath';
import { unsigned } from './duskYieldAccounting';
import { PRICE_SCALE, priceE18Field } from './duskPriceScale';
import { withDisplayPriceObservations, DisplayPriceObservation } from './duskDisplayPrices';

const NAD = 1_000_000_000n,U64 = (1n<<64n)-1n,U128 = (1n<<128n)-1n,USD_SCALE = 10n**36n;
export type PortfolioKind = 'borrow'|'leverage'|'srlp'|'junior'|'base_hlp'|'quote_hlp';
export const nativeFields = (value: unknown): Record<string,unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Missing native portfolio fields');
  return value as Record<string,unknown>;
};
export const nativeKey = (value: unknown): string => {
  const text = value instanceof PublicKey ? value.toBase58() : value;
  if (typeof text !== 'string' || new PublicKey(text).toBase58() !== text) throw new Error('Invalid native portfolio address');
  return text;
};
const checked = (value: bigint) => unsigned(value,U128);
const multiplyDivide = (left: bigint,right: bigint,denominator: bigint) => {
  if (denominator<=0n) throw new Error('Invalid native share denominator');
  // Rust mul_div_u128 allows a wider product, then bounds the quotient.
  return checked(checked(left)*checked(right)/checked(denominator));
};
export function indexedPortfolioDebt(shares: unknown,index: unknown): bigint {
  const amount = unsigned(shares),borrowIndex = unsigned(index);
  if (amount>0n && borrowIndex === 0n) throw new Error('Debt shares have no borrow index');
  // Debt::shares_to_debt bounds the product before division instead.
  return amount === 0n ? 0n : checked(amount*borrowIndex)/NAD;
}
export function usdUnits(value: string): bigint {
  if (!/^-?(0|[1-9]\d*)(\.\d{1,36})?$/.test(value)) throw new Error('Invalid exact USD amount');
  const negative = value.startsWith('-'),[whole,fraction=''] = value.replace(/^-/,'').split('.');
  const units = BigInt(whole)*USD_SCALE+BigInt(fraction.padEnd(36,'0'));
  return negative ? -units : units;
}
export function formatUsd(units: bigint): string {
  const negative = units<0n,magnitude = negative ? -units : units;
  const fraction = (magnitude%USD_SCALE).toString().padStart(36,'0').replace(/0+$/,'');
  return `${negative ? '-' : ''}${magnitude/USD_SCALE}${fraction ? `.${fraction}` : ''}`;
}
export interface PortfolioBalance { mint: string; decimals: number; amount: string; role: 'asset'|'debt' }
export interface PortfolioValuation {
  assetsUsd: string | null; debtUsd: string | null; netUsd: string | null;
  missingMints: string[]; priceQualities: string[]; rounding: 'down-36-decimals';
}
export function valuePortfolioBalances(balances: PortfolioBalance[], prices: { mint: string; decimals: number; priceUsd: string; quality: string }[]): PortfolioValuation {
  let assets = 0n,debt = 0n,missingAssets = false,missingDebt = false;
  const missing = new Set<string>(),qualities = new Set<string>();
  for (const balance of balances) {
    if (!Number.isSafeInteger(balance.decimals) || balance.decimals<0 || balance.decimals>255) throw new Error('Invalid portfolio asset decimals');
    const amount = unsigned(balance.amount);
    if (amount === 0n) continue;
    const price = prices.find((price) => price.mint === balance.mint);
    if (!price) { missing.add(balance.mint); if (balance.role === 'asset') missingAssets = true; else missingDebt = true; continue; }
    if (price.decimals !== balance.decimals || usdUnits(price.priceUsd)<=0n) throw new Error('Portfolio price does not match its mint');
    const value = amount*usdUnits(price.priceUsd)/(10n**BigInt(balance.decimals));
    if (balance.role === 'asset') assets += value; else debt += value;
    qualities.add(price.quality);
  }
  return { assetsUsd: missingAssets ? null : formatUsd(assets),debtUsd: missingDebt ? null : formatUsd(debt),
    netUsd: missingAssets || missingDebt ? null : formatUsd(assets-debt),missingMints: [...missing].sort(),
    priceQualities: [...qualities].sort(),rounding: 'down-36-decimals' };
}
function sideOf(market: Record<string,unknown>,side: 'base'|'quote') { return nativeFields(market[`${side}_side`]); }
function indexOf(market: Record<string,unknown>,side: 'base'|'quote') { return unsigned(nativeFields(market.debt)[`${side}_borrow_index_nad`]); }
function shareSupply(market: Record<string,unknown>): bigint {
  const base = unsigned(nativeFields(sideOf(market,'base').shares).srlp_supply,U64);
  if (base !== unsigned(nativeFields(sideOf(market,'quote').shares).srlp_supply,U64)) throw new Error('Inconsistent srLP share ledgers');
  return base;
}
/** PreviewMarket accrues the market in memory and returns it, but its market
 * account is read-only: the simulated account keeps the stored borrow index.
 * Reserves and the share ledger must match the preview exactly; the preview's
 * index may only be ahead of the stored one (accrual never moves it back). */
export function assertPortfolioPreviewState(market: Record<string,unknown>,preview: Record<string,unknown>): void {
  shareSupply(market);
  for (const side of ['base','quote'] as const) {
    const raw = sideOf(market,side),observed = nativeFields(preview[side]),reserves = nativeFields(raw.reserves);
    for (const name of ['live_reserve','cash_reserve'] as const)
      if (unsigned(reserves[name],name === 'live_reserve' ? U128 : U64) !== unsigned(observed[name],name === 'live_reserve' ? U128 : U64)) throw new Error('Simulated portfolio reserves differ from the preview');
    if (unsigned(nativeFields(raw.shares).srlp_supply,U64) !== unsigned(observed.srlp_supply,U64) || previewIndex(preview,side) < indexOf(market,side))
      throw new Error('Simulated portfolio shares/index differ from the preview');
  }
}
/** The borrow index the preview accrued to its slot: what debt is worth now. */
function previewIndex(preview: Record<string,unknown>,side: 'base'|'quote') { return unsigned(nativeFields(preview[side]).borrow_index_nad); }
/** The program's `curve_reserve`, the LP principal backing junior and hLP
 * shares: live reserve plus recognized hLP funding interest and the recorded
 * deficit, less interest credited to holders and the protocol's unpaid share,
 * floored at zero. Credited interest is the holders' claim, not principal. */
function curveReserve(market: Record<string,unknown>,side: 'base'|'quote'): bigint {
  const raw = sideOf(market,side),ledger = nativeFields(nativeFields(raw.fees).ledger);
  const backing = unsigned(nativeFields(raw.reserves).live_reserve,U128)+unsigned(ledger.funding_recognized,U128)+unsigned(ledger.deficit,U128);
  const owed = unsigned(ledger.credited,U128)+unsigned(ledger.protocol_unpaid,U128);
  return backing>owed ? backing-owed : 0n;
}

/** Dusk's current hLP principal NAV in the target-asset quantity scale, not an exit quote. */
export function hlpPortfolioPrincipal(market: Record<string,unknown>,preview: Record<string,unknown>,target: 'base'|'quote',holding: bigint) {
  const opposite = target === 'base' ? 'quote' : 'base',vault = nativeFields(market[`${target}_hlp_vault`]);
  const supply = unsigned(vault.hlp_supply,U64),srlp = unsigned(vault.srlp_shares,U64),srlpSupply = shareSupply(market);
  if (holding>supply || srlp>srlpSupply) throw new Error('hLP holding exceeds its share backing');
  const targetDecimals = Number(unsigned(sideOf(market,target).asset_decimals,255n));
  const oppositeDecimals = Number(unsigned(sideOf(market,opposite).asset_decimals,255n));
  const scale = Math.max(MIN_AMOUNT_DECIMALS,targetDecimals,oppositeDecimals);
  const underlying = (side: 'base'|'quote') => srlp === 0n ? 0n : unsigned(multiplyDivide(srlp,curveReserve(market,side),srlpSupply),U64);
  const borrowed = unsigned(indexedPortfolioDebt(vault.debt_shares,previewIndex(preview,opposite)),U64);
  // Prices are at 1e18 (`spot_price_e18`). The program derives the reciprocal
  // from this same base price (`PriceMath::invert`, never below one unit).
  const basePrice = unsigned(priceE18Field(nativeFields(preview.base),'spotPrice','spot_price') ?? 0n,U128);
  if (basePrice === 0n) throw new Error('hLP valuation has no executable price');
  const inverted = PRICE_SCALE*PRICE_SCALE/basePrice,quotePrice = inverted>0n ? inverted : 1n;
  const normalize = (amount: bigint,decimals: number) => checked(amount*10n**BigInt(scale-decimals));
  const oppositePrice = opposite === 'base' ? basePrice : quotePrice;
  // Interest a frozen vault holds for its creditors is the vault's, not its
  // holders': a terminal close counts it as recovery toward the debt, and only
  // an unfreeze publishes it to holders.
  const held = (side: 'base'|'quote') => unsigned(vault[`held_${side}_interest`],U64);
  const targetValue = normalize(underlying(target)+held(target),targetDecimals);
  const oppositeValue = multiplyDivide(normalize(underlying(opposite)+held(opposite),oppositeDecimals),oppositePrice,PRICE_SCALE);
  const debtValue = multiplyDivide(normalize(borrowed,oppositeDecimals),oppositePrice,PRICE_SCALE);
  const signedNav = checked(targetValue+oppositeValue)-debtValue;
  const principal = signedNav>0n && holding>0n ? multiplyDivide(signedNav,holding,supply)/10n**BigInt(scale-targetDecimals) : 0n;
  return { amount: unsigned(principal,U64),signedVaultNav: signedNav.toString(),quantityDecimals: scale,underwater: signedNav<0n };
}

export interface PortfolioPriceSource {
  pin: DuskPinnedProtocol; marketAddress: string; market: unknown; preview: unknown | null;
  slot: number; blockTime: string; references: unknown;
  displayPriceObservations?: DisplayPriceObservation[];
  deploymentIdentitySha256?: string;
}
/** Prices retained by the original capture, including its dated policy. */
export function portfolioDisplayPrices(input: PortfolioPriceSource) {
  if (input.preview === null) return null;
  const bound = priceMarketBindings(input.pin.dusk.programId,input.marketAddress,input.market);
  const priced = projectMarketPrices(input);
  return input.displayPriceObservations && input.deploymentIdentitySha256
    ? withDisplayPriceObservations({ ...bound,state: { previewStatus: 'available' },
      displayPrices: { observedAt: input.blockTime,prices: priced.prices } },
      input.displayPriceObservations,[input.deploymentIdentitySha256]).displayPrices.prices as typeof priced.prices
    : priced.prices;
}

export function projectPortfolioComponent(input: PortfolioPriceSource & {
  pin: DuskPinnedProtocol; kind: PortfolioKind; address: string; marketAddress: string; market: unknown; preview: unknown | null;
  state: unknown; slot: number; blockTime: string; references: unknown;
  /** Set only after validating same-bank retired-cohort evidence. */
  retiredHlp?: boolean;
  retiredJunior?: boolean;
  displayPriceObservations?: DisplayPriceObservation[];
  deploymentIdentitySha256?: string;
}) {
  const market = nativeFields(input.market),state = nativeFields(input.state);
  const bound = priceMarketBindings(input.pin.dusk.programId,input.marketAddress,market);
  const owner = nativeKey(state.owner),balances: PortfolioBalance[] = [],issues: string[] = [];
  const add = (side: 'base'|'quote',amount: bigint,role: 'asset'|'debt') => balances.push({ mint: side === 'base' ? bound.baseMint : bound.quoteMint,
    decimals: side === 'base' ? bound.baseDecimals : bound.quoteDecimals,amount: amount.toString(),role });
  if (input.kind === 'borrow' || input.kind === 'leverage') {
    if (nativeKey(state.market) !== input.marketAddress) throw new Error('Portfolio position belongs to another market');
    const seed = input.kind === 'borrow' ? 'borrow_position_v2' : 'leverage_position_v2';
    const seeds = [Buffer.from(seed),new PublicKey(input.marketAddress).toBuffer(),new PublicKey(owner).toBuffer()];
    if (input.kind === 'leverage') seeds.push(new PublicKey(nativeKey(state.namespace_authority)).toBuffer());
    seeds.push(new PublicKey(nativeKey(state.position_id)).toBuffer());
    const [address,bump] = PublicKey.findProgramAddressSync(seeds,new PublicKey(input.pin.dusk.programId));
    if (address.toBase58() !== input.address || unsigned(state.bump,255n) !== BigInt(bump)) throw new Error('Portfolio position PDA mismatch');
  }
  const preview = input.preview === null ? null : nativeFields(input.preview);
  if (preview) assertPortfolioPreviewState(market,preview); else issues.push('market-preview-unavailable');
  let hlpNav: ReturnType<typeof hlpPortfolioPrincipal> | null = null;
  if (input.kind === 'borrow') {
    add('base',unsigned(state.base_collateral,U64),'asset'); add('quote',unsigned(state.quote_collateral,U64),'asset');
    if (preview) {
      add('base',indexedPortfolioDebt(state.fixed_base_shares,previewIndex(preview,'base')),'debt');
      add('quote',indexedPortfolioDebt(state.fixed_quote_shares,previewIndex(preview,'quote')),'debt');
    }
  } else if (input.kind === 'leverage') {
    const debtSide = unsigned(state.debt_asset,1n) === 0n ? 'base' : 'quote';
    add(debtSide === 'base' ? 'quote' : 'base',unsigned(state.collateral_amount,U64),'asset');
    if (preview) add(debtSide,unsigned(indexedPortfolioDebt(state.debt_shares,previewIndex(preview,debtSide)),U64),'debt');
    // A payout the outflow breaker parked is owed to the owner in the debt
    // token until withdrawn; a fully closed position may hold only that.
    if (state.parked_payout !== undefined && state.parked_payout !== null) {
      const parked = unsigned(state.parked_payout,U64);
      if (parked > 0n) add(debtSide,parked,'asset');
    }
    // margin_amount and open_notional are cost-basis fields, not extra assets.
  } else {
    const holding = unsigned(state.amount,U64),mint = nativeKey(state.mint);
    const expected = input.kind === 'srlp' ? nativeKey(market.srlp_mint) : input.kind === 'junior' ? nativeKey(market.junior_mint) : nativeKey(sideOf(market,input.kind === 'base_hlp' ? 'base' : 'quote').hlp_mint);
    if (mint !== expected && !input.retiredHlp && !input.retiredJunior) throw new Error('Portfolio LP account has the wrong mint');
    if (input.retiredJunior) {
      if (input.kind !== 'junior' || mint === expected) throw new Error('Invalid retired junior receipt');
      add('base',0n,'asset'); add('quote',0n,'asset');
      issues.push('junior-retired');
    } else if (input.retiredHlp) {
      if (!input.kind.includes('hlp') || mint === expected) throw new Error('Invalid retired portfolio receipt');
      add(input.kind === 'base_hlp' ? 'base' : 'quote',0n,'asset');
      issues.push('hlp-retired');
    } else if (preview && input.kind === 'junior') {
      const capital = nativeFields(market.tranches),supply = shareSupply(market);
      const receipts = unsigned(capital.junior_receipt_supply,U64),backing = unsigned(capital.junior_reserve_shares,U64);
      if (holding>receipts || backing>supply || (backing>0n && receipts === 0n)) throw new Error('Junior holding exceeds its share backing');
      const shares = holding === 0n ? 0n : multiplyDivide(holding,backing,receipts);
      for (const side of ['base','quote'] as const)
        add(side,shares === 0n ? 0n : unsigned(multiplyDivide(shares,curveReserve(market,side),supply),U64),'asset');
    } else if (preview && input.kind === 'srlp') {
      const supply = shareSupply(market);
      if (holding>supply) throw new Error('LP holding exceeds market supply');
      for (const side of ['base','quote'] as const)
        add(side,holding === 0n ? 0n : unsigned(multiplyDivide(holding,unsigned(nativeFields(sideOf(market,side).reserves).live_reserve,U128),supply),U64),'asset');
    } else if (preview) {
      const target = input.kind === 'base_hlp' ? 'base' : 'quote';
      hlpNav = hlpPortfolioPrincipal(market,preview,target,holding);
      add(target,hlpNav.amount,'asset');
      if (hlpNav.underwater) issues.push('hlp-underwater');
    }
  }
  const display = portfolioDisplayPrices(input);
  const valuation: PortfolioValuation = (input.retiredHlp || input.retiredJunior) ? valuePortfolioBalances(balances,[]) : display ? valuePortfolioBalances(balances,display)
    : { assetsUsd: null,debtUsd: null,netUsd: null,missingMints: [],priceQualities: [],rounding: 'down-36-decimals' };
  if (valuation.missingMints.length) issues.push('missing-price-reference');
  return { address: input.address,owner,market: input.marketAddress,kind: input.kind,balances,valuation,issues,
    lpHolding: ['srlp','junior','base_hlp','quote_hlp'].includes(input.kind) ? unsigned(state.amount,U64).toString() : null,
    hlpNav: hlpNav ? { signedVaultNav: hlpNav.signedVaultNav,quantityDecimals: hlpNav.quantityDecimals,underwater: hlpNav.underwater } : null,
    sourceSlot: input.slot.toString(),sourceTime: input.blockTime,basis: input.kind.includes('hlp') ? 'hlp-principal-nav.v1' : 'program-position-value.v1' };
}

export function totalPortfolioComponents(components: ReturnType<typeof projectPortfolioComponent>[]) {
  let assets = 0n,debt = 0n,knownNet = 0n,missing = 0;
  for (const component of components) {
    if (component.valuation.netUsd === null) { missing++; continue; }
    assets += usdUnits(component.valuation.assetsUsd!); debt += usdUnits(component.valuation.debtUsd!); knownNet += usdUnits(component.valuation.netUsd);
  }
  return { assetsUsd: missing ? null : formatUsd(assets),debtUsd: missing ? null : formatUsd(debt),netPositionValueUsd: missing ? null : formatUsd(knownNet),
    knownNetSubtotalUsd: formatUsd(knownNet),unvaluedComponents: missing,
    quality: missing ? 'incomplete' : components.length ? 'reference-valued' : 'empty',includesWalletBalances: false,includesUnclaimedYield: false };
}
