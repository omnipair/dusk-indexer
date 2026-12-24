import { Pool } from 'pg';
import { basename } from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

// The four ECS workers share this image. Per fleet the API image allows
// 2 * (20 + 4 * 4) = 72 sessions while two generations overlap; gRPC and the
// indexer add theirs (see deploy/aws/infra/README.md). A task may lower its
// pool with DUSK_DB_POOL_MAX/MIN, e.g. a second fleet on the same server.
const worker = /^dusk(MarketActivity|Prices|PortfolioSnapshots|YieldClaims)Worker\.[jt]s$/.test(basename(process.argv[1] ?? ''));
export function poolSize(name: string, fallback: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d{1,2}$/.test(raw) || Number(raw) > 50) throw new Error(`${name} must be an integer from 0 to 50`);
  return Number(raw);
}
// Listeners hold sessions for the life of the process (the API three, a
// worker one), so a pool needs at least that many plus two for queries.
export const LISTENER_SESSIONS = worker ? 1 : 3;
const max = poolSize('DUSK_DB_POOL_MAX', worker ? 4 : 20);
if (max < LISTENER_SESSIONS + 2) throw new Error(`DUSK_DB_POOL_MAX must be at least ${LISTENER_SESSIONS + 2}`);
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max,
  min: Math.min(poolSize('DUSK_DB_POOL_MIN', worker ? 0 : 2), max),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  application_name: worker ? basename(process.argv[1], '.js') : 'dusk_api',
  statement_timeout: 30000,
});

let connected = false;
pool.on('connect', () => {
  if (!connected) {
    connected = true;
    console.log('Connected to PostgreSQL database');
  }
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle client', err);
  process.exit(-1);
});

export default pool;
