/** Disposable PostgreSQL only: every event fixture rolls back. Without one the
 * test is skipped; CI runs it with the other rollback-only integrations. */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PoolClient } from 'pg';
import pool from '../config/database';
import { listConcentrationRamps } from '../services/duskConcentrationRamps';
import { fixtureMarket, key, streamedEvent, streamedIdentity, streamedRelease } from './duskStreamedFixtures';

const skip = process.env.DUSK_ALLOW_DISPOSABLE_DB_TESTS === 'true' && process.env.DATABASE_URL
  ? false : 'Set DUSK_ALLOW_DISPOSABLE_DB_TESTS=true and a disposable DATABASE_URL';
after(() => pool.end());

const golden = JSON.parse(readFileSync(resolve(__dirname,
  '../../../protocol/candidates/next-2026-12-02-concentration-ramp/fixtures/concentration-ramp-scheduled.json'),'utf8')).decoded;

async function transaction(work: (client: PoolClient) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO dusk_ingestion.protocol_identities(cluster,program_id,idl_hash,protocol_revision)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,streamedIdentity);
    await work(client);
  } finally { await client.query('ROLLBACK'); client.release(); }
}

test('ramp history folds ConcentrationRampScheduled for one market, newest first',{ skip },() => transaction(async client => {
  const market = fixtureMarket.market;
  await streamedRelease(client,{ slot: 900_400_000,time: new Date(Date.now()-1000) });
  const first = await streamedEvent(client,'ConcentrationRampScheduled',{ ...golden,market,proposal: key(231),
    start_slot: '900300001',end_slot: '900516001' },900_300_001,'2026-12-01T00:00:00Z');
  const second = await streamedEvent(client,'ConcentrationRampScheduled',{ ...golden,market,proposal: key(232),
    start: golden.target,target: { peak_amplification_nad: '18446744073709551615',core_half_width_bps: '0',fade_width_bps: '65535' },
    start_slot: '900300500',end_slot: '900516500' },900_300_500,'2026-12-02T00:00:00Z');
  await streamedEvent(client,'ConcentrationRampScheduled',{ ...golden,market: key(230),proposal: key(233) },900_300_600);
  await streamedEvent(client,'OperatorChangeResolved',{ market,proposal: key(232),executed: true },900_300_501);

  const { data,sourceSlot } = await listConcentrationRamps(market,client);
  assert.deepEqual(data,{ market,ramps: [
    { proposal: key(232),
      start: { peakAmplificationNad: '12000000000',coreHalfWidthBps: 50,fadeWidthBps: 100 },
      target: { peakAmplificationNad: '18446744073709551615',coreHalfWidthBps: 0,fadeWidthBps: 65535 },
      startSlot: '900300500',endSlot: '900516500',scheduledAt: '2026-12-02T00:00:00.000Z',signature: second.signature },
    { proposal: key(231),
      start: { peakAmplificationNad: '4000000000',coreHalfWidthBps: 150,fadeWidthBps: 300 },
      target: { peakAmplificationNad: '12000000000',coreHalfWidthBps: 50,fadeWidthBps: 100 },
      startSlot: '900300001',endSlot: '900516001',scheduledAt: '2026-12-01T00:00:00.000Z',signature: first.signature },
  ] });
  assert.equal(sourceSlot,900_400_000);
  assert.deepEqual((await listConcentrationRamps(key(234),client)).data,{ market: key(234),ramps: [] });
}));
