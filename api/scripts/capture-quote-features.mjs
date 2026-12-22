// The native quote runtime's feature set: the installed LiteSVM's default
// active features plus Dusk's strict runtime feature at slot 0, built exactly
// as Dusk's own LiteSVM suite builds it (tests/v2-final-smoke.test.ts). Also
// proves that the pinned Dusk binary loads under the pinned set: mainnet only
// deploys SBPF v3, and a runtime that cannot load the binary cannot quote.
//
//   node api/scripts/capture-quote-features.mjs          # check (CI)
//   node api/scripts/capture-quote-features.mjs --write  # rewrite feature-set.json and the manifest hash
//
// LiteSVM has no Windows build: run it on Linux or macOS.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { FeatureSet, LiteSVM } from 'litesvm';
import { address, getAddressDecoder, getAddressEncoder } from '@solana/kit';

const require = createRequire(import.meta.url);
const directory = new URL('../../protocol/quote-runtime/', import.meta.url);
const STRICT_RUNTIME_FEATURE = 'Eoh7e1sDqtyPtuiWAhBNSJinvtJWTTDgeUMRi3RF8zWS';
const FEATURE_PROGRAM = 'Feature111111111111111111111111111111111111';
const version = require('litesvm/package.json').version;
const decoder = getAddressDecoder(), encoder = getAddressEncoder();

function capture() {
  const svm = new LiteSVM(), probe = new FeatureSet();
  const features = new Map();
  for (const id of probe.getInactiveFeatures()) {
    const key = decoder.decode(id);
    const account = svm.getAccount(address(key));
    if (account.exists && account.programAddress === FEATURE_PROGRAM && account.data.length === 9 && account.data[0] === 1)
      features.set(key, Buffer.from(account.data).readBigUInt64LE(1).toString());
  }
  features.set(STRICT_RUNTIME_FEATURE, '0');
  return [...features].sort(([a], [b]) => a.localeCompare(b)).map(([key, slot]) => ({ address: key, slot }));
}

function loads(features, binary, programId) {
  const set = new FeatureSet();
  for (const feature of features) set.activate(encoder.encode(address(feature.address)), BigInt(feature.slot));
  const svm = new LiteSVM().withFeatureSet(set).withBuiltins().withDefaultPrograms();
  svm.addProgram(address(programId), binary);
}

const features = capture();
const pinned = JSON.parse(readFileSync(new URL('feature-set.json', directory), 'utf8'));
const manifest = JSON.parse(readFileSync(new URL('manifest.json', directory), 'utf8'));
const binary = readFileSync(new URL('dusk.so', directory));
if (process.argv.includes('--write')) {
  const document = { schemaVersion: 'dusk-quote-features.v1', source: `Dusk strict offline runtime (litesvm ${version})`, features };
  const bytes = Buffer.from(`${JSON.stringify(document, null, 2)}\n`);
  loads(features, binary, manifest.programId);
  writeFileSync(new URL('feature-set.json', directory), bytes);
  manifest.featureSetSha256 = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(new URL('manifest.json', directory), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Wrote ${features.length} features (litesvm ${version}); the pinned binary loads.`);
  process.exit(0);
}
const same = JSON.stringify(pinned.features.map(f => [f.address, f.slot]).sort())
  === JSON.stringify(features.map(f => [f.address, f.slot]));
let loadError;
try { loads(pinned.features, binary, manifest.programId); } catch (error) { loadError = error; }
console.log(`litesvm ${version}: ${features.length} strict features; pinned ${pinned.features.length} (${pinned.source}); `
  + `match=${same}; pinned binary loads=${!loadError}`);
if (loadError) console.error(`The pinned binary does not load under the pinned features: ${loadError.message ?? loadError}`);
if (!same) {
  const pinnedSet = new Set(pinned.features.map(f => f.address)), now = new Set(features.map(f => f.address));
  console.error(`Missing from the pin: ${features.filter(f => !pinnedSet.has(f.address)).map(f => `${f.address}@${f.slot}`).join(', ') || 'none'}`);
  console.error(`Only in the pin: ${pinned.features.filter(f => !now.has(f.address)).map(f => f.address).join(', ') || 'none'}`);
  console.error('Run with --write on Linux or macOS to recapture.');
}
process.exit(same && !loadError ? 0 : 1);
