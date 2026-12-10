import { quoteFrozenVirtualBook } from './duskFrozenVirtualBookEngine';
import { quoteRecenterFunding } from './duskRecenterFundingEngine';
import { quoteBorrowRateOutlook } from './duskBorrowRateOutlookEngine';
import { sdkForProtocol } from './virtualBook/native';
import { snapshotFailureReason } from './duskSnapshotFailure';
type Arguments = Parameters<typeof quoteFrozenVirtualBook>;
type RecenterArguments = Parameters<typeof quoteRecenterFunding>;
type OutlookArguments = Parameters<typeof quoteBorrowRateOutlook>;
type Request = { requestId: string } & (
  { task?: 'book'; bank: Arguments[0]; selection: Arguments[1]; deployment: Arguments[2] }
  | { task: 'recenter'; bank: RecenterArguments[0]; selection: RecenterArguments[1]; deployment: RecenterArguments[2] }
  | { task: 'rate-outlook'; bank: OutlookArguments[0]; selection: OutlookArguments[1]; deployment: OutlookArguments[2] });
// Import the published SDK once. The engine still creates an entirely new VM,
// validates its executable and sets Clock/accounts from this request's bank.
void sdkForProtocol().then(() => process.send!({ kind: 'ready' }),() => process.exit(1));
let busy = false;
process.on('disconnect',() => process.exit(0));
process.on('message',async (input: Request) => {
  if (busy || typeof input?.requestId !== 'string') { process.exit(1); return; }
  busy = true;
  const send = (value: object) => { busy = false; process.send!({ ...value,requestId: input.requestId }); };
  try {
    if (input.task === 'rate-outlook') send({ kind: 'rate-outlook',...quoteBorrowRateOutlook(input.bank,input.selection,input.deployment) });
    else if (input.task === 'recenter') send({ kind: 'recenter',...quoteRecenterFunding(input.bank,input.selection,input.deployment) });
    else send({ kind: 'book',...await quoteFrozenVirtualBook(input.bank,input.selection,input.deployment) });
  }
  catch (error) { send({ kind: 'unavailable',reason: snapshotFailureReason(error) }); }
});
