/**
 * Dusk price scales.
 *
 * Since market layout 25 the program stores every price as a u128 with 18
 * decimals (`*_e18`): quote units per base unit, both at the market amount
 * scale. Earlier layouts stored the same quantity with 9 decimals (`*_nad`).
 * So `price_nad == floor(price_e18 / 1e9)`.
 *
 * The API keeps its `*Nad` price fields for existing clients and adds the
 * exact `*E18` value beside them. Price math uses the exact value: a price
 * below one NAD (1e-9 quote per base) floors to a NAD of zero.
 */

export const PRICE_SCALE = 10n ** 18n;
export const NAD_SCALE = 1_000_000_000n;
const E18_PER_NAD = PRICE_SCALE / NAD_SCALE;
const U128_MAX = (1n << 128n) - 1n;

export function priceNadFromE18(e18: bigint): bigint {
  if (e18 < 0n || e18 > U128_MAX) throw new RangeError('Price is outside u128');
  return e18 / E18_PER_NAD;
}

function record(source: unknown): Record<string, unknown> {
  return (source && typeof source === 'object' ? source : {}) as Record<string, unknown>;
}

function unsigned(value: unknown, at: string): bigint {
  const text = value !== null && typeof value === 'object' && 'toString' in value
    ? String((value as { toString(radix?: number): string }).toString(10)) : String(value ?? '');
  if (!/^(0|[1-9]\d*)$/.test(text)) throw new Error(`${at} is not an unsigned integer`);
  const parsed = BigInt(text);
  if (parsed > U128_MAX) throw new RangeError(`${at} is outside u128`);
  return parsed;
}

/**
 * The exact 1e18 price stored under `<camel>E18` / `<snake>_e18`, or, for an
 * account or event of an earlier layout, its `<camel>Nad` / `<snake>_nad`
 * value scaled up. `camel` and `snake` are the field names without suffix,
 * e.g. `('spotPrice', 'spot_price')`. Null when neither is present.
 */
export function priceE18Field(source: unknown, camel: string, snake: string): bigint | null {
  const fields = record(source);
  const e18 = fields[`${camel}E18`] ?? fields[`${snake}_e18`];
  if (e18 !== undefined && e18 !== null) return unsigned(e18, `${snake}_e18`);
  const nad = fields[`${camel}Nad`] ?? fields[`${snake}_nad`];
  if (nad !== undefined && nad !== null) return unsigned(nad, `${snake}_nad`) * E18_PER_NAD;
  return null;
}

/** The same price at NAD (floored), as a decimal string; null when absent. */
export function priceNadField(source: unknown, camel: string, snake: string): string | null {
  const e18 = priceE18Field(source, camel, snake);
  return e18 === null ? null : priceNadFromE18(e18).toString();
}

/** The exact price at 1e18, as a decimal string; null when absent. */
export function priceE18String(source: unknown, camel: string, snake: string): string | null {
  return priceE18Field(source, camel, snake)?.toString() ?? null;
}
