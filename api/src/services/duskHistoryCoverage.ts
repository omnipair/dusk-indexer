import { Pool, PoolClient } from 'pg';
import pool from '../config/database';
import { loadPinnedProtocol } from '../config/duskProtocol';

/** The daemon's stream, `persist::STREAM_NAME`. */
export const DUSK_STREAM_NAME = 'helius-atlas-ws';

export interface StreamCursor {
  /** At least every slot the stream has written. */
  throughSlot: string;
  /** Every transaction that arrived before this is written. */
  time: Date;
  /** When this database registered the release: ingestion began here. */
  startedAt: Date;
}

interface StreamObservation {
  through_slot: string | null;
  first_slot: string;
  updated_at: Date;
  registered_at: Date;
}

async function queryObservation(client: Pool | PoolClient): Promise<StreamObservation | undefined> {
  const pin = loadPinnedProtocol();
  const result = await client.query<StreamObservation>(
    `SELECT c.last_observed_slot::text AS through_slot,d.first_slot::text AS first_slot,c.updated_at,d.registered_at
    FROM dusk_ingestion.ingestion_cursors c JOIN dusk_ingestion.deployment_intervals d USING(cluster,protocol_revision)
    WHERE c.cluster=$1 AND c.program_id=$2 AND c.idl_hash=$3 AND c.protocol_revision=$4 AND c.stream_name=$5`,
    [pin.cluster,pin.dusk.programId,pin.dusk.idlCanonicalSha256,pin.revision,DUSK_STREAM_NAME]);
  return result.rows[0];
}

let scheduledObservation: Promise<StreamObservation | undefined> | undefined;
function readObservation(client: Pool | PoolClient) {
  if (client !== pool) return queryObservation(client);
  // Batch callers waiting to dispatch the same query. A later freshness check
  // always starts a new read once the previous SQL statement has been sent.
  if (!scheduledObservation) {
    scheduledObservation = new Promise<void>(resolve => setImmediate(resolve)).then(() => {
      scheduledObservation = undefined;
      return queryObservation(pool);
    });
  }
  return scheduledObservation;
}

/** The stream's cursor. Its time advances only after a transaction's writes or
 * on a heartbeat while the WebSocket delivers verified Clock updates. The
 * daemon reads back what it missed across a restart or a dropped connection
 * once the stream delivers again, so coverage can briefly trail the cursor's
 * time while that catch-up runs.
 */
export async function readStreamCursor(client: Pool | PoolClient): Promise<StreamCursor | null> {
  const row = await readObservation(client);
  if (!row) return null;
  // The daemon's clock is not this host's. A claim later than now is only
  // skew, and a narrower claim stays true.
  const time = Math.min(row.updated_at.getTime(),Date.now());
  return { throughSlot: row.through_slot ?? String(loadPinnedProtocol().historyFirstSlot),time: new Date(time),
    startedAt: new Date(Math.min(row.registered_at.getTime(),time)) };
}

/** The stream's slot and time for the active release, for the deployment
 * envelope. Before the first transaction the slot is the release's first. */
export async function readStreamedDeployment(): Promise<{ slot: number; updatedAt: Date } | null> {
  const row = await readObservation(pool);
  if (!row) return null;
  const slot = Number(row.through_slot ?? row.first_slot);
  if (!Number.isSafeInteger(slot) || slot<0) throw new Error('Invalid Dusk stream slot');
  return { slot,updatedAt: row.updated_at };
}

export interface HistoryScan {
  basis: 'confirmed-stream.v1';
  firstSlot: string;
  throughSlot: string;
  /** For the stream basis, `StreamCursor.startedAt`. */
  releaseBlockTime: string;
  throughBlockTime: string;
  completedAt: string;
}

/** Activity coverage is the stream's cursor, from the release's registration
 * to the cursor's time.
 */
export async function readHistoryScan(client: Pool | PoolClient): Promise<HistoryScan | null> {
  const cursor = await readStreamCursor(client);
  if (!cursor) return null;
  return { basis: 'confirmed-stream.v1',firstSlot: String(loadPinnedProtocol().historyFirstSlot),throughSlot: cursor.throughSlot,
    releaseBlockTime: cursor.startedAt.toISOString(),throughBlockTime: cursor.time.toISOString(),completedAt: cursor.time.toISOString() };
}

/** Whole wall-clock ranges must lie strictly inside the covered interval.
 * Open-ended/all-time requests may predate this IDL and are never complete.
 * The upper millisecond is excluded because a later arrival may share it.
 */
export function historyScanCovers(scan: HistoryScan | null,since: string | undefined,until: string): boolean {
  return Boolean(scan && since && Date.parse(since)>Date.parse(scan.releaseBlockTime)
    && Date.parse(until)<Date.parse(scan.throughBlockTime));
}


/** Creation observed inside this stream proves that the market had no earlier
 * activity, even when a trailing day begins before the release was registered. */
export function marketCreationCovers(scan: HistoryScan | null,creation: { createdAt: string; createdSlot: string } | undefined,until: string): boolean {
  if (!scan || !creation) return false;
  const slot = Number(creation.createdSlot),at = Date.parse(creation.createdAt),end = Date.parse(until);
  return Number.isSafeInteger(slot) && slot>=Number(scan.firstSlot) && slot<=Number(scan.throughSlot)
    && Number.isFinite(at) && at>Date.parse(scan.releaseBlockTime) && at<=end
    && end<Date.parse(scan.throughBlockTime);
}
