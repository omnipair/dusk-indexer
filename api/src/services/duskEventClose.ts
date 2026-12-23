import type { PoolClient } from 'pg';
import { loadPinnedProtocol } from '../config/duskProtocol';
import { timedClientQuery } from '../utils/dbQuery';

/** How a position left the book (or how a borrow was repaid), from the
 * closing event and the delegate instructions of the same transaction.
 * A signer alone never names a keeper order: a keeper wallet can also close
 * its own position, and only a delegate `after_close_order` in the same outer
 * instruction marks a take-profit or stop-loss execution. */
export type DuskCloseReason = 'self' | 'take_profit' | 'stop_loss' | 'liquidation' | 'delegated';

export interface DuskEventClose {
  reason: DuskCloseReason;
  /** The signer (or liquidator, buyer, caller) that executed the close. */
  closedBy: string;
  signature: string;
  /** The delegate order a keeper executed, for take-profit and stop-loss. */
  order?: { address: string };
  liquidation?: { mechanism: 'liquidate' | 'flash' | 'emergency'; partial: boolean };
}

/** A delegate `after_close_order` observed in the same transaction, with the
 * kind from the order's latest create or update before that close. */
export interface OrderCloseEvidence {
  signature: string;
  instructionPath: number[];
  position: string | null;
  order: string;
  kind: string | null;
}

type Row = {
  event_name: string;
  signature: string;
  instruction_path: number[];
  payload: Record<string, unknown>;
};

const LEVERAGE_ORDER_KINDS: Record<string, DuskCloseReason> = {
  '1': 'take_profit',
  '2': 'stop_loss',
};

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function negative(value: unknown): boolean {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  try {
    return BigInt(value) < 0n;
  } catch {
    return false;
  }
}

/** The owner's own action, or a delegated one with no keeper-order evidence. */
function ownerOrDelegated(signer: string, owner: string | null): DuskCloseReason {
  return owner !== null && signer === owner ? 'self' : 'delegated';
}

export function eventClose(row: Row, evidence: readonly OrderCloseEvidence[] = []): DuskEventClose | undefined {
  const p = row.payload;
  const signature = row.signature;
  const signer = text(object(p.metadata).signer);
  const liquidation = (
    closedBy: string | null,
    mechanism: 'liquidate' | 'flash' | 'emergency',
    closed: unknown,
  ): DuskEventClose | undefined =>
    closedBy && typeof closed === 'boolean'
      ? { reason: 'liquidation', closedBy, signature, liquidation: { mechanism, partial: !closed } }
      : undefined;
  switch (row.event_name) {
    case 'LeveragePositionClosed': {
      if (!signer) return undefined;
      const position = text(p.position);
      const top = row.instruction_path[0];
      const order = evidence.find(
        (e) => e.signature === signature && e.instructionPath[0] === top && e.position === position,
      );
      if (order)
        return {
          reason: (order.kind && LEVERAGE_ORDER_KINDS[order.kind]) || 'delegated',
          closedBy: signer,
          signature,
          order: { address: order.order },
        };
      return { reason: ownerOrDelegated(signer, text(p.owner)), closedBy: signer, signature };
    }
    case 'LeveragePositionLiquidated':
      // The liquidate instruction always settles the whole leveraged position.
      return liquidation(text(p.liquidator), 'liquidate', true);
    case 'FlashLiquidationSettled':
      return liquidation(text(p.buyer), 'flash', object(p.position_state).closed);
    case 'EmergencyLiquidationSettled':
      return liquidation(text(p.caller), 'emergency', object(p.position_state).closed);
    case 'BorrowPositionLiquidated':
      return liquidation(text(p.liquidator), 'liquidate', p.closed);
    case 'MarketDebtUpdated':
      // Only a repayment (a debt decrease) is a close-or-repay receipt.
      return signer && negative(p.debt_delta)
        ? { reason: ownerOrDelegated(signer, text(p.owner)), closedBy: signer, signature }
        : undefined;
    case 'MarketCollateralWithdrawn':
      return signer && p.closed === true
        ? { reason: ownerOrDelegated(signer, text(p.owner)), closedBy: signer, signature }
        : undefined;
    default:
      return undefined;
  }
}

/** Delegate close evidence for the page's leverage closes, read in the
 * caller's repeatable-read transaction under the pinned delegate identity. */
export async function orderCloseEvidence(
  client: PoolClient,
  rows: readonly Row[],
): Promise<OrderCloseEvidence[]> {
  const signatures = [
    ...new Set(rows.filter((row) => row.event_name === 'LeveragePositionClosed').map((row) => row.signature)),
  ];
  if (!signatures.length) return [];
  const pin = loadPinnedProtocol();
  const result = await timedClientQuery<{
    signature: string;
    instruction_path: number[];
    position: string | null;
    order_address: string;
    kind: string | null;
  }>(
    client,
    'dusk.history.events.close-evidence',
    `SELECT a.signature,a.instruction_path,a.payload->'accounts'->'named'->>'leverage_position' AS position,
        a.order_address,k.kind
      FROM dusk_ingestion.order_instruction_observations a
      LEFT JOIN LATERAL (SELECT c.payload->'arguments'->'args'->>'kind' AS kind
        FROM dusk_ingestion.order_instruction_observations c
        WHERE (c.cluster,c.program_id,c.idl_hash,c.protocol_revision,c.order_address)
            =(a.cluster,a.program_id,a.idl_hash,a.protocol_revision,a.order_address)
          AND c.instruction_name IN ('create_leverage_order','update_leverage_order')
          AND (c.slot,c.instruction_path)<(a.slot,a.instruction_path)
        ORDER BY c.slot DESC,c.instruction_path DESC LIMIT 1) k ON true
      WHERE a.cluster=$1 AND a.program_id=$2 AND a.idl_hash=$3 AND a.protocol_revision=$4
        AND a.instruction_name='after_close_order' AND a.signature=ANY($5::text[])`,
    [pin.cluster, pin.leverageDelegate.programId, pin.leverageDelegate.idlCanonicalSha256, pin.revision, signatures],
  );
  return result.rows.map((row) => ({
    signature: row.signature,
    instructionPath: row.instruction_path,
    position: row.position,
    order: row.order_address,
    kind: row.kind,
  }));
}
