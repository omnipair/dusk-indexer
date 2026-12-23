import test from 'node:test';
import assert from 'node:assert/strict';
import { eventClose, orderCloseEvidence } from '../services/duskEventClose';
import type { OrderCloseEvidence } from '../services/duskEventClose';

const owner = '5T3qEhC47mTXrjh4DX8hcp5iFR5DvsY5STRcowFqAqaZ';
const keeper = '2PoEmwBsjAskQYV2Wxc42AhnRyfAfCqQ9fNwuNB1pcgS';
const position = 'GAXLpv3rTdugzqzQn9hBTLJMGa7GX2CfpVL7VDrkyjmx';
const order = '3uyoPDumqsX2vS6G9SEf7QTW4hm9wNQEp2uVam7vwQDY';
const signature = '5vwS2ho2KmjUG94wLdZR7iAa2cCD4sXCGLvvj6S9yUDfbPou8mjthbqtMgyap9uRzuw52dPTiC1T62QXPEmfbKv7';

const closed = (signer: string, path = [2, 12], at = position) => ({
  event_name: 'LeveragePositionClosed',
  signature,
  instruction_path: path,
  payload: { position: at, owner, metadata: { signer, market: 'm', slot: '1' } },
});
const evidence = (kind: string | null, patch: Partial<OrderCloseEvidence> = {}): OrderCloseEvidence => ({
  signature,
  instructionPath: [2, 13],
  position,
  order,
  kind,
  ...patch,
});

test('a keeper close with a stop-loss after_close_order in the same outer instruction is stop_loss', () => {
  assert.deepEqual(eventClose(closed(keeper), [evidence('2')]), {
    reason: 'stop_loss',
    closedBy: keeper,
    signature,
    order: { address: order },
  });
  assert.equal(eventClose(closed(keeper), [evidence('1')])?.reason, 'take_profit');
  // An order kind this API does not know is still a delegated close, never a guess.
  assert.equal(eventClose(closed(keeper), [evidence(null)])?.reason, 'delegated');
});

test('the owner closing their own position is self; a keeper wallet closing its own is self too', () => {
  assert.deepEqual(eventClose(closed(owner)), { reason: 'self', closedBy: owner, signature });
  const own = closed(keeper);
  own.payload.owner = keeper;
  assert.equal(eventClose(own)?.reason, 'self');
});

test('order evidence must match the signature, outer instruction and position', () => {
  assert.equal(eventClose(closed(keeper), [evidence('2', { signature: 'other' })])?.reason, 'delegated');
  assert.equal(eventClose(closed(keeper), [evidence('2', { instructionPath: [3, 1] })])?.reason, 'delegated');
  assert.equal(eventClose(closed(keeper), [evidence('2', { position: 'elsewhere' })])?.reason, 'delegated');
  // Evidence for another position never relabels the owner's own close.
  assert.equal(eventClose(closed(owner), [evidence('2', { position: 'elsewhere' })])?.reason, 'self');
});

test('liquidations name their mechanism, executor and whether the position survived', () => {
  const row = (event_name: string, payload: Record<string, unknown>) => ({
    event_name, signature, instruction_path: [0], payload,
  });
  assert.deepEqual(eventClose(row('LeveragePositionLiquidated', { liquidator: keeper })), {
    reason: 'liquidation', closedBy: keeper, signature, liquidation: { mechanism: 'liquidate', partial: false },
  });
  assert.deepEqual(eventClose(row('FlashLiquidationSettled', { buyer: keeper, position_state: { closed: false } }))?.liquidation,
    { mechanism: 'flash', partial: true });
  assert.deepEqual(eventClose(row('EmergencyLiquidationSettled', { caller: keeper, position_state: { closed: true } }))?.liquidation,
    { mechanism: 'emergency', partial: false });
  assert.deepEqual(eventClose(row('BorrowPositionLiquidated', { liquidator: keeper, closed: false }))?.liquidation,
    { mechanism: 'liquidate', partial: true });
  // A malformed payload gets no close rather than a guessed one.
  assert.equal(eventClose(row('FlashLiquidationSettled', { buyer: keeper })), undefined);
});

test('borrow repays and closing withdrawals carry a close; borrowing and partial withdrawals do not', () => {
  const row = (event_name: string, payload: Record<string, unknown>) => ({
    event_name, signature, instruction_path: [1], payload: { owner, metadata: { signer: owner }, ...payload },
  });
  assert.equal(eventClose(row('MarketDebtUpdated', { debt_delta: '-5000000' }))?.reason, 'self');
  assert.equal(eventClose(row('MarketDebtUpdated', { debt_delta: '5000000' })), undefined);
  assert.equal(eventClose(row('MarketCollateralWithdrawn', { closed: true }))?.reason, 'self');
  assert.equal(eventClose(row('MarketCollateralWithdrawn', { closed: false })), undefined);
  const keeperRepay = row('MarketDebtUpdated', { debt_delta: '-1', metadata: { signer: keeper } });
  assert.deepEqual(eventClose(keeperRepay), { reason: 'delegated', closedBy: keeper, signature });
  assert.equal(eventClose(row('SwapExecuted', {})), undefined);
});

test('close evidence is read only for pages with leverage closes, under the pinned delegate identity', async () => {
  const queries: { text: string; values: unknown[] }[] = [];
  const client = {
    query: async (text: string, values: unknown[]) => {
      queries.push({ text, values });
      return { rows: [{ signature, instruction_path: [2, 13], position, order_address: order, kind: '2' }] };
    },
  } as never;
  assert.deepEqual(await orderCloseEvidence(client, [{ ...closed(owner), event_name: 'SwapExecuted' }]), []);
  assert.equal(queries.length, 0);
  const found = await orderCloseEvidence(client, [closed(keeper), closed(keeper)]);
  assert.deepEqual(found, [evidence('2')]);
  assert.equal(queries.length, 1);
  assert.match(queries[0].text, /instruction_name='after_close_order'/);
  assert.match(queries[0].text, /'create_leverage_order','update_leverage_order'/);
  assert.deepEqual(queries[0].values.at(-1), [signature]);
});
