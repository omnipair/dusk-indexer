import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BN, BorshCoder, Idl } from '@coral-xyz/anchor';
import { PublicKey } from '@solana/web3.js';
import type { PoolClient } from 'pg';
import { canonicalJson, loadPinnedProtocol, sha256 } from '../config/duskProtocol';
import { marketLayoutVersion, pinnedDuskIdl } from '../services/duskProtocolSchema';
import {
  concentrationRamp,
  concentrationRampMarket,
  ConcentrationRampRow,
  listConcentrationRamps,
} from '../services/duskConcentrationRamps';

const root = resolve(__dirname, '../../../protocol/candidates/next-2026-12-02-concentration-ramp');
const candidate = JSON.parse(readFileSync(resolve(root, 'candidate.json'), 'utf8'));
const idl = JSON.parse(readFileSync(resolve(root, 'idl/dusk.json'), 'utf8')) as Idl;
const fixture = JSON.parse(readFileSync(resolve(root, 'fixtures/concentration-ramp-scheduled.json'), 'utf8'));
const migration = readFileSync(resolve(__dirname, '../../../database/migrations/064_dusk_concentration_ramps.sql'), 'utf8');
const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte)).toBase58();

test('the concentration-ramp candidate is layout 22 with the ramp event and does not replace the active pin', () => {
  assert.equal(candidate.schemaVersion, 'dusk-protocol-candidate.v1');
  assert.equal(candidate.status, 'undeployed');
  assert.equal(candidate.marketLayoutVersion, 22);
  for (const program of candidate.programs) {
    const bytes = readFileSync(resolve(root, program.idl.path));
    assert.equal(sha256(bytes), program.idl.sha256);
    assert.equal(sha256(canonicalJson(JSON.parse(bytes.toString()))), program.idl.canonicalSha256);
    assert.equal(JSON.parse(bytes.toString()).address, program.programId);
  }
  assert.equal(marketLayoutVersion(idl), 22);
  const event = idl.events!.find((row) => row.name === 'ConcentrationRampScheduled');
  assert.deepEqual(event?.discriminator, [103, 172, 251, 204, 20, 155, 96, 29]);

  const active = loadPinnedProtocol();
  assert.notEqual(active.revision, candidate.revision);
  assert.notEqual(active.dusk.idlCanonicalSha256, candidate.programs[0].idl.canonicalSha256);
  assert.equal(pinnedDuskIdl().events!.some((row) => row.name === 'ConcentrationRampScheduled'), false);
});

test('the streamed view reads every field the generated event and shape carry', () => {
  const fields = (name: string) => {
    const type = idl.types!.find((row) => row.name === name)!.type;
    assert.equal(type.kind, 'struct');
    return (type.fields as { name: string; type: unknown }[]).map((row) => [row.name, row.type]);
  };
  assert.deepEqual(fields('ConcentrationRampScheduled'), [
    ['market', 'pubkey'], ['proposal', 'pubkey'],
    ['start', { defined: { name: 'ConcentratedCurveParameters' } }],
    ['target', { defined: { name: 'ConcentratedCurveParameters' } }],
    ['start_slot', 'u64'], ['end_slot', 'u64'],
  ]);
  assert.deepEqual(fields('ConcentratedCurveParameters'),
    [['peak_amplification_nad', 'u64'], ['core_half_width_bps', 'u16'], ['fade_width_bps', 'u16']]);
  for (const side of ['start', 'target'])
    for (const name of ['peak_amplification_nad', 'core_half_width_bps', 'fade_width_bps'])
      assert.ok(migration.includes(`payload->'${side}'->>'${name}'`), `${side}.${name}`);
  for (const name of ['market', 'proposal', 'start_slot', 'end_slot'])
    assert.ok(migration.includes(`payload->>'${name}'`), name);
  assert.ok(migration.includes(`event_name='ConcentrationRampScheduled'`));
});

test('Anchor decodes the golden wire bytes to the payload the IDL decoder persists', () => {
  const plain = (value: unknown): unknown => value instanceof PublicKey ? value.toBase58()
    : BN.isBN(value) ? (value as BN).toString()
      : typeof value === 'number' ? String(value)
        : value && typeof value === 'object'
          ? Object.fromEntries(Object.entries(value).map(([name, field]) => [name, plain(field)])) : value;
  const bytes = Buffer.from(fixture.eventCpiHex, 'hex');
  const decoded = new BorshCoder(idl).events.decode(bytes.subarray(8).toString('base64'));
  assert.equal(decoded?.name, 'ConcentrationRampScheduled');
  assert.deepEqual(plain(decoded?.data), fixture.decoded);
});

function row(overrides: Partial<ConcentrationRampRow> = {}): ConcentrationRampRow {
  return {
    proposal: key(8),
    start_peak_amplification_nad: '4000000000', start_core_half_width_bps: 150, start_fade_width_bps: 300,
    target_peak_amplification_nad: '12000000000', target_core_half_width_bps: 50, target_fade_width_bps: 100,
    start_slot: '471300000', end_slot: '471516000', slot: '471300000',
    scheduled_at: new Date('2026-12-02T08:00:00.000Z'), signature: 'fixture-signature',
    ...overrides,
  };
}

test('a ramp row maps to the webapp contract with lossless integers', () => {
  assert.deepEqual(concentrationRamp(row({ target_peak_amplification_nad: '18446744073709551615', end_slot: '9007199254740993' })), {
    proposal: key(8),
    start: { peakAmplificationNad: '4000000000', coreHalfWidthBps: 150, fadeWidthBps: 300 },
    target: { peakAmplificationNad: '18446744073709551615', coreHalfWidthBps: 50, fadeWidthBps: 100 },
    startSlot: '471300000', endSlot: '9007199254740993',
    scheduledAt: '2026-12-02T08:00:00.000Z', signature: 'fixture-signature',
  });
  assert.equal(concentrationRamp(row({ scheduled_at: null })).scheduledAt, null);
  for (const [overrides, message] of [
    [{ start_peak_amplification_nad: '18446744073709551616' }, /start peak amplification/],
    [{ target_peak_amplification_nad: '-1' }, /target peak amplification/],
    [{ start_core_half_width_bps: 65_536 }, /start core half width/],
    [{ target_fade_width_bps: 1.5 }, /target fade width/],
    [{ start_slot: '010' }, /start slot/],
    [{ end_slot: '471299999' }, /schedule/],
    [{ proposal: 'not-a-key' }, /proposal/],
    [{ scheduled_at: new Date(Number.NaN) }, /time/],
    [{ signature: '' }, /signature/],
  ] as [Partial<ConcentrationRampRow>, RegExp][])
    assert.throws(() => concentrationRamp(row(overrides)), message);
});

test('the route accepts only a canonical market address', () => {
  assert.equal(concentrationRampMarket(key(7)), key(7));
  for (const value of ['', 'not-a-key', `${key(7)} `, undefined])
    assert.throws(() => concentrationRampMarket(value), (error: Error & { status?: number }) => error.status === 400);
});

function fakeClient(ramps: ConcentrationRampRow[], cursorSlot: string | null) {
  const queries: { text: string; values: unknown[] }[] = [];
  const client = {
    async query(text: string, values: unknown[]) {
      queries.push({ text, values });
      if (text.includes('streamed_concentration_ramps')) return { rows: ramps };
      if (text.includes('ingestion_cursors'))
        return { rows: cursorSlot === null ? [] : [{ through_slot: cursorSlot, updated_at: new Date(), registered_at: new Date(0) }] };
      throw new Error(`Unexpected query ${text}`);
    },
  };
  return { client: client as unknown as PoolClient, queries };
}

test('history is read newest first under the active identity, covered by the stream cursor', async () => {
  const pin = loadPinnedProtocol(), market = key(7);
  const newer = row({ proposal: key(9), slot: '471600000', start_slot: '471600000', end_slot: '471816000' });
  const { client, queries } = fakeClient([newer, row()], '471700000');
  const result = await listConcentrationRamps(market, client);
  assert.deepEqual(Object.keys(result.data), ['market', 'ramps']);
  assert.equal(result.data.market, market);
  assert.deepEqual(result.data.ramps.map((ramp) => ramp.proposal), [key(9), key(8)]);
  assert.deepEqual(Object.keys(result.data.ramps[0]),
    ['proposal', 'start', 'target', 'startSlot', 'endSlot', 'scheduledAt', 'signature']);
  assert.equal(result.sourceSlot, 471_700_000);
  assert.match(queries[0].text, /ORDER BY slot DESC,observation_id DESC/);
  assert.deepEqual(queries[0].values, [pin.cluster, pin.dusk.programId, pin.dusk.idlCanonicalSha256, pin.revision, market]);
  assert.match(queries[1].text, /ingestion_cursors/, 'the cursor is read after the rows');

  const empty = await listConcentrationRamps(market, fakeClient([], '471700000').client);
  assert.deepEqual(empty.data, { market, ramps: [] });
  const ahead = await listConcentrationRamps(market, fakeClient([newer], '471500000').client);
  assert.equal(ahead.sourceSlot, 471_600_000);
  await assert.rejects(listConcentrationRamps(market, fakeClient([], null).client),
    (error: Error & { status?: number }) => error.status === 503);
});
