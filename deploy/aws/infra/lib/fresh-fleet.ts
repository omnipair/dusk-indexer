/** The fresh deployment's database, on the same Postgres host as the original. */
export const ORIGINAL_DATABASE = 'dusk_mainnet';
export const FRESH_DATABASE = 'dusk_mainnet_v2';

/** The fresh fleet's copy of one service's runtime configuration: every value
 * unchanged except DATABASE_URL, which names the fresh database. */
export function freshRuntimeSecret(original: string): string {
  const payload = JSON.parse(original) as Record<string, unknown>;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid runtime secret');
  if (payload.DATABASE_URL !== undefined) {
    const url = new URL(String(payload.DATABASE_URL));
    if (url.pathname !== `/${ORIGINAL_DATABASE}`) throw new Error('Original DATABASE_URL names another database');
    url.pathname = `/${FRESH_DATABASE}`;
    payload.DATABASE_URL = url.toString();
  }
  return JSON.stringify(payload);
}
