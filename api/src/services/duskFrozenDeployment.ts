/**
 * The frozen mainnet deployment (revision mainnet-2026-11-19).
 *
 * Its upgrade authority key is lost, so its two programs can never change
 * again. Dusk moved to new program IDs; this database indexes only the new
 * deployment. Owners of the frozen deployment's markets and positions still
 * exit through the frozen programs, so the API keeps them visible read-only:
 *
 * - after the cutover, `captureFrozenDeploymentSnapshot` stores every account
 *   both frozen programs own, at finalized commitment, under the frozen
 *   deployment's own identity (never the live one). A later run adds only
 *   accounts created since; stored rows never change;
 * - reads list those accounts by wallet and overlay each one's current state
 *   from RPC, so an exit shows as soon as it lands (a closed account reads as
 *   closed; nothing is inferred from the snapshot).
 *
 * Accounts decode only with the archived IDLs of that deployment
 * (`protocol/archive/mainnet-2026-11-19`), whose lock is checked byte for
 * byte. Nothing here signs, builds or sends a transaction: the web app exits
 * through the frozen programs with the matching SDK (`@omnipair/dusk-sdk@3.0.1`).
 */
import { BorshAccountsCoder, type Idl } from '@coral-xyz/anchor';
import { Connection, PublicKey } from '@solana/web3.js';
import type { Pool, PoolClient } from 'pg';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { canonicalJson, loadProtocolAt, sha256, type DuskPinnedProtocol } from '../config/duskProtocol';

export const FROZEN_DEPLOYMENT_REVISION = 'mainnet-2026-11-19';
/** SHA-256 of the archived lock: the frozen identity cannot be swapped by editing files. */
export const FROZEN_DEPLOYMENT_LOCK_SHA256 = '60e0402dae0f58741717cf34e5af8316f76ae5b4db48b5143e24c26c680c3dca';
const MAX_SNAPSHOT_ACCOUNTS = 5_000;
const MAX_OWNER_ACCOUNTS = 100;

/** The same programs ran layout 17 (mainnet-2026-11-14) before layout 19.
 * An account still in the older layout decodes only with that IDL. */
const OLDER_LAYOUT = { revision: 'mainnet-2026-11-14', layout: 17,
  idlSha256: { dusk: 'b78cbeef3301d2ba650e66065424356d410cbee94f43f2aea6912991ab79736a',
    leverage_delegate: 'a5047b952378f89c34ee94823d033ad43727b99e27615b0645a347a463ec8524' } } as const;

type LayoutCoder = { layout: number; idl: Idl; coder: BorshAccountsCoder };
export interface FrozenDeployment {
  pin: DuskPinnedProtocol;
  /** Per program, the frozen layout first, then the older one. */
  coders: Map<string, LayoutCoder[]>;
}

function protocolRoot(): string {
  return process.env.DUSK_PROTOCOL_DIR?.trim() || resolve(__dirname, '../../../protocol');
}

let cached: FrozenDeployment | undefined;
/** The archived identity and its decoders, verified against the pinned lock hash. */
export function frozenDeployment(root = protocolRoot()): FrozenDeployment {
  if (cached && root === protocolRoot()) return cached;
  const archive = resolve(root, 'archive', FROZEN_DEPLOYMENT_REVISION);
  if (sha256(readFileSync(resolve(archive, 'protocol.lock.json'))) !== FROZEN_DEPLOYMENT_LOCK_SHA256)
    throw new Error('Frozen deployment lock differs from its pinned hash');
  const pin = loadProtocolAt(archive);
  if (pin.revision !== FROZEN_DEPLOYMENT_REVISION || pin.cluster !== 'mainnet-beta') throw new Error('Frozen deployment identity differs');
  const coders = new Map<string, LayoutCoder[]>();
  for (const [program, name] of [[pin.dusk.programId, 'dusk'], [pin.leverageDelegate.programId, 'leverage_delegate']] as const) {
    const idl = JSON.parse(readFileSync(resolve(archive, 'idl', `${name}.json`), 'utf8')) as Idl;
    const olderBytes = readFileSync(resolve(root, 'archive', OLDER_LAYOUT.revision, 'idl', `${name}.json`));
    if (sha256(olderBytes) !== OLDER_LAYOUT.idlSha256[name]) throw new Error('Frozen deployment older IDL differs from its pinned hash');
    const older = JSON.parse(olderBytes.toString('utf8')) as Idl;
    if (idl.address !== program || older.address !== program) throw new Error('Frozen deployment IDL names another program');
    coders.set(program, [{ layout: 19, idl, coder: new BorshAccountsCoder(idl) },
      { layout: OLDER_LAYOUT.layout, idl: older, coder: new BorshAccountsCoder(older) }]);
  }
  const loaded = { pin, coders };
  if (root === protocolRoot()) cached = loaded;
  return loaded;
}

export function frozenIdentity(pin: DuskPinnedProtocol) {
  return [pin.cluster, pin.dusk.programId, pin.dusk.idlCanonicalSha256, pin.revision] as const;
}

/** BN, PublicKey and byte arrays as JSON: decimal strings and base58. */
export function jsonable(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof PublicKey) return value.toBase58();
  if (typeof value === 'bigint') return value.toString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (Array.isArray(value)) return value.map(jsonable);
  if (typeof value === 'object') {
    const record = value as Record<string, unknown> & { toString?: (radix?: number) => string };
    if (typeof (value as { toArrayLike?: unknown }).toArrayLike === 'function') return record.toString!(10);
    return Object.fromEntries(Object.entries(record).map(([key, inner]) => [key, jsonable(inner)]));
  }
  return value;
}

export interface FrozenAccount {
  address: string; ownerProgram: string; accountType: string;
  /** The market layout the bytes decoded with; null when no frozen layout fits them. */
  layout: number | null;
  wallet: string | null; market: string | null; decoded: unknown;
}

/** Fixed account size of `name` in a layout, or null for a variable-size kind. */
function layoutSize(coder: BorshAccountsCoder, name: string): number | null {
  try { return coder.size(name); } catch { return null; }
}

/**
 * Names and decodes one frozen account by its Anchor discriminator and its
 * exact size: the same names had other sizes under layout 17, and a size that
 * fits no frozen layout is never decoded. Unknown kinds keep their bytes only.
 */
export function decodeFrozenAccount(frozen: FrozenDeployment, address: string, ownerProgram: string, data: Buffer): FrozenAccount {
  const layouts = frozen.coders.get(ownerProgram);
  if (!layouts) throw new Error('Account is not owned by a frozen program');
  const unknown = { address, ownerProgram, accountType: 'Unknown', layout: null, wallet: null, market: null, decoded: null };
  const discriminated = layouts.map(entry => ({ entry,
    kind: (entry.idl.accounts ?? []).find(account => Buffer.from(account.discriminator).equals(data.subarray(0, 8))) }))
    .filter(row => row.kind);
  const match = discriminated.find(({ entry, kind }) => {
    const size = layoutSize(entry.coder, kind!.name);
    return size === null || size === data.length;
  });
  if (!match) return discriminated.length ? { ...unknown, accountType: discriminated[0].kind!.name } : unknown;
  const { entry, kind } = match as { entry: LayoutCoder; kind: { name: string } };
  const decoded = entry.coder.decode(kind.name, data) as Record<string, unknown>;
  const key = (name: string) => decoded[name] instanceof PublicKey && !(decoded[name] as PublicKey).equals(PublicKey.default)
    ? (decoded[name] as PublicKey).toBase58() : null;
  // The wallet an account belongs to: its owner; a partner's authority; a revenue account's recipient.
  const wallet = key('owner') ?? (kind.name === 'ReferralPartner' ? key('authority') : null)
    ?? (kind.name === 'OperatorRevenueAccount' ? key('recipient') : null);
  return { address, ownerProgram, accountType: kind.name, layout: entry.layout, wallet,
    market: kind.name === 'Market' ? address : key('market'), decoded: jsonable(decoded) };
}

type ProgramAccounts = Pick<Connection, 'getProgramAccounts' | 'getGenesisHash'>;
type AccountRead = Pick<Connection, 'getMultipleAccountsInfoAndContext'>;

/**
 * Reads every account both frozen programs own at finalized commitment and
 * stores those not stored yet. Stored rows are immutable discovery evidence:
 * a later run (the frozen programs stay live, so owners may still create
 * orders or positions) only adds accounts, and records its own capture.
 * Reads overlay each account's current state anyway.
 */
export async function captureFrozenDeploymentSnapshot(db: Pool, rpc: ProgramAccounts, frozen = frozenDeployment()) {
  const { pin } = frozen;
  if (await rpc.getGenesisHash() !== pin.genesisHash) throw new Error('RPC is not mainnet-beta');
  const rows: (FrozenAccount & { slot: number; lamports: number; data: Buffer })[] = [];
  const slots: number[] = [];
  for (const program of [pin.dusk.programId, pin.leverageDelegate.programId]) {
    const read = await rpc.getProgramAccounts(new PublicKey(program), { commitment: 'finalized', withContext: true, encoding: 'base64' }) as unknown as
      { context: { slot: number }; value: { pubkey: PublicKey; account: { owner: PublicKey; lamports: number; data: Buffer } }[] };
    slots.push(read.context.slot);
    for (const { pubkey, account } of read.value) {
      if (!account.owner.equals(new PublicKey(program))) throw new Error('getProgramAccounts returned a foreign account');
      rows.push({ ...decodeFrozenAccount(frozen, pubkey.toBase58(), program, account.data),
        slot: read.context.slot, lamports: account.lamports, data: account.data });
    }
  }
  if (rows.length > MAX_SNAPSHOT_ACCOUNTS) throw new Error('Frozen deployment has more accounts than one snapshot holds');
  rows.sort((a, b) => a.address.localeCompare(b.address));
  if (new Set(rows.map(row => row.address)).size !== rows.length) throw new Error('Duplicate frozen account');
  const content = sha256(canonicalJson(rows.map(row => [row.address, row.ownerProgram, row.slot, row.lamports, sha256(row.data)])));
  const [firstSlot, throughSlot] = [Math.min(...slots), Math.max(...slots)];
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    let added = 0;
    for (const row of rows)
      added += (await client.query(`INSERT INTO dusk_ingestion.frozen_deployment_accounts
          (cluster,program_id,idl_hash,protocol_revision,address,owner_program,account_type,wallet,market,slot,lamports,data,data_sha256)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`,
        [...frozenIdentity(pin), row.address, row.ownerProgram, row.accountType, row.wallet, row.market, row.slot,
          String(row.lamports), row.data, sha256(row.data)])).rowCount ?? 0;
    await client.query(`INSERT INTO dusk_ingestion.frozen_deployment_snapshots
        (cluster,program_id,idl_hash,protocol_revision,delegate_program_id,first_slot,through_slot,account_count,new_accounts,content_sha256)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [...frozenIdentity(pin), pin.leverageDelegate.programId, firstSlot, throughSlot, rows.length, added, content]);
    await client.query('COMMIT');
    return { added, content_sha256: content, account_count: rows.length, first_slot: String(firstSlot), through_slot: String(throughSlot) };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

type StoredAccount = { address: string; owner_program: string; account_type: string; wallet: string | null; market: string | null;
  slot: string; data: Buffer };

/** Current state of snapshot accounts, read in one RPC context. */
async function overlay(frozen: FrozenDeployment, rows: StoredAccount[], rpc: AccountRead) {
  if (!rows.length) return { slot: null as number | null, accounts: [] };
  const read = await rpc.getMultipleAccountsInfoAndContext(rows.map(row => new PublicKey(row.address)), { commitment: 'confirmed' });
  if (read.value.length !== rows.length) throw new Error('Frozen account read is incomplete');
  return {
    slot: read.context.slot,
    accounts: rows.map((row, index) => {
      const live = read.value[index];
      // Closed, or reassigned away from the frozen program: nothing left to exit.
      const open = live !== null && live.owner.toBase58() === row.owner_program && live.data.length > 0;
      return {
        address: row.address, accountType: row.account_type, wallet: row.wallet, market: row.market,
        // `layout` names the market layout the bytes decode with (19, or 17 for
        // an account still in the older layout; null when neither fits): decode
        // raw `data` only with that layout's SDK.
        snapshot: (() => { const decoded = decodeFrozenAccount(frozen, row.address, row.owner_program, row.data);
          return { slot: Number(row.slot), layout: decoded.layout, data: row.data.toString('base64'), decoded: decoded.decoded }; })(),
        live: open
          ? (() => { const decoded = decodeFrozenAccount(frozen, row.address, row.owner_program, live!.data);
            return { closed: false, layout: decoded.layout, data: live!.data.toString('base64'), decoded: decoded.decoded }; })()
          : { closed: true, layout: null, data: null, decoded: null },
      };
    }),
  };
}

async function snapshotHeader(db: Pool | PoolClient, frozen: FrozenDeployment) {
  // The latest capture names how fresh discovery is; accounts are every one ever stored.
  const header = await db.query<{ first_slot: string; through_slot: string; captures: number; stored: number; content_sha256: string; captured_at: Date }>(
    `SELECT s.first_slot::text,s.through_slot::text,s.content_sha256,s.captured_at,
       (SELECT count(*)::int FROM dusk_ingestion.frozen_deployment_snapshots x WHERE (x.cluster,x.program_id,x.idl_hash,x.protocol_revision)=($1,$2,$3,$4)) AS captures,
       (SELECT count(*)::int FROM dusk_ingestion.frozen_deployment_accounts a WHERE (a.cluster,a.program_id,a.idl_hash,a.protocol_revision)=($1,$2,$3,$4)) AS stored
     FROM dusk_ingestion.frozen_deployment_snapshots s
     WHERE s.cluster=$1 AND s.program_id=$2 AND s.idl_hash=$3 AND s.protocol_revision=$4 ORDER BY s.through_slot DESC LIMIT 1`,
    [...frozenIdentity(frozen.pin)]);
  const row = header.rows[0];
  if (!row) throw Object.assign(new Error('The frozen deployment snapshot has not been captured yet'), { status: 503 });
  return {
    firstSlot: Number(row.first_slot), throughSlot: Number(row.through_slot), captures: row.captures, accountCount: row.stored,
    contentSha256: row.content_sha256, capturedAt: row.captured_at.toISOString(),
  };
}

function identityPayload(pin: DuskPinnedProtocol) {
  return {
    status: 'frozen' as const, cluster: pin.cluster, protocolRevision: pin.revision,
    programId: pin.dusk.programId, idlSha256: pin.dusk.idlCanonicalSha256,
    leverageDelegateProgramId: pin.leverageDelegate.programId, leverageDelegateIdlSha256: pin.leverageDelegate.idlCanonicalSha256,
    sdk: '@omnipair/dusk-sdk@3.0.1',
  };
}

/** The frozen deployment's markets, at their current state. */
export async function readFrozenDeployment(db: Pool | PoolClient, rpc: AccountRead, frozen = frozenDeployment()) {
  const snapshot = await snapshotHeader(db, frozen);
  const rows = await db.query<StoredAccount>(`SELECT address,owner_program,account_type,wallet,market,slot::text,data
      FROM dusk_ingestion.frozen_deployment_accounts
      WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4 AND account_type='Market' ORDER BY address`,
    [...frozenIdentity(frozen.pin)]);
  const live = await overlay(frozen, rows.rows, rpc);
  return { schemaVersion: 'dusk-frozen-deployment.v1', deployment: identityPayload(frozen.pin), snapshot, sourceSlot: live.slot, markets: live.accounts };
}

/** Every frozen account of one wallet, at its current state, with the markets they belong to. */
export async function readFrozenOwner(owner: string, db: Pool | PoolClient, rpc: AccountRead, frozen = frozenDeployment()) {
  const wallet = new PublicKey(owner).toBase58();
  const snapshot = await snapshotHeader(db, frozen);
  const rows = await db.query<StoredAccount>(`SELECT address,owner_program,account_type,wallet,market,slot::text,data
      FROM dusk_ingestion.frozen_deployment_accounts
      WHERE cluster=$1 AND program_id=$2 AND idl_hash=$3 AND protocol_revision=$4 AND wallet=$5 ORDER BY account_type,address LIMIT $6`,
    [...frozenIdentity(frozen.pin), wallet, MAX_OWNER_ACCOUNTS + 1]);
  if (rows.rows.length > MAX_OWNER_ACCOUNTS) throw Object.assign(new Error('Too many frozen accounts for one read'), { status: 503 });
  const live = await overlay(frozen, rows.rows, rpc);
  return { schemaVersion: 'dusk-frozen-owner.v1', deployment: identityPayload(frozen.pin), snapshot, owner: wallet,
    sourceSlot: live.slot, accounts: live.accounts };
}
