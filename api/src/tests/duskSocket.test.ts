import { PublicKey } from '@solana/web3.js';
import { loadPinnedProtocol } from '../config/duskProtocol';
import { holdingsNotices, listenLeverageOwner, notifyLeverageOwner } from '../services/duskLeverageNotices';
import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { io, Socket } from 'socket.io-client';
import { createDuskSocketServer } from '../services/duskSocket';
import {
  createDuskSnapshotHub,
  SnapshotValue,
} from '../services/duskSnapshotStream';
import { PayloadSelection } from '../services/duskPayloads';
import { VirtualBookSelection } from '../services/duskVirtualBook';
import { openDuskChangeFeed } from '../services/duskChangeStream';
import type { DuskDeploymentEnvelope } from '../services/duskDeploymentService';

const market = '11111111111111111111111111111111';
interface Packet {
  id: string;
  event: string;
  data: string;
}
async function harness(
  t: TestContext,
  acknowledge = true,
  origin = 'https://webapp.example',
  partners = '',
  payloadCapacity = 16,
) {
  let revision = 'r1',
    identity = 'a'.repeat(64),
    reads = 0;
  const snapshot = async (): Promise<SnapshotValue> => {
    reads++;
    return {
      data: { revision, expiresAt: Date.now() + 15_000 },
      deployment: { deploymentIdentitySha256: identity },
    };
  };
  const payload = createDuskSnapshotHub<PayloadSelection, SnapshotValue>(
    snapshot,
    JSON.stringify,
    0,
    { pool: 'payloads', capacity: payloadCapacity },
  );
  const book = createDuskSnapshotHub<VirtualBookSelection, SnapshotValue>(
    snapshot,
    JSON.stringify,
  );
  const http = createServer();
  const server = createDuskSocketServer(
    http,
    {
      payload,
      book,
      owner: listenLeverageOwner,
      holdings: holdingsNotices.listen,
      changes: (sink) =>
        openDuskChangeFeed(sink, {
          start: async () => {},
          ready: () => true,
          envelope: async () =>
            ({
              deploymentIdentitySha256: identity,
              sourceSlot: 100,
            }) as DuskDeploymentEnvelope,
          subscribe: () => () => {},
        }),
    },
    origin,
    partners,
  );
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}`;
  const clients: Socket[] = [];
  t.after(async () => {
    clients.forEach((client) => client.disconnect());
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const client = async (browserOrigin = 'https://webapp.example') => {
    const socket = io(url, {
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { Origin: browserOrigin },
    });
    clients.push(socket);
    socket.on('dusk:frame', (_packet: Packet, ack: () => void) => {
      if (acknowledge) ack();
    });
    await next(socket, 'connect');
    return socket;
  };
  const socket = await client();
  return {
    socket,
    client,
    server,
    url,
    payload,
    book,
    reads: () => reads,
    update: () => {
      revision = 'r2';
    },
    upgrade: () => {
      identity = 'b'.repeat(64);
    },
  };
}
function next(socket: Socket, event = 'dusk:frame'): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, receive);
      reject(new Error(`Timed out: ${event}`));
    }, 7000);
    const receive = (value: unknown) => {
      clearTimeout(timer);
      resolve(value);
    };
    socket.once(event, receive);
  });
}
function subscribe(
  socket: Socket,
  id: string,
  channel: string,
  selection?: unknown,
): Promise<{ ok: boolean; code?: string }> {
  return socket.timeout(2000).emitWithAck('dusk:subscribe', {
    id,
    channel,
    ...(selection ? { selection } : {}),
  });
}

test('all Dusk feeds multiplex over one connection, with original envelopes and fresh stream identities', async (t) => {
  const h = await harness(t);
  const selections = [
    { kind: 'markets' },
    { kind: 'wallet', owner: market },
    { kind: 'statistics', range: '24h' },
    { kind: 'trades', market },
    { kind: 'candles', market, side: 'base', resolutionSeconds: 60 },
  ];
  for (const [i, selection] of selections.entries()) {
    const received = next(h.socket);
    assert.equal(
      (await subscribe(h.socket, `p${i}`, 'payload', selection)).ok,
      true,
    );
    const frame = await received;
    assert.equal(frame.id, `p${i}`);
    assert.equal(frame.event, 'dusk-payload');
    assert.equal(JSON.parse(frame.data).data.sequence, 1);
    assert.equal(
      JSON.parse(frame.data).deployment.deploymentIdentitySha256,
      'a'.repeat(64),
    );
  }
  let received = next(h.socket);
  await subscribe(h.socket, 'book', 'virtual-book', {
    market,
    groupingBps: 10,
  });
  assert.equal((await received).event, 'dusk-virtual-book');
  received = next(h.socket);
  await subscribe(h.socket, 'changes', 'changes');
  const change = JSON.parse((await received).data);
  assert.equal(change.data.kind, 'resync');
  assert.equal(change.data.sequence, 1);
  assert.equal(h.server.of('/').sockets.size, 1);
});

test('subscribers share capture, unsubscribe releases topics, reconnect gets sequence 1 under a new streamId', async (t) => {
  const h = await harness(t);
  let received = next(h.socket);
  await subscribe(h.socket, 'a', 'payload', { kind: 'markets' });
  const first = JSON.parse((await received).data);
  const other = await h.client();
  received = next(other);
  await subscribe(other, 'b', 'payload', { kind: 'markets' });
  const second = JSON.parse((await received).data);
  assert.equal(h.reads(), 1);
  assert.equal(h.payload.size, 1);
  assert.notEqual(first.data.streamId, second.data.streamId);
  h.socket.disconnect();
  other.emit('dusk:unsubscribe', 'b');
  // The following acknowledged command forms an ordered processing barrier.
  await subscribe(other, 'invalid', 'unknown');
  assert.equal(h.payload.size, 0);
  received = next(other);
  await subscribe(other, 'c', 'payload', { kind: 'markets' });
  const reconnected = JSON.parse((await received).data);
  assert.equal(reconnected.data.sequence, 1);
  assert.notEqual(second.data.streamId, reconnected.data.streamId);
});

test('invalid selections, duplicate ids, and subscription capacity are rejected without replacing feeds', async (t) => {
  const h = await harness(t);
  for (const [channel, selection] of [
    ['payload', { kind: 'markets', unexpected: true }],
    [
      'payload',
      { kind: 'candles', market, side: 'base', resolutionSeconds: 1 },
    ],
    ['virtual-book', { market, groupingBps: 3 }],
    ['virtual-book', { market, groupingBps: 10, levels: 13 }],
    ['virtual-book', { market, groupingBps: 10, levels: 24, depth: 1 }],
    ['changes', { arbitrary: true }],
  ] as const)
    assert.equal(
      (await subscribe(h.socket, 'invalid', channel, selection)).ok,
      false,
    );
  assert.equal(h.payload.size, 0);
  for (let i = 0; i < 16; i++)
    assert.equal(
      (await subscribe(h.socket, `p${i}`, 'payload', { kind: 'markets' })).ok,
      true,
    );
  assert.equal(
    (await subscribe(h.socket, 'overflow', 'payload', { kind: 'markets' }))
      .code,
    'subscription-capacity',
  );
  assert.equal(
    (await subscribe(h.socket, 'p0', 'payload', { kind: 'markets' })).ok,
    false,
  );
  assert.equal(h.payload.size, 1);
});

test('a deeper book is its own topic; a selection without levels reads twelve', async (t) => {
  const h = await harness(t);
  for (const [id, selection] of [
    ['b12', { market, groupingBps: 10 }],
    ['b12-explicit', { market, groupingBps: 10, levels: 12 }],
    ['b24', { market, groupingBps: 10, levels: 24 }],
    ['b36', { market, groupingBps: 10, levels: '36' }],
  ] as const)
    assert.equal(
      (await subscribe(h.socket, id, 'virtual-book', selection)).ok,
      true,
    );
  // Twelve by default and twelve named are one topic; each depth its own.
  assert.equal(h.book.size, 3);
});

test('slow readers release their subscription instead of growing an unbounded send queue', async (t) => {
  const h = await harness(t, false);
  const first = next(h.socket);
  await subscribe(h.socket, 'slow', 'payload', { kind: 'markets' });
  await first;
  const failed = next(h.socket, 'dusk:error');
  h.update();
  assert.equal((await failed).id, 'slow');
  assert.equal(h.payload.size, 0);
});

test('deployment changes end the subscription before a mixed-identity frame can be sent', async (t) => {
  const h = await harness(t);
  const first = next(h.socket);
  await subscribe(h.socket, 'p', 'payload', { kind: 'markets' });
  await first;
  const failed = next(h.socket, 'dusk:error');
  h.upgrade();
  h.update();
  assert.equal((await failed).id, 'p');
  assert.equal(h.payload.size, 0);
});

test('websocket handshake enforces the configured browser origin', async (t) => {
  const h = await harness(t);
  const client = io(h.url, {
    transports: ['websocket'],
    reconnection: false,
    extraHeaders: { Origin: 'https://untrusted.example' },
  });
  t.after(() => client.disconnect());
  await next(client, 'connect_error');
  assert.equal(h.server.of('/').sockets.size, 1);
});

test('websocket release preview can share the exact production origin allowlist', async t => {
  const h = await harness(t, true, 'https://webapp.example,https://release.example');
  const preview = await h.client('https://release.example');
  assert.equal(preview.connected, true);
  const untrusted = io(h.url, {
    transports: ['websocket'], reconnection: false,
    extraHeaders: { Origin: 'https://release.example.attacker.test' },
  });
  t.after(() => untrusted.disconnect());
  await next(untrusted, 'connect_error');
  assert.equal(h.server.of('/').sockets.size, 2);
});

async function refused(url: string, origin: string, t: TestContext) {
  const socket = io(url, {
    transports: ['websocket'],
    reconnection: false,
    extraHeaders: { Origin: origin },
  });
  t.after(() => socket.disconnect());
  return (await next(socket, 'connect_error')) as Error;
}
async function settled(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for server');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a partner origin is admitted with its own socket budget and never crowds out the webapp', async (t) => {
  const h = await harness(
    t,
    true,
    'https://webapp.example',
    'https://partner.example=2',
  );
  const first = await h.client('https://partner.example');
  await h.client('https://partner.example');
  const error = await refused(h.url, 'https://partner.example', t);
  assert.equal(error.message, 'Stream capacity reached');
  const webapp = await h.client();
  assert.equal(webapp.connected, true);
  assert.equal(h.server.of('/').sockets.size, 4);
  first.disconnect();
  await settled(() => h.server.of('/').sockets.size === 3);
  const again = await h.client('https://partner.example');
  assert.equal(again.connected, true);
});

test('all partner origins together stay within the shared partner budget', async (t) => {
  const h = await harness(
    t,
    true,
    'https://webapp.example',
    'https://a.example=20,https://b.example=20',
  );
  for (let i = 0; i < 20; i++) await h.client('https://a.example');
  for (let i = 0; i < 12; i++) await h.client('https://b.example');
  const error = await refused(h.url, 'https://b.example', t);
  assert.equal(error.message, 'Stream capacity reached');
  const webapp = await h.client();
  assert.equal(webapp.connected, true);
});

test('partners may start at most their own topic budget per hub, and may always join live ones', async (t) => {
  const h = await harness(t, true, 'https://webapp.example', 'https://partner.example=4');
  const partner = await h.client('https://partner.example');
  const candles = ['base', 'quote'].flatMap((side) =>
    ['60', '300', '900', '3600', '14400', '86400'].map((resolutionSeconds) => ({
      kind: 'candles', market, side, resolutionSeconds,
    })));
  // The webapp runs more topics than the partner budget leaves free.
  for (const [i, selection] of candles.slice(0, 10).entries())
    assert.deepEqual(await subscribe(h.socket, `w${i}`, 'payload', selection), { ok: true });
  // A partner still starts topics of its own, up to its budget.
  const own = [candles[10], candles[11], { kind: 'markets' }, { kind: 'statistics', range: '24h' }];
  for (const [i, selection] of own.entries())
    assert.deepEqual(await subscribe(partner, `p${i}`, 'payload', selection), { ok: true });
  assert.equal(h.payload.size, 14);
  assert.equal(h.payload.partnerOnly(), 4);
  const trades = { kind: 'trades', market };
  assert.deepEqual(
    await subscribe(partner, 'over', 'payload', trades),
    { ok: false, code: 'subscription-capacity' },
  );
  // Joining a live topic adds no producer and stays allowed at the budget.
  assert.deepEqual(await subscribe(partner, 'join', 'payload', candles[0]), { ok: true });
  assert.equal(h.payload.partnerOnly(), 4);
  // Once the webapp also watches a partner topic, it no longer counts.
  assert.deepEqual(await subscribe(h.socket, 'w-shared', 'payload', candles[10]), { ok: true });
  assert.equal(h.payload.partnerOnly(), 3);
  assert.deepEqual(await subscribe(partner, 'trades', 'payload', trades), { ok: true });
  // Unsubscribing frees the budget again.
  partner.emit('dusk:unsubscribe', 'p2');
  await settled(() => h.payload.partnerOnly() === 3);
  assert.deepEqual(
    await subscribe(partner, 'all', 'payload', { kind: 'statistics', range: 'all' }),
    { ok: true },
  );
  assert.equal(h.payload.size, 15);
  // The same budget guards the virtual-book hub.
  const books = [5, 10, 25, 50, 100].flatMap((groupingBps) =>
    [12, 24].map((levels) => ({ market, groupingBps, levels })));
  for (const [i, book] of books.slice(0, 5).entries())
    assert.deepEqual(await subscribe(h.socket, `b${i}`, 'virtual-book', book), { ok: true });
  for (const [i, book] of books.slice(5, 9).entries())
    assert.deepEqual(await subscribe(partner, `pb${i}`, 'virtual-book', book), { ok: true });
  assert.equal(h.book.partnerOnly(), 4);
  assert.deepEqual(
    await subscribe(partner, 'book-over', 'virtual-book', books[9]),
    { ok: false, code: 'subscription-capacity' },
  );
  assert.deepEqual(await subscribe(partner, 'book-join', 'virtual-book', books[0]), { ok: true });
});

test('brief acknowledgement latency queues frames in sequence instead of dropping the subscription', async (t) => {
  const h = await harness(t, false);
  const acknowledgements: Array<() => void> = [];
  const errors: unknown[] = [];
  h.socket.on('dusk:frame', (_packet: Packet, ack: () => void) =>
    acknowledgements.push(ack),
  );
  h.socket.on('dusk:error', (error) => errors.push(error));
  const first = next(h.socket);
  await subscribe(h.socket, 'delayed', 'payload', { kind: 'markets' });
  const firstFrame = JSON.parse((await first).data);
  h.update();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.deepEqual(errors, []);
  assert.equal(acknowledgements.length, 1);
  const second = next(h.socket);
  acknowledgements.shift()!();
  const secondFrame = JSON.parse((await second).data);
  acknowledgements.shift()!();
  assert.equal(secondFrame.data.sequence, 2);
  assert.equal(secondFrame.data.streamId, firstFrame.data.streamId);
  assert.equal(h.payload.size, 1);
});

test('a full pool answers stream-capacity, not an outage, and the other feeds keep flowing', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {}).mock;
  const h = await harness(t, true, undefined, '', 1);
  let received = next(h.socket);
  assert.equal(
    (await subscribe(h.socket, 'markets', 'payload', { kind: 'markets' })).ok,
    true,
  );
  await received;
  const refused = next(h.socket, 'dusk:error');
  assert.equal(
    (await subscribe(h.socket, 'stats', 'payload', { kind: 'statistics', range: '24h' })).ok,
    true,
  );
  assert.deepEqual(await refused, { id: 'stats', code: 'stream-capacity' });
  assert.equal(
    warnings.calls.filter((call) => call.arguments[0] === 'Dusk stream capacity reached').length,
    1,
  );
  received = next(h.socket);
  h.update();
  const frame = await received;
  assert.equal(frame.id, 'markets');
  assert.equal(JSON.parse(frame.data).data.revision, 'r2');
  assert.equal(h.payload.size, 1);
});

test('100 owners share a market capture and a liquidation wakes only its owner', async t => {
  const h = await harness(t);
  const pin = loadPinnedProtocol();
  const clients = await Promise.all(Array.from({length:99}, () => h.client()));
  clients.push(h.socket);
  const owners = clients.map((_,i) => new PublicKey(Buffer.alloc(32,i+1)).toBase58());
  const wakes: string[] = [];
  await Promise.all(clients.map(async (client,i) => {
    const ready = next(client);
    assert.equal((await subscribe(client,'owner','leverage-owner',{owner:owners[i]})).ok,true);
    assert.equal(JSON.parse((await ready).data).slot,0);
    const snapshot = next(client);
    assert.equal((await subscribe(client,'market','payload',{kind:'markets'})).ok,true);
    await snapshot;
    client.on('dusk:frame',(packet: Packet) => {
      if (packet.event === 'dusk-leverage-owner') wakes.push(JSON.parse(packet.data).owner);
    });
  }));
  assert.equal(h.reads(),1);
  const ticks = clients.map(client => next(client));
  h.update();
  await Promise.all(ticks);
  assert.equal(h.reads(),2);
  assert.deepEqual(wakes,[]);
  const changed = next(clients[42]);
  notifyLeverageOwner(JSON.stringify({owner:owners[42],cluster:pin.cluster,programId:pin.dusk.programId,
    protocolRevision:pin.revision,idlHash:pin.dusk.idlCanonicalSha256,slot:1234}));
  assert.equal(JSON.parse((await changed).data).sequence,2);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(wakes,[owners[42]]);
});

test('holdings changes reach only the subscribed owner and resync on a lost database listener', async t => {
  const h = await harness(t);
  const other = await h.client();
  const pin = loadPinnedProtocol();
  const owners = [market, new PublicKey(Buffer.alloc(32, 2)).toBase58()];
  const holdings: string[] = [];
  for (const [i, socket] of [h.socket, other].entries()) {
    const ready = next(socket);
    await subscribe(socket, 'assets', 'holdings-owner', {owner: owners[i]});
    assert.deepEqual(JSON.parse((await ready).data), { owner: owners[i], slot: 0, sequence: 1 });
    socket.on('dusk:frame', (packet: Packet) => holdings.push(packet.data));
  }
  const changed = next(other);
  holdingsNotices.notify(JSON.stringify({owner: owners[1], cluster: pin.cluster, programId: pin.dusk.programId,
    protocolRevision: pin.revision, idlHash: pin.dusk.idlCanonicalSha256, slot: 42}));
  assert.equal((await changed).event, 'dusk-holdings-owner');
  const failed = [next(h.socket, 'dusk:error'), next(other, 'dusk:error')];
  holdingsNotices.disconnect();
  await Promise.all(failed);
  assert.deepEqual(holdings.map(frame => JSON.parse(frame)), [{owner: owners[1], slot: 42, sequence: 2}]);
});
