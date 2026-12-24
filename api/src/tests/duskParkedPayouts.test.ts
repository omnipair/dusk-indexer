import test from 'node:test';
import assert from 'node:assert/strict';
import { BorshAccountsCoder, BN, type Idl } from '@coral-xyz/anchor';
import { PublicKey } from '@solana/web3.js';
import { loadPinnedProtocol } from '../config/duskProtocol';
import { projectParkedPayouts } from '../services/duskParkedPayouts';
import { duskRawIdl } from '../services/duskMarketSimulation';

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
