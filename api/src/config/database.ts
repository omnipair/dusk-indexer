import { Pool } from 'pg';
import { basename } from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

// The four ECS workers share this image. Budget both generations during a
// rolling replacement: 2 * (20 + 4 * 4) = 72 of 97 ordinary PostgreSQL slots.
const worker = /^dusk(MarketActivity|Prices|PortfolioSnapshots|YieldClaims)Worker\.[jt]s$/.test(basename(process.argv[1] ?? ''));
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: worker ? 4 : 20,
  min: worker ? 0 : 2,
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
