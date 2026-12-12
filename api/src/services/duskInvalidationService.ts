import { holdingsNotices, disconnectLeverageOwners, notifyLeverageOwner } from './duskLeverageNotices';
import type { PoolClient } from 'pg';
import pool from '../config/database';
import { cache } from '../utils/cache';
import { clearEventHistoryCache } from './duskEventHistory';
import { parseDuskReadChange, publishDuskReadChange } from './duskChangeBus';

/** Domain prefixes used by the preserved controllers and native readers. */
export const DUSK_INVALIDATION_PREFIXES = [
  'dusk:deployment_surface:', 'dusk:market_snapshot:', 'dusk:market_health:', 'pools:enriched:',
  'pool_info_', 'pair_state_', 'swaps:', 'liquidity:', 'lending:', 'activity:',
  'portfolio:', 'lp-earnings:', 'positions:', 'liq_positions:',
  'portfolio_snapshots:', 'portfolio_lp_earnings:', 'dusk:history:',
] as const;

export function invalidateDuskReadCaches(payload: string | undefined): void {
  const notice = parseDuskReadChange(payload);
  if (!notice) return;
  clearEventHistoryCache();
  for (const prefix of DUSK_INVALIDATION_PREFIXES) cache.deleteByPrefix(prefix);
  publishDuskReadChange(notice);
}

let connection: PoolClient | undefined;
let holdingsReady = false;
let reconnect: ReturnType<typeof setTimeout> | undefined;
let starting: Promise<void> | undefined;
let stopped = true;

export function duskInvalidationListenerReady(): boolean { return connection !== undefined && !stopped; }

export function duskHoldingsListenerReady(): boolean { return holdingsReady && duskInvalidationListenerReady(); }

async function connect(): Promise<void> {
  const client = await pool.connect();
  if (stopped) { client.release(); return; }
  let released = false;
  const disconnect = () => {
    if (released) return;
    released = true;
    if (connection === client) connection = undefined;
    client.release(true);
    clearEventHistoryCache();
    holdingsNotices.disconnect();
    disconnectLeverageOwners();
    publishDuskReadChange({ kind: 'unavailable', sourceSlot: 0 });
    scheduleReconnect();
  };
  client.on('error', disconnect);
  client.on('end', disconnect);
  client.on('notification', (notice) => {
    if (notice.channel === 'dusk_holdings_owner') {
      try { if (notice.payload) holdingsNotices.notify(notice.payload); }
      catch { holdingsNotices.disconnect(); }
      return;
    }
    if (notice.channel === 'dusk_leverage_owner') {
      try { if (notice.payload) notifyLeverageOwner(notice.payload); }
      catch { disconnectLeverageOwners(); }
      return;
    }
    if (notice.channel !== 'dusk_events_updated' && notice.channel !== 'dusk_accounts_updated') return;
    try { invalidateDuskReadCaches(notice.payload); }
    catch { console.error('Invalid Dusk database notification'); }
  });
  try {
    await client.query('LISTEN dusk_events_updated; LISTEN dusk_accounts_updated; LISTEN dusk_leverage_owner; LISTEN dusk_holdings_owner');
    if (stopped || released) { disconnect(); return; }
    // LISTEN succeeds even when a migration has not installed its triggers.
    const triggers = await client.query<{ ready: boolean }>(`SELECT count(*) = 2 AS ready
      FROM pg_trigger WHERE tgenabled IN ('O', 'A') AND
      ((tgname = 'holdings_event_change' AND tgrelid = to_regclass('dusk_ingestion.canonical_events'))
       OR (tgname = 'holdings_order_change' AND tgrelid = to_regclass('dusk_ingestion.order_instruction_observations')))`);
    if (stopped || released) { disconnect(); return; }
    holdingsReady = triggers.rows[0]?.ready === true;
    connection = client;
    // Notifications missed during downtime cannot be replayed.
    clearEventHistoryCache();
    for (const prefix of DUSK_INVALIDATION_PREFIXES) cache.deleteByPrefix(prefix);
    publishDuskReadChange({ kind: 'resync', sourceSlot: 0 });
  } catch (error) { disconnect(); throw error; }
}

function scheduleReconnect(): void {
  if (stopped || reconnect) return;
  reconnect = setTimeout(() => {
    reconnect = undefined;
    starting = connect().catch(() => scheduleReconnect()).finally(() => { starting = undefined; });
  }, 2_000);
  reconnect.unref();
}

export async function startDuskInvalidationListener(): Promise<void> {
  stopped = false;
  if (connection) return;
  if (!starting) starting = connect().catch((error) => { scheduleReconnect(); throw error; }).finally(() => { starting = undefined; });
  await starting;
}

export async function stopDuskInvalidationListener(): Promise<void> {
  stopped = true;
  holdingsNotices.disconnect();
  disconnectLeverageOwners();
  publishDuskReadChange({ kind: 'unavailable', sourceSlot: 0 });
  if (reconnect) clearTimeout(reconnect);
  reconnect = undefined;
  await starting?.catch(() => undefined);
  const client = connection;
  connection = undefined;
  if (client) {
    client.removeAllListeners('error');
    client.removeAllListeners('end');
    client.removeAllListeners('notification');
    client.release(true);
  }
}
