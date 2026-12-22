import { PublicKey } from '@solana/web3.js';
import {
  currentDisplayState,
  captureWithDeadline,
  displayRuntime,
} from './duskDisplayState';
import { readDuskOrders } from './duskOrderCapture';

/** The requested order and its market are revalidated together before quoting. */
export function currentLeverageEntryMark(owner: string, address: string) {
  return currentDisplayState(
    `entry-order-mark:${owner}:${address}`,
    (deployment) =>
      captureWithDeadline(async (signal) => {
        const { dusk, boundary } = await displayRuntime();
        const previewPayer =
          process.env.DUSK_PREVIEW_PAYER?.trim() ||
          deployment.programUpgradeAuthority;
        if (!previewPayer)
          throw new Error('A read-only preview payer must be configured');
        const orders = await readDuskOrders({
          dusk,
          boundary,
          deployment,
          owner,
          previewPayer,
          kinds: ['leverageEntryOrder'],
          selectedEntry: new PublicKey(address),
          signal,
        });
        const row = orders.entry[0];
        if (!row || row.address !== address)
          throw Object.assign(new Error('Entry order unavailable'), {
            status: 404,
          });
        const mark = row.entryMark;
        if (!mark)
          throw Object.assign(new Error('Entry order preview unavailable'), {
            status: 503,
          });
        return {
          schemaVersion: 'dusk-entry-order-mark.v1',
          owner,
          address,
          account: row.raw.account.toString('base64'),
          sourceSlot: mark.slot,
          observedAt: mark.observedAt,
          expiresAt: mark.observedAt + 15_000,
          priceNad: mark.priceNad.toString(),
          priceE18: mark.priceE18.toString(),
          reached: mark.reached,
        };
      }),
  );
}
