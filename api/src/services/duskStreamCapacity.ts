/** A stream refused because its pool is full, as distinct from an outage.
 * Clients read the `stream-capacity` code and fall back to polling; operators
 * alert on the `Dusk stream capacity reached` log line. */
export class DuskStreamCapacityError extends Error {
  readonly status = 429;
  readonly code = 'stream-capacity';
  constructor(
    readonly pool: string,
    readonly capacity: number,
  ) {
    super('Dusk stream capacity reached');
  }
}
/** Logs refusals for one pool at most once a minute, with how many were
 * refused since the last line. The alarm counts these lines. */
export function streamCapacityReporter(pool: string, capacity: number) {
  let refused = 0,
    reportedAt = -Infinity;
  return (active: number) => {
    refused++;
    const now = Date.now();
    if (now - reportedAt < 60_000) return;
    console.warn('Dusk stream capacity reached', {
      pool,
      capacity,
      active,
      refused,
    });
    reportedAt = now;
    refused = 0;
  };
}
/** Reads a pool size from the environment. A malformed value stops the API at
 * boot rather than silently running with a different limit. */
export function streamCapacityFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(value) || value > 1024)
    throw new Error(`${name} must be an integer from 1 to 1024`);
  return value;
}
