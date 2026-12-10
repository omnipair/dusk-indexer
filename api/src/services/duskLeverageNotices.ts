import { loadPinnedProtocol } from '../config/duskProtocol';

type Listener = (slot: number | null) => void;
function createOwnerNotices() {
  const watchers = new Map<string, Set<Listener>>();

  function listen(owner: string, listener: Listener) {
    const group = watchers.get(owner) ?? new Set<Listener>();
    watchers.set(owner, group);
    group.add(listener);
    return () => {
      group.delete(listener);
      if (!group.size) watchers.delete(owner);
    };
  }

  function disconnect() {
    for (const group of [...watchers.values()])
      for (const listener of [...group]) listener(null);
  }

  /** PG messages are wakeups only. Owner inventory is read under its deployment envelope. */
  function notify(payload: string) {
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
  return { listen, notify, disconnect };
}

export const holdingsNotices = createOwnerNotices();
export const { listen: listenLeverageOwner, disconnect: disconnectLeverageOwners, notify: notifyLeverageOwner } = createOwnerNotices();
