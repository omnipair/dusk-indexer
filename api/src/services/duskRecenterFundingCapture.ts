/** Capture one confirmed bank for a market, then search its recenter funding in the isolated worker. */
import { Connection, PublicKey } from '@solana/web3.js';
import { duskApiConfig } from '../config/duskProtocol';
import { captureLeverageQuoteBank, quoteRpcFetch } from './duskLeverageMaximum';
import { quoteRuntimeBytes } from './duskLeverageMaximumInput';
import { runFrozenRecenterProcess } from './duskFrozenVirtualBookWorker';
import { recenterRunAccounts, RecenterFundingSelection } from './duskRecenterFunding';
import { sdkForProtocol } from './virtualBook/native';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';
import type { FrozenRecenterFunding } from './duskRecenterFundingEngine';

export async function captureRecenterFunding(market: Omit<RecenterFundingSelection, 'payer'>, minimumSourceSlot: number,
  deployment: DuskDeploymentEnvelope, signal?: AbortSignal): Promise<FrozenRecenterFunding> {
  const sdk = await sdkForProtocol();
  quoteRuntimeBytes(deployment.programId, deployment.programBinarySha256);
  const payer = deployment.programUpgradeAuthority;
  if (!payer) throw new Error('A read-only capture payer must be configured');
  const owner = sdk.DEFAULT_READONLY_PUBLIC_KEY.toBase58(), selection = { ...market, payer: owner };
  const keys = recenterRunAccounts(selection, deployment.programId).map(key => new PublicKey(key));
  const rpc = new Connection(duskApiConfig().rpcUrl, { commitment: 'confirmed', disableRetryOnRateLimit: true,
    fetch: (url, init) => quoteRpcFetch(url, { ...init, signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]) }) });
  const bank = await captureLeverageQuoteBank({ owner, minimumSourceSlot: Math.max(minimumSourceSlot, deployment.sourceSlot) }, keys, payer, rpc);
  signal?.throwIfAborted();
  return runFrozenRecenterProcess(bank, selection, deployment, signal);
}
