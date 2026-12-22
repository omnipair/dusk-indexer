import { PublicKey } from '@solana/web3.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalJson, DuskPinnedProtocol, loadPinnedProtocol, sha256 } from '../config/duskProtocol';
import { unsigned } from './duskYieldAccounting';
import { PRICE_SCALE, priceE18Field, priceNadFromE18 } from './duskPriceScale';

/** `usdStablecoin` marks a mint whose dollar value is its peg, not a demo
 * figure: a swap against it is valued from that leg. */
export interface PriceReference { mint: string; priceUsd: string; note: string; externalMint?: string; usdStablecoin?: true }
export interface PriceReferences {
  schemaVersion: 'dusk-price-references.v1'; cluster: string; programId: string; idlSha256: string; protocolRevision: string;
  effectiveFrom: string; references: PriceReference[];
}
const fields = (value: unknown): Record<string,unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Missing price source fields');
  return value as Record<string,unknown>;
};
function key(value: unknown): string {
  const text = value instanceof PublicKey ? value.toBase58() : value;
  if (typeof text !== 'string' || new PublicKey(text).toBase58() !== text) throw new Error('Invalid price source mint');
  return text;
}
export function positiveDecimal(value: unknown): string {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,99})(\.[0-9]{1,36})?$/.test(value)) throw new Error('Price must be a positive decimal string');
  const normalized = value.includes('.') ? value.replace(/0+$/,'').replace(/\.$/,'') : value;
  if (normalized === '0') throw new Error('Price must be positive');
  return normalized;
}
export function parsePriceReferences(value: unknown, pin: DuskPinnedProtocol): PriceReferences {
  const data = fields(value);
  if (data.schemaVersion !== 'dusk-price-references.v1' || data.cluster !== pin.cluster || data.programId !== pin.dusk.programId
    || data.idlSha256 !== pin.dusk.idlCanonicalSha256 || data.protocolRevision !== pin.revision)
    throw new Error('Price references differ from the active protocol identity');
  if (typeof data.effectiveFrom !== 'string' || !Number.isFinite(Date.parse(data.effectiveFrom)) || !Array.isArray(data.references))
    throw new Error('Invalid dated price references');
  const seen = new Set<string>();
  const references = data.references.map((value) => {
    const ref = fields(value),mint = key(ref.mint),priceUsd = positiveDecimal(ref.priceUsd);
    if (seen.has(mint)) throw new Error('Duplicate configured price reference');
    seen.add(mint);
    if (typeof ref.note !== 'string' || !ref.note.trim()) throw new Error('Configured prices require a source note');
    if (ref.usdStablecoin !== undefined && (ref.usdStablecoin !== true || priceUsd !== '1'))
      throw new Error('A USD stablecoin reference is a one-dollar peg marked true');
    return { mint,priceUsd,note: ref.note.trim(),...(ref.externalMint === undefined ? {} : { externalMint: key(ref.externalMint) }),
      ...(ref.usdStablecoin ? { usdStablecoin: true as const } : {}) };
  }).sort((a,b) => a.mint.localeCompare(b.mint));
  return { schemaVersion: 'dusk-price-references.v1',cluster: pin.cluster,programId: pin.dusk.programId,
    idlSha256: pin.dusk.idlCanonicalSha256,protocolRevision: pin.revision,effectiveFrom: new Date(data.effectiveFrom).toISOString(),references };
}

let references: PriceReferences | undefined;
/** The checked, dated reference policy for the active release, read once. */
export function activePriceReferences(): PriceReferences {
  if (references) return references;
  const root = process.env.DUSK_PROTOCOL_DIR?.trim() || resolve(__dirname,'../../../protocol');
  const file = process.env.DUSK_PRICE_REFERENCES_FILE?.trim() || resolve(root,'mainnet-price-references.json');
  return references = parsePriceReferences(JSON.parse(readFileSync(file,'utf8')),loadPinnedProtocol());
}

/** Exact integer arithmetic, with derived quotes rounded down to 36 decimals. */
export function multiplyPriceRatio(price: string, numerator: bigint, denominator: bigint): string {
  if (numerator<=0n || denominator<=0n) throw new Error('Price ratio must be positive');
  const [whole,fraction=''] = positiveDecimal(price).split('.');
  const units = BigInt(whole+fraction)*numerator*10n**BigInt(36-fraction.length)/denominator;
  const formatted = `${units/10n**36n}.${(units%10n**36n).toString().padStart(36,'0')}`;
  return positiveDecimal(formatted);
}

export function priceMarketBindings(programId: string, address: string, value: unknown) {
  const market = fields(value),base = fields(market.base_side),quote = fields(market.quote_side);
  const baseMint = key(base.asset_mint),quoteMint = key(quote.asset_mint),paramsHash = market.params_hash;
  if (baseMint === quoteMint || !Array.isArray(paramsHash) || paramsHash.length !== 32
    || paramsHash.some((byte) => !Number.isInteger(byte) || byte<0 || byte>255)) throw new Error('Invalid market price bindings');
  const [derived,bump] = PublicKey.findProgramAddressSync([Buffer.from('market_v2'),new PublicKey(baseMint).toBuffer(),
    new PublicKey(quoteMint).toBuffer(),Buffer.from(paramsHash)],new PublicKey(programId));
  if (derived.toBase58() !== address || unsigned(market.bump,255n) !== BigInt(bump)) throw new Error('Price source market PDA mismatch');
  return { baseMint,quoteMint,baseDecimals: Number(unsigned(base.asset_decimals,255n)),quoteDecimals: Number(unsigned(quote.asset_decimals,255n)) };
}

export function projectMarketPrices(input: {
  pin: DuskPinnedProtocol; marketAddress: string; market: unknown; preview: unknown; slot: number; blockTime: string; references: unknown;
}) {
  const preview = fields(input.preview);
  const bound = priceMarketBindings(input.pin.dusk.programId,input.marketAddress,input.market);
  if (!Number.isSafeInteger(input.slot) || input.slot<0 || unsigned(preview.slot,(1n<<64n)-1n) !== BigInt(input.slot))
    throw new Error('Price preview does not belong to the observed bank');
  return projectSpotPrices({ pin: input.pin,bound,blockTime: input.blockTime,references: input.references,spotPricesE18: {
    base: spotPriceE18(preview.base),quote: spotPriceE18(preview.quote),
  } });
}

/** Normalized swap snapshot mints and decimals from MarketCreated. */
export function observedMarketBindings(value: unknown,created?: { baseMint: string; quoteMint: string }) {
  const observation = fields(value),base = fields(observation.base),quote = fields(observation.quote);
  const bound = { baseMint: key(base.asset_mint),quoteMint: key(quote.asset_mint),
    baseDecimals: Number(unsigned(base.asset_decimals,255n)),quoteDecimals: Number(unsigned(quote.asset_decimals,255n)) };
  if (bound.baseMint === bound.quoteMint || created && (created.baseMint !== bound.baseMint || created.quoteMint !== bound.quoteMint))
    throw new Error('Invalid observed market price bindings');
  return bound;
}

/** A market's mints and decimals from its MarketCreated event. */
export function createdMarketBindings(value: unknown) {
  const created = fields(value);
  const bound = { baseMint: key(created.base_mint),quoteMint: key(created.quote_mint),
    baseDecimals: Number(unsigned(created.base_decimals,255n)),quoteDecimals: Number(unsigned(created.quote_decimals,255n)) };
  if (bound.baseMint === bound.quoteMint) throw new Error('Invalid created market price bindings');
  return bound;
}

/** Before any swap snapshot quotes a market's spot price, only each mint's
 * own dated reference applies; nothing is derived from its counterasset. */
export function projectReferencePrices(input: { pin: DuskPinnedProtocol; market: unknown; blockTime: string; references: unknown }) {
  return projectSpotPrices({ pin: input.pin,bound: createdMarketBindings(input.market),blockTime: input.blockTime,
    references: input.references,spotPricesE18: { base: 0n,quote: 0n } });
}

/** USD prices from a canonical post-swap snapshot and the dated references. */
export function projectObservedPrices(input: {
  pin: DuskPinnedProtocol; observation: unknown; blockTime: string; references: unknown;
  created?: { baseMint: string; quoteMint: string };
}) {
  const observation = fields(input.observation);
  return projectSpotPrices({ pin: input.pin,bound: observedMarketBindings(observation,input.created),
    blockTime: input.blockTime,references: input.references,spotPricesE18: {
      base: spotPriceE18(observation.base),quote: spotPriceE18(observation.quote),
    } });
}

/** A side's program spot quote at 1e18 (`spot_price_e18`; an earlier layout's
 * `spot_price_nad` scaled up). Absent reads as zero: unavailable. */
function spotPriceE18(side: unknown): bigint {
  return priceE18Field(fields(side),'spotPrice','spot_price') ?? 0n;
}

function projectSpotPrices(input: {
  pin: DuskPinnedProtocol; bound: ReturnType<typeof priceMarketBindings>; spotPricesE18: { base: bigint; quote: bigint };
  blockTime: string; references: unknown;
}) {
  const references = parsePriceReferences(input.references,input.pin),{ bound,spotPricesE18 } = input;
  // NAD keeps the stored projection columns' meaning; prices derive from the exact quote.
  const spotPrices = { base: priceNadFromE18(spotPricesE18.base).toString(),quote: priceNadFromE18(spotPricesE18.quote).toString() };
  const exactSpotPrices = { base: spotPricesE18.base.toString(),quote: spotPricesE18.quote.toString() };
  const time = Date.parse(input.blockTime);
  if (!Number.isFinite(time)) throw new Error('Invalid price source block time');
  const referenceHash = sha256(canonicalJson(references));
  // Both sides are decimal-normalized program quotes, including markets for
  // which no USD reference exists. A zero quote is unavailable, not $0.
  const available = time >= Date.parse(references.effectiveFrom) ? references.references : [];
  const byMint = new Map(available.map((reference) => [reference.mint,reference]));
  const prices = [];
  for (const side of ['base','quote'] as const) {
    const mint = side === 'base' ? bound.baseMint : bound.quoteMint;
    const otherMint = side === 'base' ? bound.quoteMint : bound.baseMint;
    const own = byMint.get(mint),other = byMint.get(otherMint);
    if (!own && !other) continue;
    // The program's curve-aware quote already normalizes token decimals.
    const spotPriceE18 = spotPricesE18[side];
    if (!own && spotPriceE18 === 0n) continue;
    const reference = own ?? other!;
    prices.push({ mint,decimals: side === 'base' ? bound.baseDecimals : bound.quoteDecimals,
      priceUsd: own ? own.priceUsd : multiplyPriceRatio(reference.priceUsd,spotPriceE18,PRICE_SCALE),
      quality: own ? 'configured-reference' as const : 'derived-reference' as const,
      reference,spotPriceNad: own ? null : spotPrices[side],spotPriceE18: own ? null : exactSpotPrices[side] });
  }
  const stablecoins = [bound.baseMint,bound.quoteMint].filter((mint) => byMint.get(mint)?.usdStablecoin);
  return { prices,referenceHash,bound,spotPrices,spotPricesE18: exactSpotPrices,stablecoins };
}
