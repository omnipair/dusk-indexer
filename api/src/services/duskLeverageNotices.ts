import { loadPinnedProtocol } from '../config/duskProtocol';

type Listener = (slot: number | null) => void;
const watchers = new Map<string, Set<Listener>>();

export function listenLeverageOwner(owner: string, listener: Listener) {
  const group = watchers.get(owner) ?? new Set<Listener>();
  watchers.set(owner, group);
  group.add(listener);
  return () => {
    group.delete(listener);
    if (!group.size) watchers.delete(owner);
  };
}

export function disconnectLeverageOwners() {
  for (const group of [...watchers.values()])
    for (const listener of [...group]) listener(null);
}

/** PG messages are wakeups only. Owner inventory is read under its deployment envelope. */
export function notifyLeverageOwner(payload: string) {
  const notice = JSON.parse(payload);
  const pin = loadPinnedProtocol();
  if (
    notice.cluster !== pin.cluster ||
    notice.protocolRevision !== pin.revision ||
    ![pin.dusk, pin.leverageDelegate].some(
      (p) =>
        p.programId === notice.programId &&
        p.idlCanonicalSha256 === notice.idlHash,
    ) ||
    typeof notice.owner !== 'string' ||
    !Number.isSafeInteger(notice.slot) ||
    notice.slot < 0
  )
    return;
  for (const listener of watchers.get(notice.owner) ?? [])
    listener(notice.slot);
}
