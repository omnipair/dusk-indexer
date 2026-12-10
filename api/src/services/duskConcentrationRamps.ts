/**
 * Concentration-ramp history for one market, newest first.
 *
 * Each ramp comes from a streamed `ConcentrationRampScheduled` event, which
 * `execute_operator_change` emits after a proposal with a `Concentration`
 * update executes. Since DUSK-002 the market's `concentration_ramp.start` and
 * `start_slot` follow the shape applied so far, so the event is the only record
 * of the shape a ramp started from. Completion is not an event: the live market
 * payload's `concentrationRamp.active` says whether the latest ramp still runs,
 * and a ramp held back by a guard can finish after `endSlot`.
 *
 * The event exists from candidate `next-2026-12-02-concentration-ramp`. Rows are
 * read under the active identity only, so the history is empty until a revision
 * carrying the event is pinned, and it starts at that revision.
 */

import { PublicKey } from '@solana/web3.js';
import type { Pool, PoolClient } from 'pg';

import pool from '../config/database';
import { loadPinnedProtocol } from '../config/duskProtocol';
import { readStreamCursor } from './duskHistoryCoverage';

const U64_MAX = (1n << 64n) - 1n;

export interface ConcentratedCurveShape {
  peakAmplificationNad: string;
  coreHalfWidthBps: number;
  fadeWidthBps: number;
}

export interface ConcentrationRamp {
  /** The operator proposal; `OperatorChangeAnnounced`/`OperatorChangeResolved` name it. */
  proposal: string;
  /** The shape applied when the ramp was scheduled. */
  start: ConcentratedCurveShape;
  target: ConcentratedCurveShape;
  startSlot: string;
  /** The scheduled end. A ramp held back by a guard can finish later. */
  endSlot: string;
  /** Block time of the scheduling transaction (arrival time when the RPC had none). */
  scheduledAt: string | null;
  signature: string;
}

export interface ConcentrationRampHistory {
  market: string;
  ramps: ConcentrationRamp[];
}

/** One `streamed_concentration_ramps` row as node-postgres returns it. */
export interface ConcentrationRampRow {
  proposal: string;
  start_peak_amplification_nad: string;
  start_core_half_width_bps: number;
  start_fade_width_bps: number;
  target_peak_amplification_nad: string;
  target_core_half_width_bps: number;
  target_fade_width_bps: number;
  start_slot: string;
  end_slot: string;
  slot: string;
  scheduled_at: Date | null;
  signature: string;
}

function invalid(label: string): Error {
  return new Error(`Invalid concentration ramp ${label}`);
}

function u64(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(value) || BigInt(value) > U64_MAX) throw invalid(label);
  return value;
}

function bps(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffff) throw invalid(label);
  return value;
}

function pubkey(value: unknown, label: string): string {
  try {
    if (typeof value === 'string' && new PublicKey(value).toBase58() === value) return value;
  } catch {
    // Rejected below.
  }
  throw invalid(label);
}

/** A canonical base58 market address, or a 400. */
export function concentrationRampMarket(value: unknown): string {
  try {
    return pubkey(value, 'market');
  } catch {
    throw Object.assign(new Error('Invalid concentration ramp market'), { status: 400 });
  }
}

/** Integers wider than 2^53 stay decimal strings; bps are u16 numbers. */
export function concentrationRamp(row: ConcentrationRampRow): ConcentrationRamp {
  const shape = (side: 'start' | 'target'): ConcentratedCurveShape => ({
    peakAmplificationNad: u64(row[`${side}_peak_amplification_nad`], `${side} peak amplification`),
    coreHalfWidthBps: bps(row[`${side}_core_half_width_bps`], `${side} core half width`),
    fadeWidthBps: bps(row[`${side}_fade_width_bps`], `${side} fade width`),
  });
  const startSlot = u64(row.start_slot, 'start slot'), endSlot = u64(row.end_slot, 'end slot');
  if (BigInt(endSlot) < BigInt(startSlot)) throw invalid('schedule');
  if (row.scheduled_at !== null && !(row.scheduled_at instanceof Date && Number.isFinite(row.scheduled_at.getTime())))
    throw invalid('time');
  if (typeof row.signature !== 'string' || !row.signature) throw invalid('signature');
  return {
    proposal: pubkey(row.proposal, 'proposal'),
    start: shape('start'),
    target: shape('target'),
    startSlot,
    endSlot,
    scheduledAt: row.scheduled_at === null ? null : row.scheduled_at.toISOString(),
    signature: row.signature,
  };
}

/** Every ramp scheduled for `market` under the active identity, newest first
 * in stream order. The stream cursor is read last and covers them. */
export async function listConcentrationRamps(
  market: string,
  client: Pool | PoolClient = pool,
): Promise<{ data: ConcentrationRampHistory; sourceSlot: number }> {
  const pin = loadPinnedProtocol();
  const result = await client.query<ConcentrationRampRow>(
    `SELECT proposal,start_peak_amplification_nad::text,start_core_half_width_bps,start_fade_width_bps,
      target_peak_amplification_nad::text,target_core_half_width_bps,target_fade_width_bps,
      start_slot::text,end_slot::text,slot::text,scheduled_at,signature
    FROM dusk_ingestion.streamed_concentration_ramps
    WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4 AND market=$5
    ORDER BY slot DESC,observation_id DESC`,
    [pin.cluster, pin.dusk.programId, pin.dusk.idlCanonicalSha256, pin.revision, market],
  );
  const stream = await readStreamCursor(client);
  if (!stream) throw Object.assign(new Error('The Dusk stream has not started'), { status: 503 });
  const sourceSlot = Math.max(Number(stream.throughSlot), ...result.rows.map((row) => Number(row.slot)));
  if (!Number.isSafeInteger(sourceSlot) || sourceSlot < 0) throw new Error('Invalid concentration ramp source slot');
  return { data: { market, ramps: result.rows.map(concentrationRamp) }, sourceSlot };
}
