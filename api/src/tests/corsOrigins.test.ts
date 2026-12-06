import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import express from 'express';
import cors from 'cors';
import {
  corsOrigins,
  allowsOrigin,
  MAX_PARTNER_SOCKETS,
  partnerOrigins,
  refusePartnerStreams,
} from '../utils/corsOrigins';

test('legacy SSE streams refuse partner origins and serve everyone else', async t => {
  const app = express();
  app.get('/payloads', refusePartnerStreams(partnerOrigins('https://partner.example=4')), (_req, res) => res.json({ ok: true }));
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const get = (origin?: string) => fetch(`http://127.0.0.1:${address.port}/payloads`, { headers: origin ? { Origin: origin } : {} });
  const refused = await get('https://partner.example');
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { success: false, error: 'Partner origins use the Socket.IO streams' });
  for (const origin of ['https://webapp.example', undefined]) assert.equal((await get(origin)).status, 200);
});

test('release browser allowlist matches exact origins for HTTP and websocket handshakes', async t => {
  const origin = corsOrigins(' https://beta.omnipair.fi,https://release.example,https://release.example ');
  const app = express();
  app.use(cors({ origin, credentials: true }));
  app.get('/health', (_req, res) => res.json({ ok: true }));
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  for (const candidate of ['https://beta.omnipair.fi', 'https://release.example', 'https://release.example.attacker.test', 'https://unowned.vercel.app']) {
    const response = await fetch(`http://127.0.0.1:${address.port}/health`, { headers: { Origin: candidate } });
    const allowed = ['https://beta.omnipair.fi', 'https://release.example'].includes(candidate);
    assert.equal(response.headers.get('access-control-allow-origin'), allowed ? candidate : null);
    assert.equal(allowsOrigin(origin, candidate), allowed);
  }
  assert.equal(allowsOrigin(origin, undefined), true);
  assert.equal(allowsOrigin(corsOrigins('*'), 'https://any.example'), true);
  assert.throws(() => corsOrigins('*,https://release.example'), /wildcard/);
});

test('partner origins parse to exact origins with bounded socket budgets and join the CORS allowlist', () => {
  const partners = partnerOrigins(' https://partner.example=4, https://other.example ');
  assert.deepEqual([...partners], [
    ['https://partner.example', 4],
    ['https://other.example', 16],
  ]);
  assert.deepEqual(corsOrigins('https://webapp.example', partners), [
    'https://webapp.example',
    'https://partner.example',
    'https://other.example',
  ]);
  assert.equal(corsOrigins('*', partners), '*');
  assert.equal(partnerOrigins('').size, 0);
  for (const invalid of [
    'https://partner.example/',
    'https://Partner.example',
    'partner.example',
    'https://partner.example=0',
    `https://partner.example=${MAX_PARTNER_SOCKETS + 1}`,
    'https://partner.example=',
    'https://partner.example=1e1',
    'https://partner.example=2=3',
    'https://partner.example,https://partner.example=2',
  ])
    assert.throws(() => partnerOrigins(invalid), /DUSK_PARTNER_ORIGINS/, invalid);
});
