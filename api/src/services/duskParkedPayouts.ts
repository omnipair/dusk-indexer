/**
 * An owner's parked leverage payouts.
 *
 * The outflow breaker never blocks a leverage close or decrease: what the
 * day's payout room cannot pay now is parked in the position
 * (`LeveragePosition.parked_payout`, debt-token atoms before the transfer fee)
 * and withdrawn later by the owner with `withdraw_parked_payout`, which pays
 * what fits. A fully closed position keeps its account until that balance is
 * withdrawn, so it is no longer an open position and needs its own discovery.
 *
 * Discovery comes from the streamed park/withdraw events
 * (`dusk_ingestion.streamed_parked_payouts`). The balance is never summed from
 * events: each candidate account is read at or after the stream's slot and
 * decoded with the pinned IDL, and only an account the program owns, of this
 * owner and market, with a nonzero `parked_payout` is reported.
 */
import { BorshAccountsCoder } from '@coral-xyz/anchor';
import { Connection, PublicKey } from '@solana/web3.js';
import type { Pool, PoolClient } from 'pg';
import pool from '../config/database';
import { DUSK_DEPLOYMENT_COMMITMENT, duskApiConfig, loadPinnedProtocol } from '../config/duskProtocol';
import { readStreamCursor } from './duskHistoryCoverage';
import { duskRawIdl } from './duskMarketSimulation';

const MAX_PARKED_POSITIONS = 100;

export interface ParkedPayout {
  position: string;
  market: string;
  debtAssetMint: string;
  /** Debt-token atoms still parked, before the withdrawal's transfer fee. */
  parkedPayoutRaw: string;
  /** False once the close settled the position: only the parked balance remains. */
  open: boolean;
  lastEvent: string;
  lastSlot: number;
}

export interface ParkedPayouts {
  schemaVersion: 'dusk-parked-payouts.v1';
  owner: string;
  /** The slot the balances were read at, at or after `streamSlot`. */
  sourceSlot: number;
  streamSlot: number;
  positions: ParkedPayout[];
}

type Candidate = { position: string; market: string; debt_asset_mint: string; last_event: string; last_slot: string };
type AccountRead = Pick<Connection, 'getMultipleAccountsInfoAndContext'>;

/** Pure: the reported payouts of decoded candidate accounts. */
export function projectParkedPayouts(owner: string, programId: string, candidates: Candidate[],
  accounts: ({ owner: PublicKey; data: Buffer } | null)[], coder = new BorshAccountsCoder(duskRawIdl())): ParkedPayout[] {
  if (accounts.length !== candidates.length) throw new Error('Parked payout read is incomplete');
  const program = new PublicKey(programId);
  return candidates.flatMap((row, index) => {
    const account = accounts[index];
    // A closed account has paid out everything; nothing is parked.
    if (!account || !account.owner.equals(program)) return [];
    const position = coder.decode('LeveragePosition', account.data) as {
      owner: PublicKey; market: PublicKey; parked_payout: { toString(): string };
      collateral_amount: { toString(): string }; debt_shares: { toString(): string };
    };
    if (!position.owner.equals(new PublicKey(owner)) || position.market.toBase58() !== row.market)
      throw new Error('Parked payout account belongs to another owner or market');
    const parked = BigInt(position.parked_payout.toString());
    if (parked === 0n) return [];
    return [{
      position: row.position, market: row.market, debtAssetMint: row.debt_asset_mint, parkedPayoutRaw: parked.toString(),
      open: BigInt(position.collateral_amount.toString()) > 0n || BigInt(position.debt_shares.toString()) > 0n,
      lastEvent: row.last_event, lastSlot: Number(row.last_slot),
    }];
  });
}

export async function currentParkedPayouts(owner: string, deps: { db?: Pool | PoolClient; rpc?: AccountRead } = {}): Promise<ParkedPayouts> {
  const key = new PublicKey(owner).toBase58();
  const pin = loadPinnedProtocol();
  const db = deps.db ?? pool;
  const stream = await readStreamCursor(db as PoolClient);
  const streamSlot = Number(stream?.throughSlot ?? 0);
  // The view's selection, with the owner filter applied before the per-position
  // latest event (a position's owner never changes), so one owner reads only
  // its own park and withdraw events.
  const rows = await db.query<Candidate>(`SELECT position,market,debt_asset_mint,last_event,last_slot::text FROM (
      SELECT DISTINCT ON (payload->>'position') payload->>'position' AS position,payload->>'market' AS market,
        payload->>'debt_asset_mint' AS debt_asset_mint,event_name AS last_event,slot AS last_slot,
        CASE WHEN event_name='ParkedPayoutWithdrawn' THEN (payload->>'remaining')::numeric END AS last_remaining,
        CASE WHEN event_name='ParkedPayoutWithdrawn' THEN (payload->>'closed')::boolean ELSE false END AS last_closed
      FROM dusk_ingestion.streamed_events
      WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4 AND payload->>'owner'=$5
        AND ((event_name IN ('LeveragePositionClosed','LeveragePositionUpdated') AND COALESCE((payload->>'parked')::numeric,0)>0)
          OR event_name='ParkedPayoutWithdrawn')
      ORDER BY payload->>'position',slot DESC,observation_id DESC) latest
    WHERE NOT last_closed AND COALESCE(last_remaining,1)>0
    ORDER BY last_slot DESC,position LIMIT $6`,
    [pin.cluster, pin.dusk.programId, pin.dusk.idlCanonicalSha256, pin.revision, key, MAX_PARKED_POSITIONS + 1]);
  if (rows.rows.length > MAX_PARKED_POSITIONS) throw Object.assign(new Error('Too many parked positions to read at once'), { status: 503 });
  if (!rows.rows.length) return { schemaVersion: 'dusk-parked-payouts.v1', owner: key, sourceSlot: streamSlot, streamSlot, positions: [] };
  const rpc = deps.rpc ?? new Connection(duskApiConfig().rpcUrl, DUSK_DEPLOYMENT_COMMITMENT);
  const read = await rpc.getMultipleAccountsInfoAndContext(rows.rows.map(row => new PublicKey(row.position)),
    { commitment: DUSK_DEPLOYMENT_COMMITMENT, minContextSlot: streamSlot || undefined });
  if (read.context.slot < streamSlot) throw Object.assign(new Error('Parked payout read is behind the stream'), { status: 503 });
  return {
    schemaVersion: 'dusk-parked-payouts.v1', owner: key, sourceSlot: read.context.slot, streamSlot,
    positions: projectParkedPayouts(key, pin.dusk.programId, rows.rows, read.value as ({ owner: PublicKey; data: Buffer } | null)[]),
  };
}
