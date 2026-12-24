import test from 'node:test';
import assert from 'node:assert/strict';
import { BorshAccountsCoder, BN } from '@coral-xyz/anchor';
import { PublicKey } from '@solana/web3.js';
import { decodeFutarchyAuthority, futarchyAuthorityStatus } from '../services/duskFutarchyAuthority';
import { duskRawIdl } from '../services/duskMarketSimulation';

const AUTHORITY = new PublicKey('CXuYCbo2g8W2X4bcwmq687u2euqGAzVAQXMdg9YS3Zw3');

/** A futarchy authority encoded with the pinned IDL, every field defaulted. */
async function authorityAccount(guardians: PublicKey[], outflowCapBps = 1_000) {
  const idl = duskRawIdl();
  const value = (type: unknown): unknown => {
    if (typeof type === 'string')
      return type === 'pubkey' ? PublicKey.default : type === 'bool' ? false : ['u64', 'i64', 'u128', 'i128'].includes(type) ? new BN(0) : 0;
    const t = type as Record<string, any>;
    if (t.defined) {
      const definition = idl.types!.find(row => row.name === t.defined.name)!.type as any;
      if (definition.kind === 'enum') return { [definition.variants[0].name]: {} };
      return Object.fromEntries(definition.fields.map((field: any) => [field.name, value(field.type)]));
    }
    if (t.array) return Array.from({ length: t.array[1] }, () => value(t.array[0]));
    if (t.option) return null;
    if (t.vec) return [];
    throw new Error('Unsupported test type');
  };
  const account = value({ defined: { name: 'FutarchyAuthority' } }) as Record<string, any>;
  account.authority = AUTHORITY;
  account.outflow_cap_bps = outflowCapBps;
  account.guardians.keys = Array.from({ length: 5 }, (_, i) => guardians[i] ?? PublicKey.default);
  return new BorshAccountsCoder(idl).encode('FutarchyAuthority', account);
}

function rpc(account: () => { owner: PublicKey; data: Buffer } | null) {
  const calls = { count: 0 };
  return {
    calls,
    getAccountInfo: async () => {
      calls.count += 1;
      return account() as never;
    },
  };
}

test('decodes the authority, the guardian list in slot order and the outflow cap', async () => {
  const guardians = [PublicKey.unique(), PublicKey.unique()];
  const decoded = decodeFutarchyAuthority(await authorityAccount(guardians, 750));
  assert.deepEqual(decoded, { authority: AUTHORITY.toBase58(), guardians: guardians.map(key => key.toBase58()),
    outflowCapBps: 750, globalReduceOnly: false });
});

test('derives the authority address and reports its breaker controls', async () => {
  const program = new PublicKey('5EuU8artxWthfER6GTUY52TfL1aRsQH2TH8DsdGCa8cJ');
  const data = await authorityAccount([AUTHORITY]);
  const status = await futarchyAuthorityStatus(program.toBase58(), rpc(() => ({ owner: program, data })));
  assert.deepEqual(status, { address: 'CSNPsoWEP6ssqQaqKuvbHq2RbX2RaRCpxBopaXMG7rQ1', initialized: true,
    authority: AUTHORITY.toBase58(), guardians: [AUTHORITY.toBase58()], outflowCapBps: 1_000, globalReduceOnly: false });
});

test('an existing authority is read again after thirty seconds, so a new guardian list shows', async () => {
  const program = PublicKey.unique(), next = PublicKey.unique();
  let data = await authorityAccount([AUTHORITY]);
  const chain = rpc(() => ({ owner: program, data }));
  assert.deepEqual((await futarchyAuthorityStatus(program.toBase58(), chain, 0)).guardians, [AUTHORITY.toBase58()]);
  data = await authorityAccount([next]);
  assert.deepEqual((await futarchyAuthorityStatus(program.toBase58(), chain, 29_000)).guardians, [AUTHORITY.toBase58()]);
  assert.deepEqual((await futarchyAuthorityStatus(program.toBase58(), chain, 31_000)).guardians, [next.toBase58()]);
  assert.equal(chain.calls.count, 2);
});

test('a missing authority is read again after thirty seconds', async () => {
  const program = PublicKey.unique();
  let account: { owner: PublicKey; data: Buffer } | null = null;
  const chain = rpc(() => account);
  assert.equal((await futarchyAuthorityStatus(program.toBase58(), chain, 0)).initialized, false);
  account = { owner: program, data: await authorityAccount([AUTHORITY]) };
  assert.equal((await futarchyAuthorityStatus(program.toBase58(), chain, 29_000)).initialized, false);
  assert.equal((await futarchyAuthorityStatus(program.toBase58(), chain, 31_000)).initialized, true);
  assert.equal(chain.calls.count, 2);
});

test('an account owned by another program does not count', async () => {
  const program = PublicKey.unique();
  const status = await futarchyAuthorityStatus(program.toBase58(), rpc(() => ({ owner: PublicKey.unique(), data: Buffer.alloc(0) })));
  assert.equal(status.initialized, false);
  assert.equal(status.guardians, null);
});

test('a failed read or an undecodable account is unknown and is not cached', async () => {
  const program = PublicKey.unique();
  let mode: 'fail' | 'garbage' | 'ok' = 'fail';
  const data = await authorityAccount([AUTHORITY]);
  const chain = {
    getAccountInfo: async () => {
      if (mode === 'fail') throw new Error('429 Too Many Requests');
      return { owner: program, data: mode === 'garbage' ? Buffer.alloc(8) : data } as never;
    },
  };
  assert.equal((await futarchyAuthorityStatus(program.toBase58(), chain, 0)).initialized, null);
  mode = 'garbage';
  assert.equal((await futarchyAuthorityStatus(program.toBase58(), chain, 1)).initialized, null);
  mode = 'ok';
  assert.equal((await futarchyAuthorityStatus(program.toBase58(), chain, 2)).initialized, true);
});
