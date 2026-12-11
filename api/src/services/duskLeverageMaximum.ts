/** One bank capture, local native search, then a caller-side fresh execution check. */
import { Connection, ComputeBudgetProgram, PublicKey, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { createHash } from 'node:crypto';
import { createLeveragePreviewQueue, leveragePreviewKey } from './duskLeveragePreviewQueue';
import { runLeverageMaximumProcess } from './duskLeverageMaximumWorker';
export { runLeverageMaximumProcess } from './duskLeverageMaximumWorker';
import { duskApiConfig } from '../config/duskProtocol';
import { deploymentEnvelope } from './duskDeploymentService';
import { duskRawIdl } from './duskMarketSimulation';
import { FrozenLeverageBank, LeverageMaximumInput, parseLeverageMaximumInput, quoteRuntimeBytes } from './duskLeverageMaximumInput';

const UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111';
const previews = createLeveragePreviewQueue<Awaited<ReturnType<typeof evaluatePreview>>>();
const fail = (message: string,status = 503) => Object.assign(new Error(message),{ status });
// Program-data addresses are metadata only. Every account byte is captured anew.
const executableAddresses = new Map<string,string>();
const digest = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');

/** An RPC node may trail the floor returned by another node. Never lower it. */
async function atMinimumQuoteSlot<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await read(); }
    catch (error) {
      // web3.js preserves the JSON-RPC code for account reads, but its
      // versioned simulateTransaction path wraps this response in a plain Error.
      const lag = Boolean(error && typeof error === 'object' && 'code' in error && error.code === -32016)
        || (error instanceof Error && error.message === 'failed to simulate transaction: Minimum context slot has not been reached');
      if (!lag) throw error;
      if (attempt >= 3) throw Object.assign(fail('Quote RPC has not reached the required slot'),{ cause: error });
      await new Promise((resolve) => setTimeout(resolve,500*(attempt+1)));
    }
  }
}

/** A distinct payer keeps the requested owner's balance unchanged by capture fees. */
export async function captureLeverageQuoteBank(input: Pick<LeverageMaximumInput, 'minimumSourceSlot' | 'owner'>, keys: PublicKey[], payer: string, rpc: Connection): Promise<FrozenLeverageBank> {
  const unique = new Map(keys.map((key) => [key.toBase58(),key]));
  unique.set(SYSVAR_CLOCK_PUBKEY.toBase58(),SYSVAR_CLOCK_PUBKEY);
  unique.set(SYSVAR_RENT_PUBKEY.toBase58(),SYSVAR_RENT_PUBKEY);
  const addresses = [...unique.values()];
  if (addresses.length > 96) throw fail('Quote account limit exceeded',400);
  // The preview payer may itself trade. In that case use a read-only batch,
  // accepting it only when its Clock actually belongs to the returned bank.
  const batch = payer === input.owner || addresses.length > 32;
  for (let attempt = 0; attempt < (batch ? 3 : 1); attempt++) {
    let slot: number, values: FrozenLeverageBank['accounts'];
    if (batch) {
      const result = await atMinimumQuoteSlot(() => rpc.getMultipleAccountsInfoAndContext(addresses,{ commitment: 'confirmed',minContextSlot: input.minimumSourceSlot }));
      slot = result.context.slot;
      values = result.value.map((a,index) => ({ address: addresses[index].toBase58(),account: a ? {
        ...a,owner: a.owner.toBase58(),data: a.data.toString('base64'),rentEpoch: normalizeEpoch(a.rentEpoch),
      } : null }));
    } else {
      const instruction = ComputeBudgetProgram.setComputeUnitLimit({ units: 1000 });
      instruction.keys = addresses.map((pubkey) => ({ pubkey,isSigner: false,isWritable: false }));
      const transaction = new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(payer),recentBlockhash: PublicKey.default.toBase58(),instructions: [instruction] }).compileToV0Message());
      const result = await atMinimumQuoteSlot(() => rpc.simulateTransaction(transaction,{ commitment: 'confirmed',replaceRecentBlockhash: true,sigVerify: false,minContextSlot: input.minimumSourceSlot,
        accounts: { encoding: 'base64',addresses: addresses.map((key) => key.toBase58()) } }));
      if (result.value.err || !result.value.accounts) throw fail('Native quote bank unavailable');
      slot = result.context.slot;
      values = result.value.accounts.map((a,index) => {
        if (!a) return { address: addresses[index].toBase58(),account: null };
        if (a.data[1] !== 'base64') throw fail('Invalid quote account encoding');
        return { address: addresses[index].toBase58(),account: { ...a,data: a.data[0],rentEpoch: normalizeEpoch((a as typeof a & { rentEpoch?: number }).rentEpoch) } };
      });
    }
    if (!Number.isSafeInteger(slot) || slot < input.minimumSourceSlot || values.length !== addresses.length) throw fail('Native quote bank unavailable');
    for (const row of values) {
      const a = row.account;
      if (a && (!Number.isSafeInteger(a.lamports) || a.lamports < 0 || Buffer.from(a.data,'base64').toString('base64') !== a.data)) throw fail('Invalid quote snapshot account');
    }
    const clock = values.find((row) => row.address === SYSVAR_CLOCK_PUBKEY.toBase58())?.account;
    if (clock && clock.owner === 'Sysvar1111111111111111111111111111111111111' && Buffer.from(clock.data,'base64').length === 40
      && Buffer.from(clock.data,'base64').readBigUInt64LE(0) === BigInt(slot)) return { slot,accounts: values };
  }
  throw fail('Quote snapshot clock mismatch');
}
function normalizeEpoch(epoch: number | undefined): string {
  if (epoch === Number((1n<<64n)-1n)) return String((1n<<64n)-1n);
  if (epoch !== undefined && (!Number.isSafeInteger(epoch) || epoch < 0)) throw fail('Invalid quote snapshot epoch');
  return String(epoch ?? 0);
}

/** Bound response memory as well as time; no account payload is retained globally. */
export const quoteRpcFetch: typeof fetch = async (url,init) => {
  const response = await fetch(url,init);
  const reader = response.body?.getReader();
  if (!reader) return response;
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      bytes += next.value.length;
      if (bytes > 24*1024*1024) throw fail('Quote account payload limit exceeded');
      chunks.push(next.value);
    }
  } finally { await reader.cancel(); }
  const headers = new Headers(response.headers); headers.delete('content-encoding'); headers.delete('content-length');
  return new Response(Buffer.concat(chunks),{ status: response.status,statusText: response.statusText,headers });
};

export async function currentLeverageMaximum(body: unknown, signal?: AbortSignal) {
  const idl = duskRawIdl();
  let input: LeverageMaximumInput,transaction: VersionedTransaction;
  try { const decoded = parseLeverageMaximumInput(body,idl); input = decoded.input; transaction = decoded.parsed.transaction; }
  catch { throw fail('Invalid leverage maximum input',400); }
  return previews(leveragePreviewKey(input), shared =>
    evaluatePreview(input, transaction, idl, shared), signal);
}

async function evaluatePreview(input: LeverageMaximumInput, transaction: VersionedTransaction,
  idl: ReturnType<typeof duskRawIdl>, signal: AbortSignal) {
  const started = performance.now();
  signal.throwIfAborted();
  const before = await deploymentEnvelope(input.minimumSourceSlot);
  if (before.deploymentIdentitySha256 !== input.deploymentIdentitySha256) throw fail('Quote deployment changed',409);
  quoteRuntimeBytes(before.programId,before.programBinarySha256);
  const rpc = new Connection(duskApiConfig().rpcUrl,{ commitment: 'confirmed',disableRetryOnRateLimit: true,
    fetch: (url,init) => quoteRpcFetch(url,{ ...init,signal: AbortSignal.any([AbortSignal.timeout(12000), signal]) }) });
  const payer = [process.env.DUSK_PREVIEW_PAYER?.trim(),before.programUpgradeAuthority].find((key) => key && key !== input.owner);
  const capturePayer = payer ?? input.owner;
  const keys = transaction.message.staticAccountKeys;
  const known = keys.flatMap((key) => { const address = executableAddresses.get(key.toBase58()); return address ? [new PublicKey(address)] : []; });
  const captureStarted = performance.now();
  let bank = await captureLeverageQuoteBank(input,[...keys,...known],capturePayer,rpc);
  // Upgradeable CPI executables are captured with their program-data accounts
  // in a second complete bank, never grafted from a different observation.
  const extra = bank.accounts.flatMap((row) => {
    const a = row.account;
    if (!a?.executable || row.address === before.programId || a.owner !== UPGRADEABLE) return [];
    const bytes = Buffer.from(a.data,'base64');
    if (bytes.length !== 36 || bytes.readUInt32LE(0) !== 2) throw fail('Invalid quote CPI program');
    const address = new PublicKey(bytes.subarray(4));
    executableAddresses.set(row.address,address.toBase58());
    if (executableAddresses.size > 128) executableAddresses.delete(executableAddresses.keys().next().value!);
    return bank.accounts.some((a) => a.address === address.toBase58()) ? [] : [address];
  });
  if (extra.length) bank = await captureLeverageQuoteBank({ ...input,minimumSourceSlot: bank.slot },[...keys,...known,...extra],capturePayer,rpc);
  const captureMs = performance.now()-captureStarted;
  const result = await runLeverageMaximumProcess(input,bank,idl,before.programId,before.programBinarySha256,signal);
  signal.throwIfAborted();
  if (!['maximum', 'size', 'capacity', 'balance', 'input'].includes(String(result.kind))) {
    console.warn(JSON.stringify({ event: 'leverage_preview_unavailable',
      mode: input.size ? 'size' : 'maximum', stage: result.stage, code: result.code,
      captureMs: Math.round(captureMs), elapsedMs: Math.round(performance.now()-started),
    }));
    throw fail('Native quote unavailable');
  }
  const after = await deploymentEnvelope(bank.slot);
  if (after.deploymentIdentitySha256 !== before.deploymentIdentitySha256) throw fail('Quote deployment changed',409);
  return { schemaVersion: 'dusk-leverage-maximum.v1',deployment: after,data: { ...result,captureMs,sourceSlot: bank.slot,transactionSha256: digest(transaction.serialize()),elapsedMs: performance.now()-started } };
}
