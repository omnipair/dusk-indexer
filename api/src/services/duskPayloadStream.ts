import type { Request, Response } from 'express';
import {
  currentPayload,
  payloadSelection,
  type PayloadEnvelope,
  type PayloadSelection,
} from './duskPayloads';
import {
  createDuskSnapshotHub,
  openDuskSnapshotStream,
  type Subscriber,
} from './duskSnapshotStream';
import { streamCapacityFromEnv } from './duskStreamCapacity';

/** Each connected wallet is its own topic and costs RPC on every capture:
 * owner accounts, oracle previews and close simulations. Size this pool to the
 * RPC budget. */
export const WALLET_STREAM_CAPACITY = streamCapacityFromEnv(
  'DUSK_WALLET_STREAM_CAPACITY',
  32,
);
/** Markets, statistics, trades and candles are shared by every viewer, so
 * this pool grows with markets and chart resolutions, never with users. */
export const SHARED_STREAM_CAPACITY = streamCapacityFromEnv(
  'DUSK_SHARED_STREAM_CAPACITY',
  32,
);

/** Wallets and shared feeds draw on separate pools, so a busy hour of
 * connected wallets never takes the markets or chart feeds offline. */
export function createPayloadHub(
  read: (selection: PayloadSelection) => Promise<PayloadEnvelope | null> = currentPayload,
  capacity = { wallet: WALLET_STREAM_CAPACITY, shared: SHARED_STREAM_CAPACITY },
) {
  const key = (selection: PayloadSelection) => JSON.stringify(selection);
  const wallet = createDuskSnapshotHub(read, key, 0, {
    pool: 'wallet-payloads',
    capacity: capacity.wallet,
  });
  const shared = createDuskSnapshotHub(read, key, 0, {
    pool: 'shared-payloads',
    capacity: capacity.shared,
  });
  const assets = createDuskSnapshotHub(read, key, 0, {
    pool: 'wallet-assets',
    capacity: 128,
  });
  const pool = (selection: PayloadSelection) => {
    if (selection.kind === 'wallet') return wallet;
    if (selection.kind === 'wallet-assets') return assets;
    return shared;
  };
  return {
    subscribe: (selection: PayloadSelection, subscriber: Subscriber<PayloadEnvelope>) =>
      pool(selection).subscribe(selection, subscriber),
    has: (selection: PayloadSelection) => pool(selection).has(selection),
    partnerOnly: () => wallet.partnerOnly() + assets.partnerOnly() + shared.partnerOnly(),
    refusal: (selection: PayloadSelection) => pool(selection).refusal(selection),
    get size() {
      return { wallet: wallet.size, assets: assets.size, shared: shared.size };
    },
  };
}
export const payloadHub = createPayloadHub();
export function openDuskPayloadStream(req: Request, res: Response) {
  return openDuskSnapshotStream(
    req,
    res,
    payloadSelection(req.query),
    'dusk-payload',
    payloadHub,
  );
}
