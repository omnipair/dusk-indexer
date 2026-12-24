import { BorshAccountsCoder, type Idl } from '@coral-xyz/anchor';
import { Connection, PublicKey } from '@solana/web3.js';
import { DUSK_DEPLOYMENT_COMMITMENT, duskApiConfig } from '../config/duskProtocol';
import { duskRawIdl } from './duskMarketSimulation';

/**
 * Whether the program's futarchy authority exists, and the outflow-breaker
 * controls it holds. It holds the protocol authority and the fee recipients
 * `initialize_market` reads. An in-place upgrade keeps it; a deploy to a new
 * program ID starts without it, and every market launch then fails until the
 * upgrade authority creates it.
 *
 * `guardians` are the keys that may switch pause or reduce-only ON (never
 * off); the futarchy authority sets 1-5 of them with `configure_outflow_breaker`.
 * `outflowCapBps` is the default daily outflow cap a market's breaker uses.
 */
export interface FutarchyAuthorityStatus {
  address: string;
  /** Null when the read failed: unknown, not missing. */
  initialized: boolean | null;
  /** The futarchy authority's key; null when missing or unknown. */
  authority: string | null;
  /** Guardian keys in slot order, unused slots omitted; null when missing or unknown. */
  guardians: string[] | null;
  outflowCapBps: number | null;
  globalReduceOnly: boolean | null;
}

/** Guardians can change at any time, so a present account is read again too. */
const RECHECK_MS = 30_000;
const observed = new Map<string, { status: Omit<FutarchyAuthorityStatus, 'address'>; at: number }>();
const DEFAULT_KEY = PublicKey.default.toBase58();

type Decoded = {
  authority?: PublicKey; guardians?: { keys?: PublicKey[] }; outflow_cap_bps?: number; global_reduce_only?: boolean;
};

/** The breaker controls in a futarchy authority account, decoded with the pinned IDL. */
export function decodeFutarchyAuthority(data: Buffer, idl: Idl = duskRawIdl()): Omit<FutarchyAuthorityStatus, 'address' | 'initialized'> {
  const decoded = new BorshAccountsCoder(idl).decode('FutarchyAuthority', data) as Decoded;
  const keys = decoded.guardians?.keys;
  if (!decoded.authority || !Array.isArray(keys) || typeof decoded.outflow_cap_bps !== 'number')
    throw new Error('Futarchy authority layout differs from the pinned IDL');
  return {
    authority: decoded.authority.toBase58(),
    guardians: keys.map(key => key.toBase58()).filter(key => key !== DEFAULT_KEY),
    outflowCapBps: decoded.outflow_cap_bps,
    globalReduceOnly: decoded.global_reduce_only === true,
  };
}

const unknown = { initialized: null, authority: null, guardians: null, outflowCapBps: null, globalReduceOnly: null };
const missing = { initialized: false, authority: null, guardians: null, outflowCapBps: null, globalReduceOnly: null };

export async function futarchyAuthorityStatus(
  programId: string,
  rpc?: Pick<Connection, 'getAccountInfo'>,
  now = Date.now(),
): Promise<FutarchyAuthorityStatus> {
  const program = new PublicKey(programId);
  const address = PublicKey.findProgramAddressSync([Buffer.from('futarchy_authority')], program)[0].toBase58();
  const cached = observed.get(programId);
  if (cached && now - cached.at < RECHECK_MS) return { address, ...cached.status };
  try {
    const account = await (rpc ?? new Connection(duskApiConfig().rpcUrl, DUSK_DEPLOYMENT_COMMITMENT)).getAccountInfo(
      new PublicKey(address),
    );
    const status = account === null || !account.owner.equals(program)
      ? missing : { initialized: true, ...decodeFutarchyAuthority(account.data) };
    observed.set(programId, { status, at: now });
    return { address, ...status };
  } catch {
    // A failed read is unknown, never missing.
    return { address, ...unknown };
  }
}

/** Test seam. */
export function resetFutarchyAuthorityStatus() {
  observed.clear();
}
