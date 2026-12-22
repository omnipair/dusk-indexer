import { readFileSync } from 'node:fs';

export function browserOriginsFor(config: Pick<ReleaseConfig, 'browserOrigins'>): readonly string[] {
  const configured = config.browserOrigins ?? ['https://beta.omnipair.fi'];
  if (!Array.isArray(configured) || !configured.length) throw new Error('Invalid existing browser origins');
  // Older release files include beta and verified previews but predate the V2 domain.
  return [...new Set([...configured, 'https://v2.omnipair.fi'])];
}

export interface KmsIdentity {
  readonly keyArn: string;
  readonly publicKey: string;
}

export interface ReleaseConfig {
  readonly account: string;
  readonly primaryRegion: string;
  readonly indexerRegion: string;
  readonly apiCertificateArn: string;
  readonly browserOrigins?: readonly string[];
  /** Third-party browser apps admitted to the API, each with its own live
   * socket budget (1-32; all partners together at most 32). Becomes the API's
   * DUSK_PARTNER_ORIGINS. Never one of browserOrigins: that would cap the webapp. */
  readonly partnerOrigins?: Readonly<Record<string, number>>;
  /** Owner-created market selected for the shadow hLP recovery profile. */
  readonly hlpRecoveryMarket?: string;
  readonly kms: Readonly<Record<string, KmsIdentity>>;
  /** The fresh deployment's fleet, run beside the original one (which keeps
   * serving the frozen deployment and its app). Its stacks are synthesized
   * only when this is set. */
  readonly freshFleet?: {
    readonly apiHostname: string;
    readonly grpcHostname: string;
    /** ACM certificate in the primary region covering both hostnames. */
    readonly certificateArn: string;
    /** Browser apps allowed to call it; default https://v2.omnipair.fi. */
    readonly browserOrigins?: readonly string[];
    /** Its keepers' own wallets: fresh KMS keys, never the original fleet's.
     * Its keepers run only when this is set. */
    readonly kms?: Readonly<Record<string, KmsIdentity>>;
    /** A market of the fresh deployment for its hLP recovery keeper. */
    readonly hlpRecoveryMarket?: string;
  };
}

export interface FleetSettings {
  readonly namespace?: string;
  readonly apiHostname?: string;
  readonly grpcHostname?: string;
  readonly certificateArn?: string;
  readonly browserOrigins?: readonly string[];
  /** Keeper wallets of this fleet. A fleet beside the original one never
   * falls back to the original's wallets or hLP market. */
  readonly kms?: Readonly<Record<string, KmsIdentity>>;
  readonly hlpRecoveryMarket?: string;
}

/** The original fleet keeps the frozen deployment it was released with. */
export const FROZEN_PROTOCOL_LOCK = new URL('../../../../protocol/archive/mainnet-2026-11-19/protocol.lock.json', import.meta.url);
/** The fresh fleet's own Cloud Map namespace, beside the original's. */
export const FRESH_FLEET_NAMESPACE = 'dusk-v2.internal';

export interface ServiceSpec {
  readonly name: string;
  readonly replicas: number;
  readonly sourcePublicSettings: Readonly<Record<string, string>>;
  readonly entrypoint: string | null;
}

export interface ParitySpec {
  readonly services: readonly ServiceSpec[];
  readonly database: { readonly pinnedImage: string };
  readonly sizing: { readonly services: Readonly<Record<string, {
    readonly vcpu: number;
    readonly memoryGiB: number;
  }>> };
}

export const SIGNING_PROFILES = ['lending', 'leverage', 'hlp-recovery', 'auction-arbitrage', 'lifecycle'] as const;

/** The protocol identity every service runs: read from the vendored lock, so
 * the stack and the images built from the same commit can never disagree. */
export interface ProtocolIdentity {
  readonly status: string;
  readonly revision: string;
  readonly cluster: string;
  readonly programId: string;
  readonly idlHash: string;
  readonly delegateProgramId: string;
}

export function loadProtocolIdentity(path: URL = new URL('../../../../protocol/protocol.lock.json', import.meta.url)): ProtocolIdentity {
  const lock = JSON.parse(readFileSync(path, 'utf8')) as {
    status?: unknown; revision?: unknown; cluster?: { name?: unknown };
    programs?: { name?: unknown; programId?: unknown; idl?: { canonicalSha256?: unknown } }[];
  };
  const program = (name: string) => lock.programs?.find(row => row.name === name);
  const dusk = program('dusk'), delegate = program('leverage_delegate');
  const identity = {
    status: String(lock.status ?? 'unknown'), revision: String(lock.revision ?? ''), cluster: String(lock.cluster?.name ?? ''),
    programId: String(dusk?.programId ?? ''), idlHash: String(dusk?.idl?.canonicalSha256 ?? ''), delegateProgramId: String(delegate?.programId ?? ''),
  };
  if (identity.cluster !== 'mainnet-beta' || !/^mainnet-\d{4}-\d{2}-\d{2}$/.test(identity.revision)
    || ![identity.programId, identity.delegateProgramId].every(id => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(id))
    || !/^[0-9a-f]{64}$/.test(identity.idlHash))
    throw new Error('protocol/protocol.lock.json does not pin a mainnet Dusk release');
  return identity;
}

/**
 * The services stack deploys only a release whose programs were verified on
 * chain (`status: deployed`, written by api/scripts/pin-dusk-release.mjs
 * promote). A candidate pin synthesizes only with the explicit context
 * `allowCandidateProtocol=true`, which CI uses to test the template and which a
 * production deploy never passes.
 */
export function assertDeployableProtocol(identity: ProtocolIdentity, allowCandidate: boolean): void {
  if (identity.status === 'deployed' || allowCandidate) return;
  throw new Error(`Protocol pin ${identity.revision} is ${identity.status}; its programs are not verified on chain. `
    + 'Promote it before deploying services (or pass -c allowCandidateProtocol=true to synthesize only).');
}

export function loadParity(): ParitySpec {
  return JSON.parse(readFileSync(new URL('../../railway-parity.json', import.meta.url), 'utf8')) as ParitySpec;
}

export function validateConfig(config: ReleaseConfig): void {
  if (!/^\d{12}$/.test(config.account)) throw new Error('Expected AWS account ID');
  if (config.primaryRegion !== 'ap-southeast-1' || config.indexerRegion !== 'us-west-2')
    throw new Error('Compute regions must match the captured Railway locations');
  if (!config.apiCertificateArn.startsWith(`arn:aws:acm:${config.primaryRegion}:${config.account}:certificate/`))
    throw new Error('API certificate must belong to the primary region and account');
  const browserOrigins = browserOriginsFor(config);
  if (browserOrigins.some(origin => {
    try { const url = new URL(origin); return url.protocol !== 'https:' || url.origin !== origin || url.hostname.includes('*'); }
    catch { return true; }
  })) throw new Error('Browser origins must be exact HTTPS origins');
  for (const [origin, sockets] of Object.entries(config.partnerOrigins ?? {})) {
    let exact = false;
    try { const url = new URL(origin); exact = url.protocol === 'https:' && url.origin === origin && !url.hostname.includes('*'); }
    catch { exact = false; }
    if (!exact || browserOrigins.includes(origin))
      throw new Error('Partner origins must be exact HTTPS origins outside browserOrigins');
    if (!Number.isSafeInteger(sockets) || sockets < 1 || sockets > 32)
      throw new Error('Partner socket budgets must be whole numbers from 1 to 32');
  }
  if (config.freshFleet) {
    const { apiHostname, grpcHostname, certificateArn, browserOrigins } = config.freshFleet;
    const host = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
    if (!host.test(apiHostname) || !host.test(grpcHostname) || apiHostname === grpcHostname
      || ['api.dusk.omnipair.fi', 'grpc.dusk.omnipair.fi'].some(name => [apiHostname, grpcHostname].includes(name)))
      throw new Error('The fresh fleet needs its own two hostnames, apart from the original fleet\'s');
    if (!certificateArn.startsWith(`arn:aws:acm:${config.primaryRegion}:${config.account}:certificate/`))
      throw new Error('The fresh fleet certificate must belong to the primary region and account');
    if (browserOrigins && (!browserOrigins.length || browserOrigins.some(origin => {
      try { const url = new URL(origin); return url.protocol !== 'https:' || url.origin !== origin || url.hostname.includes('*'); }
      catch { return true; }
    }))) throw new Error('Fresh fleet browser origins must be exact HTTPS origins');
    if (config.freshFleet.hlpRecoveryMarket !== undefined && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(config.freshFleet.hlpRecoveryMarket))
      throw new Error('The fresh fleet hLP recovery market must be a Solana public address');
  }
  if (config.hlpRecoveryMarket !== undefined && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(config.hlpRecoveryMarket))
    throw new Error('hLP recovery market must be a Solana public address');
  const { keys, wallets } = keeperIdentities(config.kms, config.account);
  if (config.freshFleet?.kms) {
    // Two fleets signing with one wallet would share fee budgets and race
    // each other's transactions: the fresh fleet's keepers get their own.
    const fresh = keeperIdentities(config.freshFleet.kms, config.account);
    if ([...fresh.keys].some(key => keys.has(key)) || [...fresh.wallets].some(wallet => wallets.has(wallet)))
      throw new Error('The fresh fleet keepers need their own KMS keys and wallets, apart from the original fleet\'s');
  }
}

function keeperIdentities(kms: Readonly<Record<string, KmsIdentity>>, account: string) {
  const keys = new Set<string>(), wallets = new Set<string>();
  for (const profile of SIGNING_PROFILES) {
    const identity = kms[profile];
    if (!identity || !identity.keyArn.startsWith(`arn:aws:kms:us-east-1:${account}:key/`)
      || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(identity.publicKey))
      throw new Error(`Invalid public KMS identity for ${profile}`);
    keys.add(identity.keyArn); wallets.add(identity.publicKey);
  }
  if (keys.size !== 5 || wallets.size !== 5 || Object.keys(kms).length !== 5)
    throw new Error('Each signing worker requires one distinct KMS key and wallet');
  return { keys, wallets };
}
