/** Pins one Dusk release bundle as the active protocol identity.
 *
 *   node api/scripts/pin-dusk-release.mjs candidate DUSK_CHECKOUT BUNDLE_DIR SDK_TGZ REVISION
 *   node api/scripts/pin-dusk-release.mjs promote   DUSK_CHECKOUT BUNDLE_DIR SDK_TGZ REVISION
 *
 * DUSK_CHECKOUT is a clean omnipair/dusk checkout at the bundle's commit.
 * BUNDLE_DIR is that commit's `dusk-mainnet-release-<commit>` release-build
 * artifact. SDK_TGZ is the SDK packed from the same commit (`npm pack` in
 * packages/dusk-sdk) or, once published, the registry tarball.
 *
 * `candidate` pins a release that is not deployed yet. Both program IDs must
 * still be empty at a finalized slot; that slot is recorded as the lower bound
 * of the deployment slot, and the lock says `"status": "candidate"`. The
 * daemon, the API and the CDK services stack refuse a candidate pin in
 * production, so a merged candidate cannot point anything at a program that
 * does not exist.
 *
 * `promote` reads both deployed programs, their ProgramData and their IDL
 * accounts at finalized commitment, requires the exact release bytes and IDLs,
 * and records the real deployment slots. Only this mode writes
 * `"status": "deployed"`.
 *
 * Both modes need DUSK_RPC_URL (a mainnet RPC). Neither signs, deploys,
 * migrates a database or publishes anything. A deployed pin with different
 * program IDs is archived under protocol/archive/<revision>/ first.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// The API's own dependency, so this runs with only `npm ci` in api/.
const { Connection, PublicKey } = createRequire(resolve(root, 'api/package.json'))('@solana/web3.js');
const [mode, sourceArg, bundleArg, sdkArg, revision] = process.argv.slice(2);
assert.ok(['candidate', 'promote'].includes(mode) && sourceArg && bundleArg && sdkArg && /^mainnet-\d{4}-\d{2}-\d{2}$/.test(revision ?? ''),
  'Usage: pin-dusk-release.mjs candidate|promote DUSK_CHECKOUT BUNDLE_DIR SDK_TGZ mainnet-YYYY-MM-DD');
const source = resolve(sourceArg), sdk = resolve(sdkArg);
const { readBundle, verifyOnChain, idlHash, CONFIG, LOADER } =
  await import(pathToFileURL(resolve(source, 'scripts/release/artifacts.mjs')));
const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
const bundle = readBundle(resolve(bundleArg));
const commit = bundle.manifest.sourceCommit;
assert.equal(git('rev-parse', 'HEAD'), commit, 'Dusk checkout is not at the bundle commit');
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Dusk checkout must be clean');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
// The packed SDK's files, read in-process: a `tar` subprocess reads a
// Windows drive letter as a remote host.
const sdkFiles = (() => {
  const archive = gunzipSync(readFileSync(sdk)), files = new Map();
  const text = (from, to) => archive.subarray(from, to).toString('utf8').replace(/\0.*$/s, '');
  for (let at = 0; at + 512 <= archive.length;) {
    const header = archive.subarray(at, at + 512);
    if (header.every(byte => byte === 0)) break;
    const name = [text(at + 345, at + 500), text(at, at + 100)].filter(Boolean).join('/');
    const size = parseInt(text(at + 124, at + 136).trim() || '0', 8);
    assert.ok(Number.isSafeInteger(size) && size >= 0, 'Invalid SDK archive entry');
    if (['0', '\0', ''].includes(text(at + 156, at + 157) || '')) files.set(name, archive.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
})();
const packed = path => {
  const bytes = sdkFiles.get(path);
  assert.ok(bytes, `SDK archive has no ${path}`);
  return bytes;
};

// The SDK carries the same interfaces as the bundle.
const pkg = JSON.parse(packed('package/package.json').toString());
assert.equal(pkg.name, '@omnipair/dusk-sdk');
assert.equal(pkg.version, bundle.manifest.version, 'SDK version differs from the release bundle');
for (const [name, file] of [['dusk', 'idl_v2.json'], ['leverage_delegate', 'idl_delegate.json']]) {
  const shipped = JSON.parse(packed(`package/dist/${file}`).toString());
  const built = json(resolve(bundle.directory, bundle.manifest.programs[name].idl.file));
  assert.equal(idlHash(shipped), idlHash(built), `SDK ${file} differs from the release IDL`);
}
let sdkPublished = false;
if (mode === 'promote') {
  const registry = await fetch(`https://registry.npmjs.org/@omnipair%2Fdusk-sdk/${pkg.version}`, { signal: AbortSignal.timeout(30_000) });
  if (registry.ok) {
    const published = await registry.json();
    assert.equal(published.dist.integrity, 'sha512-' + createHash('sha512').update(readFileSync(sdk)).digest('base64'),
      'The registry SDK differs from SDK_TGZ');
    sdkPublished = true;
  } else if (process.env.DUSK_ALLOW_UNPUBLISHED_SDK !== '1') {
    assert.fail(`@omnipair/dusk-sdk@${pkg.version} is not published. Set DUSK_ALLOW_UNPUBLISHED_SDK=1 to keep the vendored tarball.`);
  }
}

assert.ok(process.env.DUSK_RPC_URL, 'DUSK_RPC_URL (mainnet) is required');
const rpc = new Connection(process.env.DUSK_RPC_URL, 'finalized');
assert.equal(await rpc.getGenesisHash(), CONFIG.genesisHash, 'RPC is not mainnet');

const protocol = resolve(root, 'protocol');
const old = json(resolve(protocol, 'protocol.lock.json'));
assert.equal(old.cluster.name, 'mainnet-beta');
const oldIds = Object.fromEntries(old.programs.map(row => [row.name, row.programId]));
const programs = [];
let payload, boundSlot, blockTime;
// The current on-chain ProgramData slot per program (promote only): the
// compatible deployment records it, while the lock keeps the deploy slot.
const programDataSlots = new Map();
if (mode === 'candidate') {
  // Lower bound: both programs are absent at this finalized slot, so neither
  // can have been deployed at or before it.
  const read = await rpc.getMultipleAccountsInfoAndContext(
    Object.values(bundle.manifest.programs).map(row => new PublicKey(row.id)), { commitment: 'finalized' });
  assert.ok(read.value.every(account => account === null), 'A program already exists: use promote');
  boundSlot = read.context.slot;
  blockTime = Math.floor(Date.now() / 1000);
  for (const [name, row] of Object.entries(bundle.manifest.programs)) {
    const binary = readFileSync(resolve(bundle.directory, row.binary.file));
    if (name === 'dusk') payload = binary;
    programs.push(programRow(name, row, sha(binary), {
      deploySlot: boundSlot, upgradeAuthority: CONFIG.deployer, allocatedBinaryBytes: binary.length,
    }));
  }
} else {
  const before = await verifyOnChain(rpc, bundle, false);
  for (const [name, row] of Object.entries(bundle.manifest.programs)) {
    const program = new PublicKey(row.id), programData = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER)[0];
    const read = await rpc.getAccountInfo(programData, 'finalized');
    const allocated = read.data.subarray(45);
    const authority = new PublicKey(read.data.subarray(13, 45)).toBase58();
    if (name === 'dusk') payload = allocated;
    const checked = before.programs.find(entry => entry.name === name);
    // ProgramData records the LAST deploy. History starts at the first one, so
    // an upgrade after it would silently drop earlier events: refuse instead.
    // Anyone can list the ProgramData address in a transaction, so only a
    // successful upgradeable-loader deploy or upgrade OF THIS ProgramData counts.
    const changes = [];
    for (let page = await rpc.getSignaturesForAddress(programData, { limit: 1000 }, 'finalized'); page.length;) {
      for (const entry of page.filter(row => row.err === null)) {
        const tx = await rpc.getParsedTransaction(entry.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
        // An unreadable transaction could be an upgrade: never assume it is not.
        assert.ok(tx, `${name}: transaction ${entry.signature} naming its ProgramData is unavailable; retry with another RPC`);
        const instructions = [...(tx?.transaction.message.instructions ?? []),
          ...(tx?.meta?.innerInstructions ?? []).flatMap(inner => inner.instructions)];
        for (const instruction of instructions)
          if (instruction.programId.equals(LOADER) && ['deployWithMaxDataLen', 'upgrade'].includes(instruction.parsed?.type)
            && instruction.parsed?.info?.programDataAccount === programData.toBase58())
            changes.push({ slot: entry.slot, type: instruction.parsed.type });
      }
      if (page.length < 1000) break;
      page = await rpc.getSignaturesForAddress(programData, { limit: 1000, before: page.at(-1).signature }, 'finalized');
    }
    const deploys = changes.filter(change => change.type === 'deployWithMaxDataLen'), upgrades = changes.filter(change => change.type === 'upgrade');
    assert.equal(deploys.length, 1, `${name}: expected exactly one finalized deployment of its ProgramData, found ${deploys.length}`);
    assert.equal(upgrades.length, 0,
      `${name} was upgraded after its first deployment at slot ${deploys[0].slot}; pin that deployment and record the upgrade in compatible-deployment.json`);
    // ExtendProgram also moves the ProgramData slot without changing the code:
    // the history starts after the deployment transaction itself.
    assert.ok(deploys[0].slot <= Number(checked.deploymentSlot), `${name}: deployment transaction follows its ProgramData slot`);
    programDataSlots.set(name, Number(checked.deploymentSlot));
    programs.push(programRow(name, row, sha(allocated), {
      deploySlot: deploys[0].slot, upgradeAuthority: authority, allocatedBinaryBytes: allocated.length,
    }));
  }
  const after = await verifyOnChain(rpc, bundle, false);
  assert.deepEqual(after.programs.map(row => [row.name, row.deploymentSlot]), before.programs.map(row => [row.name, row.deploymentSlot]),
    'A deployment changed during the read');
  boundSlot = Math.max(...programs.map(row => row.deployment.deploySlot));
  blockTime = await rpc.getBlockTime(boundSlot);
  assert.ok(blockTime !== null, 'Deployment slot has no block time');
}

function programRow(name, row, binarySha256, deployment) {
  const idlBytes = readFileSync(resolve(bundle.directory, row.idl.file));
  const programData = PublicKey.findProgramAddressSync([new PublicKey(row.id).toBuffer()], LOADER)[0].toBase58();
  assert.ok(Number.isSafeInteger(deployment.deploySlot) && deployment.deploySlot > 0);
  return {
    name, programId: row.id, binary: { path: 'on-chain (mainnet-beta)', sha256: binarySha256 },
    idl: { path: `protocol/idl/${name}.json`, sha256: sha(idlBytes), canonicalSha256: idlHash(JSON.parse(idlBytes)), bytes: idlBytes },
    deployment: { programData, ...deployment },
  };
}

// A deployed pin for other programs moves to the archive before anything is
// written. A candidate is replaced: nothing was ever deployed under it.
const archived = ['protocol.lock.json', 'compatible-deployment.json', 'mainnet-price-references.json', 'idl/dusk.json',
  'idl/leverage_delegate.json', 'quote-runtime/README.md', 'quote-runtime/manifest.json', 'quote-runtime/dusk.so',
  'quote-runtime/feature-set.json'];
const replacesPrograms = programs.some(row => oldIds[row.name] !== row.programId);
if (old.status === 'deployed' && old.revision !== revision) {
  const archive = resolve(protocol, 'archive', old.revision);
  for (const path of archived) {
    const dest = resolve(archive, path);
    if (existsSync(dest)) assert.ok(readFileSync(dest).equals(readFileSync(resolve(protocol, path))), `Archive differs: ${path}`);
  }
  for (const path of archived) {
    const dest = resolve(archive, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(resolve(protocol, path), dest);
  }
} else {
  assert.ok(old.status !== 'deployed' || !replacesPrograms, 'A deployed pin needs a new revision before its programs change');
}

for (const row of programs) writeFileSync(resolve(protocol, `idl/${row.name}.json`), row.idl.bytes);
const rows = programs.map(({ idl: { bytes, ...idl }, ...row }) => ({ ...row, idl }));
const lock = {
  $schema: './protocol/schemas/protocol-lock.schema.json', schemaVersion: 1, revision,
  status: mode === 'promote' ? 'deployed' : 'candidate',
  generatedAt: new Date().toISOString(),
  source: {
    repository: CONFIG.repository, branch: mode === 'promote' ? 'main' : git('rev-parse', '--abbrev-ref', 'HEAD'), gitCommit: commit,
    note: mode === 'promote'
      ? 'Finalized ProgramData payloads, both on-chain IDLs and the upgrade authority match the release bundle. Historical revisions retain their own identity.'
      : `Not deployed. Both program IDs were empty at finalized slot ${boundSlot}, recorded as the lower bound of each deploySlot. Production refuses this pin until promote replaces it.`,
  },
  cluster: { name: CONFIG.cluster, genesisHash: CONFIG.genesisHash },
  programs: rows,
  sdk: { package: pkg.name, version: pkg.version, sha256: sha(readFileSync(sdk)), published: sdkPublished },
};
save(resolve(protocol, 'protocol.lock.json'), lock);
const dusk = rows.find(row => row.name === 'dusk'), delegate = rows.find(row => row.name === 'leverage_delegate');
const compatible = row => ({ programId: row.programId, idlCanonicalSha256: row.idl.canonicalSha256, sourceCommit: commit,
  deploySlot: programDataSlots.get(row.name) ?? row.deployment.deploySlot, binarySha256: row.binary.sha256, allocatedBinaryBytes: row.deployment.allocatedBinaryBytes });
save(resolve(protocol, 'compatible-deployment.json'), { eventRevision: revision, ...compatible(dusk), leverageDelegate: compatible(delegate) });
const refs = json(resolve(protocol, 'mainnet-price-references.json'));
save(resolve(protocol, 'mainnet-price-references.json'), { ...refs, programId: dusk.programId, idlSha256: dusk.idl.canonicalSha256,
  protocolRevision: revision, effectiveFrom: new Date(blockTime * 1000).toISOString() });
writeFileSync(resolve(protocol, 'quote-runtime/dusk.so'), payload);
const features = readFileSync(resolve(protocol, 'quote-runtime/feature-set.json'));
save(resolve(protocol, 'quote-runtime/manifest.json'), { schemaVersion: 'dusk-quote-runtime.v1', programId: dusk.programId,
  programBinarySha256: dusk.binary.sha256, payloadSha256: sha(payload), payloadBytes: payload.length,
  allocatedBinaryBytes: dusk.deployment.allocatedBinaryBytes, sourceCommit: commit, featureSetSha256: sha(features) });

// Stored-history reads only accept archives of the same programs.
const historyPath = resolve(protocol, 'history-revisions.json');
const history = json(historyPath);
save(historyPath, { ...history, releases: history.releases.filter(entry => {
  const pin = json(resolve(protocol, 'archive', entry.revision, 'protocol.lock.json'));
  return pin.programs.every(row => row.programId === rows.find(next => next.name === row.name)?.programId);
}) });

const constants = resolve(root, 'indexer/crates/dusk-ingestion/src/lib.rs');
let code = readFileSync(constants, 'utf8');
const replace = (name, value) => {
  const pattern = new RegExp(`(pub const ${name}: &str =\\s*)"[^"]+";`);
  assert.ok(pattern.test(code), `Missing Rust pin ${name}`);
  code = code.replace(pattern, `$1"${value}";`);
};
replace('PROTOCOL_REVISION', revision);
for (const [prefix, row] of [['DUSK', dusk], ['LEVERAGE_DELEGATE', delegate]]) {
  replace(`${prefix}_PROGRAM_ID`, row.programId);
  replace(`${prefix}_IDL_RAW_SHA256`, row.idl.sha256);
  replace(`${prefix}_IDL_SHA256`, row.idl.canonicalSha256);
}
writeFileSync(constants, code);

console.log(JSON.stringify({
  mode, status: lock.status, revision, sourceCommit: commit, sdkVersion: pkg.version, sdkPublished,
  replayFirstSlot: Math.max(...rows.map(row => row.deployment.deploySlot)) + 1,
  archived: old.status === 'deployed' && old.revision !== revision ? old.revision : null, programs: rows,
}, null, 2));
