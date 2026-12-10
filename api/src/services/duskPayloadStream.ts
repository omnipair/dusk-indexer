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
const assetsHub = createDuskSnapshotHub(currentPayload, JSON.stringify, 0, 128);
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
