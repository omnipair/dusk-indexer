/**
 * When a concentrated market's center last moved, from its streamed swaps.
 *
 * The Market account does not record it: `last_adjustment_slot` is written by
 * every controller decision, refused ones included. The protected reserve
 * does: a funded move deploys all of it, and it fills again only from the
 * surcharge swaps keep (`retained_fee`), the moving swap's own first. So the
 * last move is the oldest swap from which the kept surcharge still fits in
 * what the reserve held at the read's slot, on both sides.
 *
 * The stream can drop a swap, so the sum may fall short of the reserve by up
 * to one percent a side; the move is then dated to within the few swaps that
 * shortfall covers. A larger one is unknown, never estimated: a stream still
 * catching up, a single-sided deposit's premium paid into the reserve, or a
 * reserve no move has emptied yet.
 */
import type { Pool, PoolClient } from 'pg';
import pool from '../config/database';
import { loadPinnedProtocol } from '../config/duskProtocol';

export interface RecenterMove { slot: number; at: string }

/** Newest surcharge-keeping swaps one lookup folds over. */
const SWAPS = 5_000;

export async function readLastFundedRecenter(market: string, reserve: { baseRaw: string; quoteRaw: string }, sourceSlot: number,
  client: Pool | PoolClient = pool): Promise<RecenterMove | null> {
  if (reserve.baseRaw === '0' && reserve.quoteRaw === '0') return null;
  const pin = loadPinnedProtocol();
  // Sums only grow with age, so the rows that fit are the newest ones and the oldest of them is the move.
  // `earlier`: an older swap kept surcharge too, so the reserve was emptied in between.
  const result = await client.query<{ slot: string; time: Date; dated: boolean }>(
    `SELECT slot::text,time,earlier AND ($6::numeric-base)*100<=$6::numeric AND ($7::numeric-quote)*100<=$7::numeric AS dated FROM (
      SELECT slot,observation_id,time,
        SUM(CASE WHEN side='0' THEN kept ELSE 0 END) OVER newest_first AS base,
        SUM(CASE WHEN side='1' THEN kept ELSE 0 END) OVER newest_first AS quote,
        LEAD(slot) OVER newest_first IS NOT NULL AS earlier
      FROM (
        SELECT slot,observation_id,time,payload->>'fee_asset_side' AS side,(payload->>'retained_fee')::numeric AS kept
        FROM dusk_ingestion.streamed_events
        WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4
          AND event_name='SwapExecuted' AND payload->>'market'=$5 AND payload->>'retained_fee'<>'0' AND slot<=$8
        ORDER BY slot DESC,observation_id DESC LIMIT ${SWAPS}
      ) swaps
      WINDOW newest_first AS (ORDER BY slot DESC,observation_id DESC)
    ) totals WHERE base<=$6::numeric AND quote<=$7::numeric
    ORDER BY slot ASC,observation_id ASC LIMIT 1`,
    [pin.cluster, pin.dusk.programId, pin.dusk.idlCanonicalSha256, pin.revision, market, reserve.baseRaw, reserve.quoteRaw, sourceSlot],
  );
  const row = result.rows[0];
  const slot = Number(row?.slot);
  if (!row?.dated || !Number.isSafeInteger(slot) || !(row.time instanceof Date) || !Number.isFinite(row.time.getTime())) return null;
  return { slot, at: row.time.toISOString() };
}
