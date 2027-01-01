import type { Pool } from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import pool from '../config/database';

/** A refresh reserves its row until this database timestamp. If the worker
 * disappears another replica can take over. A late worker may only publish
 * against the exact reservation it acquired. */
const DEFAULT_CAPTURE_LEASE_MS = 20_000;

export async function sharedDuskSnapshot<T>(
  options: {
    key: string;
    identity: string;
    intervalMs: number;
    leaseMs?: number;
    waitForRefresh?: { timeoutMs: number; usable(payload: T): boolean };
    compute(): Promise<T>;
  },
  database: Pick<Pool, 'query'> = pool,
): Promise<T | null> {
  const { key, identity, intervalMs, leaseMs = DEFAULT_CAPTURE_LEASE_MS } = options;
  if (
    !/^[0-9a-f]{64}$/.test(identity) ||
    key.length > 512 ||
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < 1000 ||
    intervalMs > 60_000 ||
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < 1000 ||
    leaseMs > 60_000 ||
    (options.waitForRefresh && (!Number.isSafeInteger(options.waitForRefresh.timeoutMs) ||
      options.waitForRefresh.timeoutMs < 1 || options.waitForRefresh.timeoutMs > leaseMs))
  )
    throw new Error('Invalid shared snapshot selection');

  // Keep the existing advisory key for rolling deployments. It is held only
  // for the claim statement. A legacy worker sees refresh_after in the future.
  // The UNION returns the immutable prior payload to concurrent readers.
  const read = await database.query<{ lease: string | null; payload: T | null }>(
    `WITH current AS (
       SELECT payload, refresh_after > statement_timestamp() AS fresh
       FROM dusk_ingestion.live_snapshots
       WHERE snapshot_key=$1 AND deployment_identity_sha256=$2
     ), claim AS (
       INSERT INTO dusk_ingestion.live_snapshots AS s
         (snapshot_key, deployment_identity_sha256, refresh_after)
       SELECT $1, $2, clock_timestamp() + $3 * interval '1 millisecond'
       WHERE NOT EXISTS (SELECT 1 FROM current WHERE fresh)
         AND pg_try_advisory_xact_lock(hashtextextended($4,0))
       ON CONFLICT (snapshot_key) DO UPDATE
         SET deployment_identity_sha256=EXCLUDED.deployment_identity_sha256,
             payload=CASE WHEN s.deployment_identity_sha256=$2 THEN s.payload END,
             refresh_after=EXCLUDED.refresh_after, updated_at=clock_timestamp()
         WHERE s.deployment_identity_sha256<>$2 OR s.refresh_after<=clock_timestamp()
       RETURNING refresh_after::text AS lease
     )
     SELECT lease, NULL::jsonb AS payload FROM claim
     UNION ALL
     SELECT NULL, payload FROM current WHERE NOT EXISTS (SELECT 1 FROM claim)`,
    [key, identity, leaseMs, `live-snapshot:${identity}:${key}`],
  );
  const row = read.rows[0];
  if (!row?.lease) {
    const wait = options.waitForRefresh;
    const previous = row?.payload ?? null;
    if (!wait || (previous !== null && wait.usable(previous))) return previous;

    // A different replica can own the first capture during a rollout. Only
    // observe its publication. Never claim again or hold a connection asleep.
    // A completed or failed capture sets refresh_after to at most intervalMs
    // from now, so a cooldown cannot keep readers waiting for a failed writer.
    const deadline = performance.now() + wait.timeoutMs;
    for (let pause = 100; performance.now() < deadline; pause = Math.min(pause * 2, 500)) {
      await delay(Math.min(pause, deadline - performance.now()));
      const latest = await database.query<{ payload: T | null; refreshing: boolean }>(
        `SELECT payload,refresh_after > clock_timestamp() + $3 * interval '1 millisecond' AS refreshing
         FROM dusk_ingestion.live_snapshots WHERE snapshot_key=$1 AND deployment_identity_sha256=$2`,
        [key, identity, intervalMs],
      );
      const next = latest.rows[0];
      if (next?.payload != null && wait.usable(next.payload)) return next.payload;
      if (!next?.refreshing) break;
    }
    return null;
  }

  // No connection is checked out while the capture reads PostgreSQL or RPC.
  let payload: T;
  try {
    payload = await options.compute();
  } catch (error) {
    await database.query(
      `UPDATE dusk_ingestion.live_snapshots
       SET refresh_after=clock_timestamp()+$4*interval '1 millisecond', updated_at=clock_timestamp()
       WHERE snapshot_key=$1 AND deployment_identity_sha256=$2 AND refresh_after=$3::timestamptz
         AND refresh_after>clock_timestamp()`,
      [key, identity, row.lease, intervalMs],
    );
    throw error;
  }
  const published = await database.query(
    `UPDATE dusk_ingestion.live_snapshots
     SET payload=$5::jsonb, refresh_after=clock_timestamp()+$4*interval '1 millisecond', updated_at=clock_timestamp()
     WHERE snapshot_key=$1 AND deployment_identity_sha256=$2 AND refresh_after=$3::timestamptz
       AND refresh_after>clock_timestamp()`,
    [key, identity, row.lease, intervalMs, JSON.stringify(payload)],
  );
  if (published.rowCount) return payload;
  // The lease expired or another writer won. Never return our superseded capture.
  const latest = await database.query<{ payload: T | null }>(
    'SELECT payload FROM dusk_ingestion.live_snapshots WHERE snapshot_key=$1 AND deployment_identity_sha256=$2',
    [key, identity],
  );
  return latest.rows[0]?.payload ?? null;
}
