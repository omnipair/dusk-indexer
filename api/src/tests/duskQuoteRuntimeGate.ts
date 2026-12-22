/** When the SBF-executing tests can run.
 *
 * Those tests execute a vendored `quote-runtime/dusk.so` in LiteSVM against
 * captured banks. They run unchanged when that binary is the one the protocol
 * lock pins, and skip explicitly otherwise (for example a candidate lock whose
 * release binary is not pinned yet). Never skips on a load failure: a missing
 * LiteSVM binding on a supported platform still fails loudly.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const activeProtocolRoot = resolve(__dirname, '../../../protocol');

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const short = (hash: unknown) => typeof hash === 'string' ? `${hash.slice(0, 12)}…` : 'none';

/** Why `root/quote-runtime` is not the binary that `root/protocol.lock.json`
 * pins for Dusk, or null when it is. The lock's own binary is accepted, and so
 * is a same-revision `compatible-deployment.json` upgrade of the same program
 * (the executable the deployment envelope then reports). */
export function quoteRuntimeMismatch(root = activeProtocolRoot): string | null {
  const lock = JSON.parse(readFileSync(resolve(root, 'protocol.lock.json'), 'utf8')) as {
    revision: string; status?: string; programs: { name: string; programId: string; binary: { sha256: string } }[];
  };
  const dusk = lock.programs.find(program => program.name === 'dusk');
  if (!dusk) return `${lock.revision} lock pins no dusk program`;
  // A candidate's banks are recaptured for the deployed binary at promotion
  // (api/scripts/pin-dusk-release.mjs promote); until then they cannot match.
  if (lock.status !== undefined && lock.status !== 'deployed')
    return `the ${lock.revision} lock is a ${lock.status}; its SBF banks are recaptured when it is promoted`;
  const accepted = new Set([dusk.binary.sha256]);
  const compatiblePath = resolve(root, 'compatible-deployment.json');
  if (existsSync(compatiblePath)) {
    const compatible = JSON.parse(readFileSync(compatiblePath, 'utf8')) as { eventRevision?: string; programId?: string; binarySha256?: string };
    if (compatible.eventRevision === lock.revision && compatible.programId === dusk.programId && compatible.binarySha256)
      accepted.add(compatible.binarySha256);
  }
  const directory = resolve(root, 'quote-runtime');
  const manifest = JSON.parse(readFileSync(resolve(directory, 'manifest.json'), 'utf8')) as {
    programId: string; programBinarySha256: string; payloadSha256: string; allocatedBinaryBytes: number;
  };
  const payload = readFileSync(resolve(directory, 'dusk.so'));
  const allocated = Number.isSafeInteger(manifest.allocatedBinaryBytes) && manifest.allocatedBinaryBytes >= payload.length
    ? sha256(Buffer.concat([payload, Buffer.alloc(manifest.allocatedBinaryBytes - payload.length)])) : null;
  if (manifest.programId === dusk.programId && sha256(payload) === manifest.payloadSha256
    && allocated === manifest.programBinarySha256 && accepted.has(allocated)) return null;
  return `the vendored quote runtime (program ${manifest.programId}, binary ${short(allocated)}) is not the binary the `
    + `${lock.revision} ${lock.status ?? ''} lock pins (program ${dusk.programId}, binary ${short(dusk.binary.sha256)}); `
    + 'pin the release dusk.so and recapture these SBF banks';
}

/** LiteSVM's published native targets, as `${process.platform}-${process.arch}`. */
function liteSvmPlatforms(): Set<string> | null {
  try {
    const manifest = JSON.parse(readFileSync(require.resolve('litesvm/package.json'), 'utf8')) as { napi?: { targets?: string[] } };
    const arch: Record<string, string> = { x86_64: 'x64', aarch64: 'arm64' };
    const os: Record<string, string> = { 'apple-darwin': 'darwin', 'unknown-linux-gnu': 'linux', 'unknown-linux-musl': 'linux', 'pc-windows-msvc': 'win32' };
    return new Set((manifest.napi?.targets ?? []).flatMap(target => {
      const [cpu, ...rest] = target.split('-');
      return arch[cpu] && os[rest.join('-')] ? [`${os[rest.join('-')]}-${arch[cpu]}`] : [];
    }));
  } catch { return null; }
}

/** The skip reason for an SBF test file bound to `root`'s lock, or false. */
export function sbfSkip(root = activeProtocolRoot): string | false {
  const mismatch = quoteRuntimeMismatch(root);
  if (mismatch) return `SBF test skipped: ${mismatch}`;
  const platforms = liteSvmPlatforms(), platform = `${process.platform}-${process.arch}`;
  if (platforms && !platforms.has(platform))
    return `SBF test skipped: LiteSVM publishes no native binding for ${platform} (only ${[...platforms].sort().join(', ')})`;
  return false;
}

/** Load a LiteSVM-backed module only when its tests will run. */
export function unlessSkipped<T>(skip: string | false, load: () => T): T {
  return skip ? ({} as T) : load();
}
