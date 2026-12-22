/** The fresh deployment's database, on the same Postgres host as the original. */
export const ORIGINAL_DATABASE = 'dusk_mainnet';
export const FRESH_DATABASE = 'dusk_mainnet_v2';
/** The fresh fleet's keeper journal, apart from the original keepers'. */
export const ORIGINAL_KEEPER_DATABASE = 'dusk_keeper_mainnet';
export const FRESH_KEEPER_DATABASE = 'dusk_keeper_mainnet_v2';

/** The fresh fleet's copy of one service's runtime configuration: every value
 * unchanged except DATABASE_URL, which names the fresh database (the fresh
 * keeper journal for a keeper). */
export function freshRuntimeSecret(original: string, keeper = false): string {
  const [from, to] = keeper ? [ORIGINAL_KEEPER_DATABASE, FRESH_KEEPER_DATABASE] : [ORIGINAL_DATABASE, FRESH_DATABASE];
  const payload = JSON.parse(original) as Record<string, unknown>;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid runtime secret');
  if (payload.DATABASE_URL !== undefined) {
    const url = new URL(String(payload.DATABASE_URL));
    if (url.pathname !== `/${from}`) throw new Error('Original DATABASE_URL names another database');
    url.pathname = `/${to}`;
    payload.DATABASE_URL = url.toString();
  }
  return JSON.stringify(payload);
}
