import type { NextFunction, Request, Response } from 'express';
import { allowsPreviewOrigin } from '../services/duskPreviewOrigins';

/** Live sockets all partner origins may hold together, per API process. The
 * rest of the socket pool stays reserved for the webapp's own origins. */
export const MAX_PARTNER_SOCKETS = 32;
const DEFAULT_PARTNER_SOCKETS = 16;

/** Each shared stream hub (payload, virtual book) runs at most 16 topics,
 * shared with the webapp. A partner subscription may always join a live topic
 * (no new producer), and may start one while fewer than this many topics in
 * that hub are watched by partners alone. Partners thus start at most 4, and
 * the webapp keeps the other 12; a topic the webapp leaves while partners
 * still watch it also counts toward the 4. */
export const PARTNER_TOPIC_BUDGET = 4;

/** The legacy SSE streams draw on the same shared hubs without any partner
 * budget, so partner browsers are sent to Socket.IO, where it is enforced. */
export function refusePartnerStreams(
  partners: ReadonlyMap<string, number> = partnerOrigins(),
) {
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && partners.has(origin)) {
      res
        .status(403)
        .json({ success: false, error: 'Partner origins use the Socket.IO streams' });
      return;
    }
    next();
  };
}

/** Third-party browser apps, as `https://app.example=16,https://other.example`.
 * Each is admitted like a CORS_ORIGIN entry, with its own live-socket budget
 * (default 16, at most MAX_PARTNER_SOCKETS). Browsers set Origin and page
 * scripts cannot change it, so the budget holds for a partner's end users.
 * A server can send any Origin; partner backends are trusted by agreement. */
export function partnerOrigins(
  value = process.env.DUSK_PARTNER_ORIGINS || '',
): ReadonlyMap<string, number> {
  const partners = new Map<string, number>();
  for (const entry of value.split(',').map((part) => part.trim())) {
    if (!entry) continue;
    const [origin, limit, extra] = entry.split('=').map((part) => part.trim());
    let exact: string | undefined;
    try {
      exact = new URL(origin).origin;
    } catch {
      exact = undefined;
    }
    if (extra !== undefined || !exact || exact === 'null' || exact !== origin)
      throw new Error(`DUSK_PARTNER_ORIGINS entry is not an exact origin: ${entry}`);
    const sockets = limit === undefined ? DEFAULT_PARTNER_SOCKETS : Number(limit);
    if (
      !/^\d+$/.test(limit ?? String(sockets)) ||
      !Number.isSafeInteger(sockets) ||
      sockets < 1 ||
      sockets > MAX_PARTNER_SOCKETS
    )
      throw new Error(
        `DUSK_PARTNER_ORIGINS socket limit for ${origin} must be 1-${MAX_PARTNER_SOCKETS}`,
      );
    if (partners.has(origin))
      throw new Error(`DUSK_PARTNER_ORIGINS lists ${origin} twice`);
    partners.set(origin, sockets);
  }
  return partners;
}

/** Exact browser origins; comma-separated configuration supports release
 * previews. Partner origins are added to an explicit list; `*` admits them. */
export function corsOrigins(
  value = process.env.CORS_ORIGIN || '*',
  partners: ReadonlyMap<string, number> = partnerOrigins(),
): string | string[] {
  const origins = [
    ...new Set(
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  ];
  if (origins.includes('*') && origins.length !== 1) {
    throw new Error('CORS wildcard cannot be combined with explicit origins');
  }
  if (origins[0] === '*') return '*';
  const admitted = [...new Set([...origins, ...partners.keys()])];
  return admitted.length === 1 ? admitted[0] : admitted;
}

export function allowsOrigin(
  configured: string | string[],
  origin?: string,
): boolean {
  return (
    !origin ||
    configured === '*' ||
    (Array.isArray(configured)
      ? configured.includes(origin)
      : configured === origin)
  );
}

/** Dynamic admission is restricted to authenticated, owned deployment records. */
export async function allowsBrowserOrigin(
  configured: string | string[],
  origin?: string,
): Promise<boolean> {
  return (
    allowsOrigin(configured, origin) ||
    (typeof origin === 'string' && (await allowsPreviewOrigin(origin)))
  );
}
export function browserOriginCallback(configured: string | string[]) {
  return (
    origin: string | undefined,
    done: (error: Error | null, allowed?: boolean) => void,
  ): void => {
    void allowsBrowserOrigin(configured, origin)
      .then((allowed) => done(null, allowed))
      .catch(() => done(null, false));
  };
}
