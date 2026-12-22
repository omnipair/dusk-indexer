/**
 * One-time, read-only capture of the frozen deployment (mainnet-2026-11-19):
 * every account its two programs own, at finalized commitment, stored in this
 * database under that deployment's own identity. Run once after the cutover:
 *
 *   DATABASE_URL=... DUSK_FROZEN_RPC_URL=<mainnet RPC> npm run snapshot:frozen-deployment
 *
 * A second run stores nothing and prints the stored snapshot. No key is
 * loaded; nothing is signed, simulated or sent.
 */
import { Connection } from '@solana/web3.js';
import pool from '../config/database';
import { captureFrozenDeploymentSnapshot, frozenDeployment } from '../services/duskFrozenDeployment';

async function main() {
  const url = process.env.DUSK_FROZEN_RPC_URL?.trim() || process.env.DUSK_RPC_URL?.trim();
  if (!url) throw new Error('DUSK_FROZEN_RPC_URL (or DUSK_RPC_URL) must name a mainnet RPC');
  const frozen = frozenDeployment();
  const result = await captureFrozenDeploymentSnapshot(pool, new Connection(url, 'finalized'), frozen);
  console.log(JSON.stringify({ revision: frozen.pin.revision, programId: frozen.pin.dusk.programId,
    leverageDelegateProgramId: frozen.pin.leverageDelegate.programId, ...result }, null, 2));
}

main().then(() => pool.end(), async (error) => {
  console.error(error);
  await pool.end();
  process.exit(1);
});
