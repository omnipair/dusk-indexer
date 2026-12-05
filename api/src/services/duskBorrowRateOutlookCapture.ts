/** Capture one confirmed bank for a market, then run its rate outlook in the isolated worker. */
import { Connection, PublicKey } from '@solana/web3.js';
import { duskApiConfig } from '../config/duskProtocol';
import { captureLeverageQuoteBank, quoteRpcFetch } from './duskLeverageMaximum';
import { quoteRuntimeBytes } from './duskLeverageMaximumInput';
import { runFrozenRateOutlookProcess } from './duskFrozenVirtualBookWorker';
import { sdkForProtocol } from './virtualBook/native';
import type { DuskDeploymentEnvelope } from './duskDeploymentService';
import type { FrozenRateOutlook, RateOutlookSelection } from './duskBorrowRateOutlookEngine';

export async function captureBorrowRateOutlook(selection: Omit<RateOutlookSelection, 'payer'>, minimumSourceSlot: number,
  deployment: DuskDeploymentEnvelope, signal?: AbortSignal): Promise<FrozenRateOutlook> {
  const sdk = await sdkForProtocol();
  quoteRuntimeBytes(deployment.programId, deployment.programBinarySha256);
  const payer = deployment.programUpgradeAuthority;
  if (!payer) throw new Error('A read-only capture payer must be configured');
  const owner = sdk.DEFAULT_READONLY_PUBLIC_KEY.toBase58();
  const keys = [selection.market, ...selection.oracleAccounts].map(key => new PublicKey(key));
  const rpc = new Connection(duskApiConfig().rpcUrl, { commitment: 'confirmed', disableRetryOnRateLimit: true,
    fetch: (url, init) => quoteRpcFetch(url, { ...init, signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]) }) });
  const bank = await captureLeverageQuoteBank({ owner, minimumSourceSlot: Math.max(minimumSourceSlot, deployment.sourceSlot) }, keys, payer, rpc);
  signal?.throwIfAborted();
  return runFrozenRateOutlookProcess(bank, { ...selection, payer: owner }, deployment, signal);
}
