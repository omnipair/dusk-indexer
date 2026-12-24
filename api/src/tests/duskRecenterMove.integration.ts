/** Disposable PostgreSQL only: every event fixture rolls back. Without one the
 * test is skipped; CI runs it with the other rollback-only integrations. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { PoolClient } from 'pg';
import pool from '../config/database';
import { readLastFundedRecenter } from '../services/duskRecenterMove';
import { fixtureMarket, key, streamedEvent, streamedIdentity } from './duskStreamedFixtures';

const skip = process.env.DUSK_ALLOW_DISPOSABLE_DB_TESTS === 'true' && process.env.DATABASE_URL
  ? false : 'Set DUSK_ALLOW_DISPOSABLE_DB_TESTS=true and a disposable DATABASE_URL';
after(() => pool.end());

async function transaction(work: (client: PoolClient) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO dusk_ingestion.protocol_identities(cluster,program_id,idl_hash,protocol_revision)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,streamedIdentity);
    await work(client);
  } finally { await client.query('ROLLBACK'); client.release(); }
}

test('the last funded move is the swap the reserve has been filling since',{ skip },() => transaction(async client => {
  const market = fixtureMarket.market;
  const swap = (slot: number,side: 0 | 1,kept: string,of = market) => streamedEvent(client,'SwapExecuted',
    { market: of,fee_asset_side: side,retained_fee: kept },slot,new Date(Date.UTC(2026,11,24,0,0,slot-900_500_000)).toISOString());
  await swap(900_500_001,1,'400');
  await swap(900_500_002,0,'70');
  // The move: it deployed everything above, then kept its own surcharge.
  await swap(900_500_010,1,'25');
  await swap(900_500_011,0,'0');
  await swap(900_500_012,0,'6');
  await swap(900_500_013,1,'9007199254740993');
  await swap(900_500_014,1,'999',key(240));
  const at = (baseRaw: string,quoteRaw: string,of = market,slot = 900_500_100) => readLastFundedRecenter(of,{ baseRaw,quoteRaw },slot,client);
  const move = { slot: 900_500_010,at: '2026-12-24T00:00:10.000Z' };

  assert.deepEqual(await at('6','9007199254741018'),move);
  // Swaps after the read's slot are not in its reserve.
  assert.deepEqual(await at('6','25',market,900_500_012),move);
  // The stream dropped a swap: its share of the reserve is missing, up to one percent.
  assert.deepEqual(await at('6','9098181065394967'),move);
  // More than that, on either side, is a stream catching up or a reserve filled another way: unknown, not a guess.
  assert.equal(await at('6','9098181065395000'),null);
  assert.equal(await at('7','9007199254741018'),null);
  // A reserve nothing has emptied since the first swap has never funded a move.
  assert.equal(await at('76','9007199254741418'),null);
  assert.equal(await at('0','999',key(240)),null);
  assert.equal(await at('0','0'),null);
}));
