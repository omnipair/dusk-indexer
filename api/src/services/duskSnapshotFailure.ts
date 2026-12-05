/** Fixed log codes for known snapshot capture failures. Never log RPC URLs,
 * credentials, request bodies or raw errors. Dependency-free, so the isolated
 * native depth worker can report its failure with the same codes. */
const SNAPSHOT_FAILURE_CODES = new Set([
  'curve-reserve-mismatch',
  'depth-changed-during-capture',
  'rpc-timeout',
  'capture-deadline',
  'native-preview-timeout',
  'native-preview-startup-timeout',
  'stream-unavailable',
  'rpc-rate-limited',
  'capture-failed',
]);
export function snapshotFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'capture-failed';
  // The native depth worker throws in its own process and reports only this
  // code, which the parent attaches to its own error.
  const relayed = (error as Error & { failureReason?: unknown }).failureReason;
  if (typeof relayed === 'string' && SNAPSHOT_FAILURE_CODES.has(relayed))
    return relayed;
  switch (error.message) {
    case 'Depth curve does not match the current reserves':
      return 'curve-reserve-mismatch';
    // The SDK refuses to combine native depth batches that simulated against
    // different banks; parallel batches straddling a slot boundary do that.
    case 'Market depth changed during native previews':
    case 'Market depth price changed during native previews':
      return 'depth-changed-during-capture';
    case 'VOB read timed out':
      return 'rpc-timeout';
    case 'VOB read cancelled':
      return 'capture-deadline';
    case 'Native depth capture timed out':
      return 'native-preview-timeout';
    case 'Native depth worker startup timed out':
      return 'native-preview-startup-timeout';
    case 'The Dusk stream is stale':
    case 'The Dusk stream has not attested this release':
      return 'stream-unavailable';
  }
  return /^429\b/.test(error.message) ? 'rpc-rate-limited' : 'capture-failed';
}
