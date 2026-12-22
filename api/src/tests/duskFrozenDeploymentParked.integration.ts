/** Disposable PostgreSQL only: every fixture rolls back. Migration 066. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { PoolClient } from 'pg';
import pool from '../config/database';
import { fixtureMarket, key, streamedEvent, streamedIdentity } from './duskStreamedFixtures';
import { currentParkedPayouts } from '../services/duskParkedPayouts';

if (process.env.DUSK_ALLOW_DISPOSABLE_DB_TESTS !== 'true' || !process.env.DATABASE_URL)
  throw new Error('Set DUSK_ALLOW_DISPOSABLE_DB_TESTS=true and a disposable DATABASE_URL');
after(() => pool.end());
const { market } = fixtureMarket, owner = key(301);

async function transaction(work: (client: PoolClient) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO dusk_ingestion.protocol_identities(cluster,program_id,idl_hash,protocol_revision)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, streamedIdentity);
    await work(client);
  } finally { await client.query('ROLLBACK'); client.release(); }
}
const parked = async (client: PoolClient) => (await client.query(
  `SELECT position,last_event,last_remaining::text FROM dusk_ingestion.streamed_parked_payouts
   WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4 AND owner=$5 ORDER BY position`,
  [...streamedIdentity, owner])).rows;

test('a parked payout stays discoverable after its close until a withdrawal leaves nothing', () => transaction(async client => {
  const closed = key(302), decreased = key(303), clean = key(304);
  const base = (position: string) => ({ market, position, owner, debt_asset_mint: key(206), collateral_asset_mint: key(207) });
  await streamedEvent(client, 'LeveragePositionClosed', { ...base(closed), parked: '250', residual: '0' });
  await streamedEvent(client, 'LeveragePositionUpdated', { ...base(decreased), parked: '5', owner_credit: '10' });
  await streamedEvent(client, 'LeveragePositionUpdated', { ...base(clean), parked: '0', owner_credit: '10' });
  assert.deepEqual((await parked(client)).map(row => [row.position, row.last_event]).sort(),
    [[closed, 'LeveragePositionClosed'], [decreased, 'LeveragePositionUpdated']].sort());
  await streamedEvent(client, 'ParkedPayoutWithdrawn', { market, position: closed, owner, debt_asset_mint: key(206),
    received: '150', remaining: '100', closed: false });
  assert.equal((await parked(client)).find(row => row.position === closed)?.last_remaining, '100');
  await streamedEvent(client, 'ParkedPayoutWithdrawn', { market, position: closed, owner, debt_asset_mint: key(206),
    received: '100', remaining: '0', closed: true });
  assert.deepEqual((await parked(client)).map(row => row.position), [decreased]);
}));

test('the owner read takes balances from the accounts, never the events', () => transaction(async client => {
  const position = key(305);
  await streamedEvent(client, 'LeveragePositionClosed', { market, position, owner, debt_asset_mint: key(206),
    collateral_asset_mint: key(207), parked: '250', residual: '0' });
  // The account is already gone: nothing is parked, whatever the events said.
  const rpc = { getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 1_000_000_000 }, value: [null] }) } as never;
  const result = await currentParkedPayouts(owner, { db: client, rpc });
  assert.deepEqual(result.positions, []);
}));

test('frozen deployment evidence is append-only and quote NAD columns hold u128', () => transaction(async client => {
  const identity = ['mainnet-beta', 'DuskWhswJYrzABDn8GqQD191X9RobRi5jhgGntXEdnKj', 'f'.repeat(64), 'mainnet-2026-11-19'];
  await client.query(`INSERT INTO dusk_ingestion.frozen_deployment_snapshots
      (cluster,program_id,idl_hash,protocol_revision,delegate_program_id,first_slot,through_slot,account_count,new_accounts,content_sha256)
    VALUES ($1,$2,$3,$4,'DeLegABhDLREbDpwwcsbkHvDS5MwqKPAw1CJKoooUXFQ',100,101,1,1,$5)`, [...identity, 'a'.repeat(64)]);
  await client.query(`INSERT INTO dusk_ingestion.frozen_deployment_accounts
      (cluster,program_id,idl_hash,protocol_revision,address,owner_program,account_type,wallet,market,slot,lamports,data,data_sha256)
    VALUES ($1,$2,$3,$4,$5,$2,'BorrowPosition',$6,$7,100,1,'\\x01',$8)`, [...identity, key(306), owner, market, 'b'.repeat(64)]);
  // A later capture adds only new accounts; a stored one is never rewritten.
  await client.query(`INSERT INTO dusk_ingestion.frozen_deployment_accounts
      (cluster,program_id,idl_hash,protocol_revision,address,owner_program,account_type,wallet,market,slot,lamports,data,data_sha256)
    VALUES ($1,$2,$3,$4,$5,$2,'BorrowPosition',NULL,$7,200,1,'\\x02',$8) ON CONFLICT DO NOTHING`, [...identity, key(306), owner, market, 'c'.repeat(64)]);
  assert.equal((await client.query(`SELECT wallet FROM dusk_ingestion.frozen_deployment_accounts WHERE address=$1`, [key(306)])).rows[0].wallet, owner);
  await client.query('SAVEPOINT mutate');
  await assert.rejects(client.query(`UPDATE dusk_ingestion.frozen_deployment_accounts SET wallet=NULL`), /immutable/);
  await client.query('ROLLBACK TO SAVEPOINT mutate');
  await assert.rejects(client.query(`DELETE FROM dusk_ingestion.frozen_deployment_snapshots`), /immutable/);
  await client.query('ROLLBACK TO SAVEPOINT mutate');
  const columns = await client.query(`SELECT table_name,column_name,numeric_precision FROM information_schema.columns
    WHERE table_schema='dusk_ingestion' AND column_name IN ('base_spot_price_nad','quote_spot_price_nad') ORDER BY 1,2`);
  assert.ok(columns.rows.length >= 4);
  assert.ok(columns.rows.every(row => row.numeric_precision === 39));
}));
