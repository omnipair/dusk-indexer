import { listenLeverageOwner, holdingsNotices } from './duskLeverageNotices';
import { displayPublicKey } from './duskOwnerAccounts';
import { duskHoldingsListenerReady, duskInvalidationListenerReady } from './duskInvalidationService';
import type { Server as HttpServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from 'socket.io';
import { payloadSelection, PayloadSelection } from './duskPayloads';
import { virtualBookSelection, VirtualBookSelection } from './duskVirtualBook';
import { payloadHub } from './duskPayloadStream';
import {
  virtualBookHub,
  SnapshotValue,
  Subscriber,
} from './duskSnapshotStream';
import { openDuskChangeFeed, DuskChangeSink } from './duskChangeStream';
import {
  DuskStreamCapacityError,
  streamCapacityReporter,
} from './duskStreamCapacity';
import {
  allowsBrowserOrigin,
  browserOriginCallback,
  corsOrigins,
  MAX_PARTNER_SOCKETS,
  PARTNER_TOPIC_BUDGET,
  partnerOrigins,
} from '../utils/corsOrigins';

export interface DuskSocketSources {
  payload: {
    subscribe(
      selection: PayloadSelection,
      subscriber: Subscriber<SnapshotValue>,
    ): () => void;
    has(selection: PayloadSelection): boolean;
    partnerOnly(): number;
  };
  book: {
    subscribe(
      selection: VirtualBookSelection,
      subscriber: Subscriber<SnapshotValue>,
    ): () => void;
    has(selection: VirtualBookSelection): boolean;
    partnerOnly(): number;
  };
  holdings?(owner: string, wake: (slot: number | null) => void): () => void;
  owner?(owner: string, wake: (slot: number | null) => void): () => void;
  changes(sink: DuskChangeSink): { ready: Promise<void>; close(): void };
}
const sources: DuskSocketSources = {
  payload: payloadHub,
  book: virtualBookHub,
  changes: openDuskChangeFeed,
  holdings(owner, wake) {
    if (!duskHoldingsListenerReady()) throw new Error('Holdings change listener unavailable');
    return holdingsNotices.listen(owner,wake);
  },
  owner(owner, wake) {
    if (!duskInvalidationListenerReady()) throw new Error('Owner change listener unavailable');
    return listenLeverageOwner(owner,wake);
  },
};
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_SOCKETS = 128;
const MAX_SUBSCRIPTIONS = 512;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const validId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(value);

/** One connection carries independently cancellable, bounded subscriptions.
 * No replay: each reconnect starts a new resync/full snapshot, with sequence 1.
 * Only this read API uses Socket.IO; chain ingestion and RPC stay unchanged.
 */
export function createDuskSocketServer(
  http: HttpServer,
  feeds = sources,
  origin = process.env.CORS_ORIGIN || '*',
  partnerConfig = process.env.DUSK_PARTNER_ORIGINS || '',
) {
  const partners = partnerOrigins(partnerConfig);
  const allowedOrigins = corsOrigins(origin, partners);
  const io = new Server(http, {
    path: '/socket.io',
    serveClient: false,
    transports: ['websocket'],
    maxHttpBufferSize: 16 * 1024,
    cors: { origin: browserOriginCallback(allowedOrigins) },
    allowRequest: (req, done) => {
      void allowsBrowserOrigin(allowedOrigins, req.headers.origin)
        .then((allowed) => done(null, allowed))
        .catch(() => done(null, false));
    },
  });
  let subscriptions = 0;
  const refuseSocket = streamCapacityReporter('sockets', MAX_SOCKETS);
  const refuseSubscription = streamCapacityReporter(
    'socket-subscriptions',
    MAX_SUBSCRIPTIONS,
  );
  // A partner's end users can never crowd out the webapp: each partner origin
  // has its own budget, and all partners together stay within theirs. Counting
  // live sockets (not reservations) cannot leak when a handshake is abandoned.
  const refuseAllPartners = streamCapacityReporter('partner-sockets', MAX_PARTNER_SOCKETS);
  const refusePartner = new Map([...partners].map(([origin, limit]) =>
    [origin, streamCapacityReporter('partner-origin-sockets', limit)] as const));
  const partnerFull = (origin: string, limit: number) => {
    let own = 0,
      all = 0;
    for (const socket of io.of('/').sockets.values()) {
      const peer = socket.handshake.headers.origin;
      if (typeof peer !== 'string' || !partners.has(peer)) continue;
      all++;
      if (peer === origin) own++;
    }
    if (own >= limit) {
      refusePartner.get(origin)?.(own);
      return true;
    }
    if (all >= MAX_PARTNER_SOCKETS) {
      refuseAllPartners(all);
      return true;
    }
    return false;
  };
  io.use((socket, next) => {
    const connected = io.of('/').sockets.size;
    if (connected >= MAX_SOCKETS) {
      refuseSocket(connected);
      return next(new Error('Stream capacity reached'));
    }
    const origin = socket.handshake.headers.origin;
    const limit = typeof origin === 'string' ? partners.get(origin) : undefined;
    if (origin !== undefined && limit !== undefined && partnerFull(origin,limit))
      return next(new Error('Stream capacity reached'));
    next();
  });
  io.on('connection', (socket) => {
    const peer = socket.handshake.headers.origin;
    const partner = typeof peer === 'string' && partners.has(peer);
    const active = new Map<string, () => void>();
    let commands = 0,
      windowStart = Date.now();
    const allowed = () => {
      if (Date.now() - windowStart >= 10_000) {
        commands = 0;
        windowStart = Date.now();
      }
      if (++commands <= 60) return true;
      socket.disconnect(true);
      return false;
    };
    socket.on(
      'dusk:subscribe',
      (
        request: unknown,
        ack?: (result: { ok: boolean; code?: string }) => void,
      ) => {
        if (!allowed()) return;
        const respond = (ok: boolean, code?: string) => {
          if (typeof ack === 'function') ack({ ok, ...(code ? { code } : {}) });
        };
        if (
          !isRecord(request) ||
          !validId(request.id) ||
          Object.keys(request).some(
            (key) => !['id', 'channel', 'selection'].includes(key),
          )
        ) {
          respond(false, 'invalid-subscription');
          return;
        }
        const { id, channel } = request;
        if (active.has(id) || active.size >= 16 || subscriptions >= MAX_SUBSCRIPTIONS) {
          if (subscriptions >= MAX_SUBSCRIPTIONS) refuseSubscription(subscriptions);
          respond(false, 'subscription-capacity');
          return;
        }
        let owner: string | undefined;
        let selection: PayloadSelection | VirtualBookSelection | undefined;
        try {
          if (channel === 'leverage-owner' || channel === 'holdings-owner') {
            if (!isRecord(request.selection) || Object.keys(request.selection).length !== 1) throw new Error();
            owner = displayPublicKey(request.selection.owner);
          } else if (channel === 'changes') {
            if (request.selection !== undefined) throw new Error();
          } else if (channel === 'payload' && isRecord(request.selection)) {
            const input = { ...request.selection };
            if (typeof input.resolutionSeconds === 'number')
              input.resolutionSeconds = String(input.resolutionSeconds);
            selection = payloadSelection(input);
          } else if (
            channel === 'virtual-book' &&
            isRecord(request.selection) &&
            Object.keys(request.selection).every((key) =>
              ['market', 'groupingBps', 'levels'].includes(key),
            )
          ) {
            const { market, groupingBps, levels } = request.selection;
            selection = virtualBookSelection(
              market,
              typeof groupingBps === 'number'
                ? String(groupingBps)
                : groupingBps,
              levels === undefined
                ? '12'
                : typeof levels === 'number'
                  ? String(levels)
                  : levels,
            );
          } else throw new Error();
        } catch {
          respond(false, 'invalid-selection');
          return;
        }
        // Partners share topic capacity with the webapp: they may always
        // join a live topic, and start one only while fewer than
        // PARTNER_TOPIC_BUDGET are watched by partners alone. Check and
        // subscribe run in one tick.
        if (partner && (channel === 'payload' || channel === 'virtual-book')) {
          const starts =
            channel === 'payload'
              ? !feeds.payload.has(selection as PayloadSelection)
              : !feeds.book.has(selection as VirtualBookSelection);
          const owned =
            channel === 'payload'
              ? feeds.payload.partnerOnly()
              : feeds.book.partnerOnly();
          if (starts && owned >= PARTNER_TOPIC_BUDGET) {
            respond(false, 'subscription-capacity');
            return;
          }
        }

        let stopped = false,
          pending = false,
          sequence = 0,
          identity: string | undefined;
        const queued: Array<{ event: string; data: string; bytes: number }> =
          [];
        let queuedBytes = 0;
        let unsubscribe: (() => void) | undefined;
        const streamId = randomUUID();
        const close = () => {
          if (stopped) return;
          stopped = true;
          clearTimeout(initialTimeout);
          queued.length = 0;
          queuedBytes = 0;
          active.delete(id);
          subscriptions--;
          unsubscribe?.();
        };
        // `stream-capacity` tells the client a pool is full, so it can poll;
        // anything else is an outage it retries.
        const fail = (
          code: 'stream-unavailable' | 'stream-capacity' = 'stream-unavailable',
        ) => {
          if (stopped) return;
          close();
          socket.emit('dusk:error', { id, code });
        };
        // One frame in flight; tolerate brief latency/bursts with a bounded FIFO.
        // Preserve sequence order, and force a full resync if a reader falls behind.
        const deliver = (packet: { event: string; data: string }) => {
          pending = true;
          socket
            .timeout(5_000)
            .emit('dusk:frame', { id, ...packet }, (error: Error | null) => {
              if (stopped) return;
              pending = false;
              if (error) {
                fail();
                return;
              }
              const next = queued.shift();
              if (next) {
                queuedBytes -= next.bytes;
                deliver({ event: next.event, data: next.data });
              }
            });
        };
        const send = (event: string, frame: unknown): boolean => {
          if (stopped) return false;
          const data = JSON.stringify(frame);
          const bytes = Buffer.byteLength(data);
          if (
            bytes > MAX_FRAME_BYTES ||
            queuedBytes + bytes > 4 * 1024 * 1024 ||
            queued.length >= 32
          ) {
            fail();
            return false;
          }
          clearTimeout(initialTimeout);
          if (pending) {
            queued.push({ event, data, bytes });
            queuedBytes += bytes;
          } else deliver({ event, data });
          return !stopped;
        };
        const initialTimeout = setTimeout(() => fail(), 25_000);
        initialTimeout.unref();
        active.set(id, close);
        subscriptions++;
        respond(true);
        try {
          if (owner) {
            const listen = channel === 'holdings-owner' ? feeds.holdings : feeds.owner;
            if (!listen) throw new Error('Owner feed unavailable');
            const wake = (slot: number | null) => {
              if (slot === null) return fail();
              send(channel === 'holdings-owner' ? 'dusk-holdings-owner' : 'dusk-leverage-owner', {owner,slot,sequence:++sequence});
            };
            unsubscribe = listen(owner,wake);
            wake(0);
          } else if (channel === 'changes') {
            const feed = feeds.changes({
              start() {},
              write: (frame) => send('dusk-change', frame),
              close: () => fail(),
            });
            unsubscribe = feed.close;
            void feed.ready.catch(() => fail());
          } else {
            const subscriber: Subscriber<SnapshotValue> = {
              snapshot(value) {
                if (stopped) return;
                if (
                  identity &&
                  identity !== value.deployment.deploymentIdentitySha256
                ) {
                  fail();
                  return;
                }
                identity = value.deployment.deploymentIdentitySha256;
                send(
                  channel === 'payload' ? 'dusk-payload' : 'dusk-virtual-book',
                  {
                    ...value,
                    data: { ...value.data, streamId, sequence: ++sequence },
                  },
                );
              },
              unavailable: () => fail(),
              partner,
            };
            unsubscribe =
              channel === 'payload'
                ? feeds.payload.subscribe(
                    selection as PayloadSelection,
                    subscriber,
                  )
                : feeds.book.subscribe(
                    selection as VirtualBookSelection,
                    subscriber,
                  );
          }
          // Cached snapshots and producer errors may arrive synchronously.
          if (stopped) unsubscribe();
        } catch (error) {
          fail(
            error instanceof DuskStreamCapacityError
              ? 'stream-capacity'
              : 'stream-unavailable',
          );
        }
      },
    );
    socket.on('dusk:unsubscribe', (id: unknown) => {
      if (allowed() && validId(id)) active.get(id)?.();
    });
    socket.on('disconnect', () => {
      for (const stop of [...active.values()]) stop();
    });
  });
  return io;
}
