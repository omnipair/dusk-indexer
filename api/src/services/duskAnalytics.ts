import type { PoolClient } from 'pg';
import pool, { LISTENER_SESSIONS } from '../config/database';
import { timedClientQuery } from '../utils/dbQuery';

// Reserve pool space for listeners, status and ordinary API traffic. A slow
// history read must not queue an unlimited number of database transactions.
// At most half of what the listeners leave (8 with the default 20), so a
// smaller pool set with DUSK_DB_POOL_MAX still leaves room for the rest.
const maxConcurrent = Math.max(1, Math.min(8, Math.floor(((pool.options.max ?? 20) - LISTENER_SESSIONS) / 2)));
let active = 0;

export async function analyticsRead<T>(read: (client: PoolClient) => Promise<T>): Promise<T> {
  if (active >= maxConcurrent) {
    throw Object.assign(new Error('Analytics busy, retry shortly'), { status: 429, retryAfter: 1 });
  }
  active++;
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await read(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  } finally { active--; }
}

// Migration 042 advances the revision whenever any input to the snapshot
// view changes, including a late backfill or a replaced canonical pointer.
// Always read it in the transaction that will consume the cached rows.
export async function snapshotVersion(client: PoolClient, identity: string[]) {
  const { rows } = await timedClientQuery<{ revision: string; token: string; conflicted: boolean }>(client,'analytics.version',
    `SELECT revision::text,last_statement::text AS token,conflicted
     FROM dusk_ingestion.event_history_state
     WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4`,identity);
  if (!rows.length || rows[0].conflicted) return undefined;
  return JSON.stringify([identity,rows[0].revision,rows[0].token]);
}
