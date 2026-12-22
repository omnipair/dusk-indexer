import test from 'node:test';
import assert from 'node:assert/strict';
import { BorshAccountsCoder, BN, type Idl } from '@coral-xyz/anchor';
import { PublicKey } from '@solana/web3.js';
import { cpSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { loadPinnedProtocol } from '../config/duskProtocol';
import { decodeFrozenAccount, frozenDeployment, FROZEN_DEPLOYMENT_REVISION, jsonable } from '../services/duskFrozenDeployment';
import { projectParkedPayouts } from '../services/duskParkedPayouts';
import { duskRawIdl } from '../services/duskMarketSimulation';

const protocol = process.env.DUSK_PROTOCOL_DIR?.trim() || resolve(__dirname, '../../../protocol');

/** An account of `name` encoded with `idl`, every field defaulted, then patched. */
function encoded(idl: Idl, name: string, patch: Record<string, unknown>) {
  const value = (type: unknown): unknown => {
    if (typeof type === 'string')
      return type === 'pubkey' ? PublicKey.default : type === 'bool' ? false
        : ['u64', 'i64', 'u128', 'i128'].includes(type) ? new BN(0) : type === 'bytes' ? Buffer.alloc(0) : 0;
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
  return new BorshAccountsCoder(idl).encode(name, { ...(value({ defined: { name } }) as object), ...patch });
}

test('the frozen deployment is the archived old identity, never the live one', () => {
  const frozen = frozenDeployment(protocol), live = loadPinnedProtocol();
  assert.equal(frozen.pin.revision, FROZEN_DEPLOYMENT_REVISION);
  assert.equal(frozen.pin.dusk.programId, 'DuskWhswJYrzABDn8GqQD191X9RobRi5jhgGntXEdnKj');
  assert.equal(frozen.pin.leverageDelegate.programId, 'DeLegABhDLREbDpwwcsbkHvDS5MwqKPAw1CJKoooUXFQ');
  assert.notEqual(frozen.pin.dusk.programId, live.dusk.programId);
  assert.notEqual(frozen.pin.dusk.idlCanonicalSha256, live.dusk.idlCanonicalSha256);
});

test('an edited archive lock is refused', () => {
  const root = mkdtempSync(resolve(tmpdir(), 'dusk-frozen-'));
  cpSync(resolve(protocol, 'archive', FROZEN_DEPLOYMENT_REVISION), resolve(root, 'archive', FROZEN_DEPLOYMENT_REVISION), { recursive: true });
  const lock = resolve(root, 'archive', FROZEN_DEPLOYMENT_REVISION, 'protocol.lock.json');
  writeFileSync(lock, readFileSync(lock, 'utf8').replace('"deployed"', '"deployed" '));
  assert.throws(() => frozenDeployment(root), /Frozen deployment lock differs/);
});

test('frozen accounts decode with the archived IDL and name their wallet and market', async () => {
  const frozen = frozenDeployment(protocol), program = frozen.pin.dusk.programId;
  const idl = frozen.coders.get(program)![0].idl;
  const owner = PublicKey.unique(), market = PublicKey.unique();
  const data = await encoded(idl, 'BorrowPosition', { owner, market, base_collateral: new BN('123456789') });
  const account = decodeFrozenAccount(frozen, PublicKey.unique().toBase58(), program, data);
  assert.equal(account.accountType, 'BorrowPosition');
  assert.equal(account.wallet, owner.toBase58());
  assert.equal(account.market, market.toBase58());
  assert.equal((account.decoded as Record<string, unknown>).base_collateral, '123456789');
  // A partner's wallet is its authority.
  const authority = PublicKey.unique();
  const partner = decodeFrozenAccount(frozen, PublicKey.unique().toBase58(), program, await encoded(idl, 'ReferralPartner', { authority }));
  assert.equal(partner.wallet, authority.toBase58());
  // Unknown bytes keep no decode, and a foreign owner is refused.
  assert.equal(decodeFrozenAccount(frozen, PublicKey.unique().toBase58(), program, Buffer.alloc(16)).accountType, 'Unknown');
  assert.throws(() => decodeFrozenAccount(frozen, PublicKey.unique().toBase58(), loadPinnedProtocol().dusk.programId, data), /not owned by a frozen program/);
});

test('a frozen account decodes only with the layout its exact size fits', async () => {
  const frozen = frozenDeployment(protocol), program = frozen.pin.dusk.programId;
  const [current, older] = frozen.coders.get(program)!;
  assert.deepEqual([current.layout, older.layout], [19, 17]);
  const owner = PublicKey.unique();
  // Accounts are allocated at their full size; a None option encodes shorter.
  const allocated = (layout: typeof current, bytes: Buffer) => Buffer.concat([bytes, Buffer.alloc(layout.coder.size('YieldAccount') - bytes.length)]);
  // A layout-17 yield account (500 bytes) under the same name as layout 19's (275).
  const old = allocated(older, await encoded(older.idl, 'YieldAccount', { owner, market: PublicKey.unique() }));
  const decodedOld = decodeFrozenAccount(frozen, PublicKey.unique().toBase58(), program, old);
  assert.equal(decodedOld.layout, 17);
  assert.equal(decodedOld.wallet, owner.toBase58());
  const now = allocated(current, await encoded(current.idl, 'YieldAccount', { owner, market: PublicKey.unique() }));
  assert.equal(decodeFrozenAccount(frozen, PublicKey.unique().toBase58(), program, now).layout, 19);
  // A size no frozen layout has is named but never decoded.
  const odd = decodeFrozenAccount(frozen, PublicKey.unique().toBase58(), program, Buffer.concat([now, Buffer.alloc(3)]));
  assert.deepEqual([odd.accountType, odd.layout, odd.decoded, odd.wallet], ['YieldAccount', null, null, null]);
});

test('decoded values serialize as decimal strings and base58', () => {
  const key = PublicKey.unique();
  assert.deepEqual(jsonable({ a: new BN('340282366920938463463374607431768211455'), b: [key], c: { d: true, e: null } }),
    { a: '340282366920938463463374607431768211455', b: [key.toBase58()], c: { d: true, e: null } });
});

test('parked payouts report only live accounts of this owner with a nonzero balance', async () => {
  const idl = duskRawIdl(), program = new PublicKey(loadPinnedProtocol().dusk.programId);
  const owner = PublicKey.unique(), market = PublicKey.unique();
  const position = (parked: string, collateral = '0', who = owner) =>
    encoded(idl, 'LeveragePosition', { owner: who, market, parked_payout: new BN(parked), collateral_amount: new BN(collateral) });
  const candidate = (name: string) => ({ position: PublicKey.unique().toBase58(), market: market.toBase58(),
    debt_asset_mint: PublicKey.unique().toBase58(), last_event: name, last_slot: '500' });
  const rows = [candidate('LeveragePositionClosed'), candidate('LeveragePositionUpdated'), candidate('ParkedPayoutWithdrawn'), candidate('LeveragePositionClosed')];
  const accounts = [
    { owner: program, data: await position('2500') },
    { owner: program, data: await position('7', '1000') },
    { owner: program, data: await position('0') },
    null,
  ];
  const result = projectParkedPayouts(owner.toBase58(), program.toBase58(), rows, accounts);
  assert.deepEqual(result.map(row => [row.position, row.parkedPayoutRaw, row.open]),
    [[rows[0].position, '2500', false], [rows[1].position, '7', true]]);
  assert.throws(() => projectParkedPayouts(owner.toBase58(), program.toBase58(), rows.slice(0, 1),
    [{ owner: program, data: Buffer.alloc(0) }].slice(0, 0)), /incomplete/);
  const foreign = [{ owner: program, data: await position('5', '0', PublicKey.unique()) }];
  assert.throws(() => projectParkedPayouts(owner.toBase58(), program.toBase58(), rows.slice(0, 1), foreign), /another owner/);
  // An account the program no longer owns is closed: nothing parked.
  assert.deepEqual(projectParkedPayouts(owner.toBase58(), program.toBase58(), rows.slice(0, 1),
    [{ owner: PublicKey.unique(), data: await position('9') }]), []);
});
