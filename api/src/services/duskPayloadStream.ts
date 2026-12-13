import type { Request, Response } from 'express';
import {
  currentPayload,
  payloadSelection,
  type PayloadSelection,
} from './duskPayloads';
import {
  createDuskSnapshotHub,
  openDuskSnapshotStream,
} from './duskSnapshotStream';

const marketHub = createDuskSnapshotHub(currentPayload, (selection) =>
  JSON.stringify(selection),
);
export function walletAssetsStreamCapacity(raw = process.env.DUSK_WALLET_ASSETS_STREAM_CAPACITY) {
  const text = raw?.trim();
  if (!text) return 16;
  if (!/^[1-9][0-9]*$/.test(text) || Number(text) > 1024)
    throw new Error('DUSK_WALLET_ASSETS_STREAM_CAPACITY must be an integer from 1 to 1024');
  return Number(text);
}
const assetsHub = createDuskSnapshotHub(currentPayload, JSON.stringify, 0, walletAssetsStreamCapacity());
const hubFor = (selection: PayloadSelection) =>
  selection.kind === 'wallet-assets' ? assetsHub : marketHub;
export const payloadHub = {
  subscribe(
    selection: PayloadSelection,
    subscriber: Parameters<typeof marketHub.subscribe>[1],
  ) {
    return hubFor(selection).subscribe(selection, subscriber);
  },
  has(selection: PayloadSelection) {
    return hubFor(selection).has(selection);
  },
  partnerOnly() {
    return assetsHub.partnerOnly() + marketHub.partnerOnly();
  },
};
export function openDuskPayloadStream(req: Request, res: Response) {
  return openDuskSnapshotStream(
    req,
    res,
    payloadSelection(req.query),
    'dusk-payload',
    payloadHub,
  );
}
