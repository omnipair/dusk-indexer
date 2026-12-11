import { setTimeout as pause } from 'node:timers/promises';
import { SolanaJSONRPCErrorCode } from '@solana/web3.js';
import { perfMetrics } from '../utils/perfMetrics';
import { boundedDuskRpcRead } from './virtualBook/native';

type WalletRead = 'close-account' | 'close-simulation' | 'market-scope' | 'inventory' | 'orders';

export function isMinimumSlotLag(error: unknown): boolean {
  if (error && typeof error === 'object' && 'code' in error)
    return error.code === SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED;
  // web3.js strips the JSON-RPC code only on the versioned simulation path.
  return error instanceof Error &&
    error.message === 'failed to simulate transaction: Minimum context slot has not been reached';
}

/** A confirmed account read can precede the simulation replica by one slot.
 * Repeat only the rejected RPC, with the original floor and ten-second budget.
 * The caller's shorter remaining wallet deadline also cancels the backoff. */
export async function readAtWalletSlot<T>(
  kind: WalletRead,
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = performance.now() + 10_000;
  for (let attempt = 0; ; attempt++) {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw new Error('VOB read timed out');
    const request = () => boundedDuskRpcRead(read, signal, remaining);
    try {
      if (attempt === 0) return await request();
      return await perfMetrics.measure(`wallet.rpc.slot-retry.${kind}`, request);
    } catch (error) {
      const delay = 500 * (attempt + 1);
      if (!isMinimumSlotLag(error) || attempt >= 2 || performance.now() + delay >= deadline)
        throw error;
      try {
        await pause(delay, undefined, { signal });
      } catch (interrupted) {
        if (signal?.aborted) throw new Error('VOB read cancelled');
        throw interrupted;
      }
    }
  }
}
