/**
 * Pinned Dusk protocol artifacts.
 *
 * The historical lock fixes the event revision and first slot. The compatible
 * deployment records the verified current executable. Compatible upgrades update
 * its metadata and the quote-runtime artifacts while retaining the history lock.
 */

import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { PublicKey } from '@solana/web3.js';

export const DUSK_DEPLOYMENT_SCHEMA_VERSION = 'dusk-deployment.v2';

/** The envelope commitment the web app pins; not the daemon's ingestion one. */
export const DUSK_DEPLOYMENT_COMMITMENT = 'confirmed';

export interface DuskPinnedProgram {
  readonly name: string;
  readonly programId: string;
  readonly binarySha256: string;
  /** SHA-256 of the IDL file bytes, as pinned by the lock. */
  readonly idlRawSha256: string;
  /** SHA-256 of the recursively key-sorted canonical JSON. */
  readonly idlCanonicalSha256: string;
  readonly deployment: {
    readonly programData: string;
    readonly deploySlot: number;
    readonly upgradeAuthority: string | null;
    readonly allocatedBinaryBytes: number;
  };
}

export interface DuskPinnedProtocol {
  readonly revision: string;
  readonly cluster: string;
  readonly genesisHash: string;
  readonly dusk: DuskPinnedProgram;
  readonly leverageDelegate: DuskPinnedProgram;
  readonly historyFirstSlot: number;
}

/** Recursive key-sorted JSON, so a digest is independent of key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error('Cannot canonicalize an undefined JSON value');
  }
  return serialized;
}

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function protocolDir(): string {
  const configured = process.env.DUSK_PROTOCOL_DIR?.trim();
  if (configured) return resolve(configured);
  // dist/config → api → repository root.
  return resolve(__dirname, '../../../protocol');
}

interface LockProgram {
  name?: unknown;
  programId?: unknown;
  binary?: { sha256?: unknown };
  idl?: { path?: unknown; sha256?: unknown; canonicalSha256?: unknown };
  deployment?: unknown;
}

export function parseProgramDeployment(value: unknown,programId: string): DuskPinnedProgram['deployment'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Missing pinned deployment metadata');
  const raw=value as Record<string,unknown>;
  const publicKey=(value:unknown):string => {
    if (typeof value!=='string' || new PublicKey(value).toBase58()!==value) throw new Error('Invalid pinned deployment public key');
    return value;
  };
  const programData=publicKey(raw.programData);
  const expected=PublicKey.findProgramAddressSync([new PublicKey(programId).toBuffer()],new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'))[0].toBase58();
  const deploySlot=raw.deploySlot,allocatedBinaryBytes=raw.allocatedBinaryBytes;
  if (programData!==expected || typeof deploySlot!=='number' || !Number.isSafeInteger(deploySlot) || deploySlot<=0 || deploySlot>=Number.MAX_SAFE_INTEGER
      || typeof allocatedBinaryBytes!=='number' || !Number.isSafeInteger(allocatedBinaryBytes) || allocatedBinaryBytes<4 || allocatedBinaryBytes>16*1024*1024)
    throw new Error('Invalid pinned deployment address, slot or allocation');
  const upgradeAuthority=raw.upgradeAuthority===null ? null : publicKey(raw.upgradeAuthority);
  return {programData,deploySlot,upgradeAuthority,allocatedBinaryBytes};
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`protocol.lock.json is missing ${field}`);
  }
  return value;
}

function loadProgram(entry: LockProgram, root: string): DuskPinnedProgram {
  const name = requireString(entry.name, 'programs[].name');
  const programId = requireString(entry.programId, `programs[${name}].programId`);
  const binarySha256 = requireString(
    entry.binary?.sha256,
    `programs[${name}].binary.sha256`,
  );
  const idlPath = requireString(entry.idl?.path, `programs[${name}].idl.path`);
  const idlRawSha256 = requireString(
    entry.idl?.sha256,
    `programs[${name}].idl.sha256`,
  );

  // Current locks use protocol/idl; an archived byte-identical lock resolves
  // that prefix inside its own release directory. Older archives use a
  // revision-relative path under their parent archive directory.
  const absoluteIdlPath = idlPath.startsWith('protocol/')
    ? resolve(root, idlPath.slice('protocol/'.length))
    : resolve(root, '..', idlPath);
  const raw = readFileSync(absoluteIdlPath, 'utf8');
  const observedRawSha256 = sha256(raw);
  if (observedRawSha256 !== idlRawSha256) {
    throw new Error(
      `IDL ${idlPath} hashes to ${observedRawSha256} but the lock pins ${idlRawSha256}`,
    );
  }

  const parsed = JSON.parse(raw) as { address?: unknown };
  const idlCanonicalSha256=sha256(canonicalJson(parsed));
  if (entry.idl?.canonicalSha256!==idlCanonicalSha256 || !/^[0-9a-f]{64}$/.test(binarySha256))
    throw new Error('Protocol lock canonical IDL or binary hash is invalid');
  const declared = typeof parsed.address === 'string' ? parsed.address : '';
  if (declared !== programId) {
    throw new Error(
      `IDL ${idlPath} declares ${declared || 'no program address'}; the lock pins ${programId}`,
    );
  }

  return {
    name,
    programId,
    binarySha256,
    idlRawSha256,
    idlCanonicalSha256,
    deployment:parseProgramDeployment(entry.deployment,programId),
  };
}

let cached: DuskPinnedProtocol | undefined;

export function loadPinnedProtocol(): DuskPinnedProtocol {
  if (cached) return cached;

  return cached = loadProtocolAt(protocolDir());
}

function applyCompatibleProgram(pinned: DuskPinnedProgram, value: unknown): DuskPinnedProgram {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Missing compatible program deployment');
  const compatible = value as Record<string, unknown>;
  const { deploySlot, allocatedBinaryBytes, binarySha256 } = compatible;
  const original = pinned.deployment;
  if (
    compatible.programId !== pinned.programId ||
    compatible.idlCanonicalSha256 !== pinned.idlCanonicalSha256 ||
    typeof deploySlot !== 'number' ||
    !Number.isSafeInteger(deploySlot) ||
    deploySlot < original.deploySlot ||
    deploySlot >= Number.MAX_SAFE_INTEGER ||
    typeof allocatedBinaryBytes !== 'number' ||
    !Number.isSafeInteger(allocatedBinaryBytes) ||
    allocatedBinaryBytes < 4 ||
    allocatedBinaryBytes > 16 * 1024 * 1024 ||
    typeof binarySha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(binarySha256) ||
    (deploySlot === original.deploySlot &&
      (allocatedBinaryBytes !== original.allocatedBinaryBytes || binarySha256 !== pinned.binarySha256))
  ) throw new Error('Compatible deployment differs from the event revision or IDL');
  return {
    ...pinned,
    binarySha256,
    deployment: { ...original, deploySlot, allocatedBinaryBytes },
  };
}

let currentCached: DuskPinnedProtocol | undefined;

/** Last recorded compatible executables for the same IDL/event revision. The
 * historical lock remains the database identity and event cursor boundary. */
export function loadCurrentProtocol(): DuskPinnedProtocol {
  if (currentCached) return currentCached;
  const pinned = loadPinnedProtocol();
  const compatible = JSON.parse(
    readFileSync(resolve(protocolDir(), 'compatible-deployment.json'), 'utf8'),
  ) as Record<string, unknown>;
  if (compatible.eventRevision !== pinned.revision)
    throw new Error('Compatible deployment differs from the event revision or IDL');
  return currentCached = {
    ...pinned,
    dusk: applyCompatibleProgram(pinned.dusk, compatible),
    leverageDelegate: compatible.leverageDelegate == null
      ? pinned.leverageDelegate
      : applyCompatibleProgram(pinned.leverageDelegate, compatible.leverageDelegate),
  };
}

/** Load a checked, explicit release; never selects a network or revision implicitly. */
export function loadProtocolAt(root: string): DuskPinnedProtocol {
  const lockPath = resolve(root, 'protocol.lock.json');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    revision?: unknown;
    cluster?: { name?: unknown; genesisHash?: unknown };
    programs?: LockProgram[];
  };

  const programs = Array.isArray(lock.programs) ? lock.programs : [];
  const byName = new Map(
    programs
      .filter((entry) => typeof entry.name === 'string')
      .map((entry) => [entry.name as string, entry]),
  );

  const duskEntry = byName.get('dusk');
  const delegateEntry = byName.get('leverage_delegate');
  if (!duskEntry || !delegateEntry || programs.length!==2 || byName.size!==2) {
    throw new Error(
      'protocol.lock.json must pin both the dusk and leverage_delegate programs',
    );
  }

  const dusk=loadProgram(duskEntry,root),leverageDelegate=loadProgram(delegateEntry,root);
  const cluster = requireString(lock.cluster?.name, 'cluster.name');
  const genesisHash = requireString(lock.cluster?.genesisHash, 'cluster.genesisHash');
  const genesisByCluster: Record<string, string> = {
    devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  };
  if (genesisByCluster[cluster] !== genesisHash)
    throw new Error('Protocol lock must identify the exact supported Solana cluster and genesis');
  const pin = {
    revision: requireString(lock.revision, 'revision'),
    cluster,
    genesisHash,
    dusk,
    leverageDelegate,
    historyFirstSlot:Math.max(dusk.deployment.deploySlot,leverageDelegate.deployment.deploySlot)+1,
  };
  return pin;
}

/** The lock's release status: `deployed` once both programs were verified on
 * chain by `api/scripts/pin-dusk-release.mjs promote`; `candidate` for a
 * release pinned before its programs exist. */
export function protocolLockStatus(root: string = protocolDir()): string {
  const lock = JSON.parse(readFileSync(resolve(root, 'protocol.lock.json'), 'utf8')) as { status?: unknown };
  return typeof lock.status === 'string' ? lock.status : 'unknown';
}

/**
 * Production never serves a pin whose programs are not verified on chain: a
 * merged candidate must not point anything at a program that does not exist.
 * `DUSK_ALLOW_CANDIDATE_PROTOCOL=1` admits one for a deliberate rehearsal
 * outside production; it is never set by the deployment.
 */
export function assertServableProtocol(env: NodeJS.ProcessEnv = process.env, root: string = protocolDir()): void {
  const lock = JSON.parse(readFileSync(resolve(root, 'protocol.lock.json'), 'utf8')) as {
    revision?: unknown; programs?: { name?: unknown; programId?: unknown; idl?: { canonicalSha256?: unknown } }[];
  };
  // The task environment names the identity it expects this image to serve.
  // An image whose lock pins another program, IDL or revision never serves it.
  const dusk = lock.programs?.find(program => program.name === 'dusk');
  for (const [name, pinned] of [['DUSK_PROGRAM_ID', dusk?.programId], ['DUSK_IDL_HASH', dusk?.idl?.canonicalSha256],
    ['DUSK_PROTOCOL_REVISION', lock.revision]] as const) {
    const expected = env[name]?.trim();
    if (expected && expected !== pinned)
      throw new Error(`${name} ${expected} differs from the protocol lock (${String(pinned)}); this image serves only its own pin`);
  }
  const status = protocolLockStatus(root);
  if (status === 'deployed' || env.NODE_ENV !== 'production' || env.DUSK_ALLOW_CANDIDATE_PROTOCOL === '1') return;
  const revision = lock.revision;
  throw new Error(`Protocol pin ${String(revision)} is ${status}: its programs are not verified on chain. `
    + 'Promote it with api/scripts/pin-dusk-release.mjs promote before serving production.');
}

export interface DuskApiConfig {
  readonly network: string;
  readonly rpcUrl: string;
  readonly buildRevision: string;
  /** Pins which market the deployment presents as primary; see below. */
  readonly primaryMarket: string | null;
}

export function duskApiConfig(): DuskApiConfig {
  assertServableProtocol();
  const pinned = loadPinnedProtocol();
  const network = process.env.DUSK_CLUSTER?.trim() || pinned.cluster;
  if (network !== pinned.cluster) throw new Error('DUSK_CLUSTER differs from the protocol lock');
  const rpcUrl = process.env.DUSK_RPC_URL?.trim();
  if (!rpcUrl) throw new Error('DUSK_RPC_URL is required');

  return {
    network,
    rpcUrl,
    buildRevision:
      process.env.DUSK_BUILD_REVISION?.trim() ||
      process.env.RAILWAY_GIT_COMMIT_SHA?.trim() ||
      `${pinned.revision}-unversioned`,
    // Without this the primary market is whichever account
    // getProgramAccounts happens to return first, so creating a market can
    // silently repoint the deployment -- its default pair, and every script
    // that reads config.primaryMarket -- at the new one.
    primaryMarket: process.env.DUSK_PRIMARY_MARKET?.trim() || null,
  };
}
