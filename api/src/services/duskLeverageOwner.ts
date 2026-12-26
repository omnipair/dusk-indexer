import type { LeveragePosition } from '@omnipair/dusk-sdk';
import pool from '../config/database';
import { loadPinnedProtocol } from '../config/duskProtocol';
import { perfMetrics } from '../utils/perfMetrics';
import { cache } from '../utils/cache';
import { captureWithDeadline, displayRuntime } from './duskDisplayState';
import { withDeploymentRead } from './duskDeploymentService';
import { captureOwnerAccounts, displayPublicKey } from './duskOwnerAccounts';
import { readDuskOrders } from './duskOrderCapture';
import {
  foldLeverageCashFlows,
  readLeverageCashFlows,
} from './duskLeverageCashFlows';

async function ownerRevision(owner: string) {
  const pin = loadPinnedProtocol();
  const result = await pool.query<{
    program_id: string;
    revision: string;
    source_slot: string;
  }>(
    `
    SELECT program_id,revision::text,source_slot::text FROM dusk_ingestion.leverage_owner_revisions
    WHERE cluster=$1 AND protocol_revision=$2 AND owner_address=$3
    AND ((program_id=$4 AND idl_hash=$5) OR (program_id=$6 AND idl_hash=$7))`,
    [
      pin.cluster,
      pin.revision,
      owner,
      pin.dusk.programId,
      pin.dusk.idlCanonicalSha256,
      pin.leverageDelegate.programId,
      pin.leverageDelegate.idlCanonicalSha256,
    ],
  );
  return {
    revision: [pin.dusk, pin.leverageDelegate]
      .map(
        (program) =>
          result.rows.find((row) => row.program_id === program.programId)
            ?.revision ?? '0',
      )
      .join('.'),
    slot: Math.max(0, ...result.rows.map((row) => Number(row.source_slot))),
  };
}

/** The pinned IDL's lifecycle events omit PDA seeds and some stored terms.
 * Capture those bytes at bootstrap or an owner change. Market ticks never enter here. */
export async function currentLeverageOwner(address: string) {
  const owner = displayPublicKey(address);
  return withDeploymentRead(async (deployment) => {
    const version = await ownerRevision(owner);
    const key = `dusk:leverage-owner:${deployment.deploymentIdentitySha256}:${owner}:${version.revision}`;
    const capture = await cache.getOrSet(key, 0, () =>
      perfMetrics.measure('leverage.owner.capture', () =>
        captureWithDeadline(async (signal) => {
          const { dusk, boundary } = await displayRuntime();
          const expected = {
            ...deployment,
            sourceSlot: Math.max(version.slot, deployment.sourceSlot),
          };
          const [accounts, orders] = await Promise.all([
            perfMetrics.measure('leverage.owner.inventory', () =>
              captureOwnerAccounts(
                dusk,
                { owner, kind: 'leverage' },
                expected,
                signal,
              ),
            ),
            perfMetrics.measure('leverage.owner.orders', () =>
              readDuskOrders({
                dusk,
                boundary,
                owner,
                deployment: expected,
                signal,
                kinds: ['leverageOrder', 'leverageEntryOrder'],
              }),
            ),
          ]);
          const inventory = new Map(
            accounts.accounts.map((row) => [row.address, row.data]),
          );
          for (const row of orders.exit) {
            const bytes = inventory.get(row.account.position.toBase58());
            if (row.raw.position?.toString('base64') !== bytes)
              throw Object.assign(
                new Error(
                  'Leverage exit order position changed during capture',
                ),
                { status: 503 },
              );
          }
          if (
            orders.slot < expected.sourceSlot ||
            [...orders.entry, ...orders.exit].some(
              (row) => row.slot < expected.sourceSlot,
            )
          )
            throw Object.assign(
              new Error('Leverage orders are behind the owner revision'),
              { status: 503 },
            );
          const positions = accounts.accounts.flatMap((row) => {
            const p = dusk.program.coder.accounts.decode<LeveragePosition>(
              'leveragePosition',
              Buffer.from(row.data, 'base64'),
            );
            return p.collateralAmount.isZero()
              ? []
              : [
                  {
                    address: row.address,
                    market: p.market.toBase58(),
                    openedSlot: Number(p.openedSlot.toString()),
                    marginRaw: p.marginAmount.toString(),
                    collateralRaw: p.collateralAmount.toString(),
                    debtShares: p.debtShares.toString(),
                    principalRaw: p.debtPrincipal.toString(),
                    parkedRaw: p.parkedPayout.toString(),
                  },
                ];
          });
          const cashFlows = await perfMetrics
            .measure('leverage.owner.cash-flows', () =>
              readLeverageCashFlows(owner, positions, expected.sourceSlot),
            )
            .catch(() =>
              positions.map((position) =>
                foldLeverageCashFlows(owner, position, [], accounts.sourceSlot),
              ),
            );
          const encode = (rows: typeof orders.entry | typeof orders.exit) =>
            rows.map((row) => ({
              address: row.address,
              account: row.raw.account.toString('base64'),
              market: row.raw.market.toString('base64'),
              position: row.raw.position?.toString('base64') ?? null,
              unixTimestamp: row.unixTimestamp.toString(),
              slot: row.slot,
              exitMark: null,
              entryMark: null,
              trigger: null,
            }));
          const sourceSlot = Math.max(
            accounts.sourceSlot,
            orders.slot,
            ...cashFlows.map((row) => row.sourceSlot),
          );
          return {
            sourceSlot,
            data: {
              schemaVersion: 'dusk-leverage-owner.v1',
              owner,
              revision: version.revision,
              accounts,
              orders: {
                owner,
                slot: orders.slot,
                exit: encode(orders.exit),
                entry: encode(orders.entry),
                hlp: [],
              },
              observedAt: accounts.observedAt,
              sourceSlot,
              cashFlows,
            },
          };
        }),
      ),
    );
    if ((await ownerRevision(owner)).revision !== version.revision)
      throw Object.assign(new Error('Leverage owner changed during capture'), {
        status: 503,
      });
    return capture;
  });
}
