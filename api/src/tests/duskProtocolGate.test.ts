import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { assertServableProtocol, protocolLockStatus } from '../config/duskProtocol';

function pin(status: string | undefined) {
  const root = mkdtempSync(resolve(tmpdir(), 'dusk-gate-'));
  writeFileSync(resolve(root, 'protocol.lock.json'), JSON.stringify({ revision: 'mainnet-2026-12-22', ...(status ? { status } : {}) }));
  return root;
}

test('production serves only a pin whose programs were verified on chain', () => {
  const production = { NODE_ENV: 'production' } as NodeJS.ProcessEnv;
  assert.doesNotThrow(() => assertServableProtocol(production, pin('deployed')));
  for (const status of ['candidate', undefined])
    assert.throws(() => assertServableProtocol(production, pin(status)), /mainnet-2026-12-22 is (candidate|unknown): its programs are not verified/);
  assert.equal(protocolLockStatus(pin(undefined)), 'unknown');
});

test('only the exact rehearsal override or a non-production process admits a candidate', () => {
  const candidate = pin('candidate');
  assert.doesNotThrow(() => assertServableProtocol({ NODE_ENV: 'production', DUSK_ALLOW_CANDIDATE_PROTOCOL: '1' } as NodeJS.ProcessEnv, candidate));
  for (const value of ['true', 'yes', '0', ' 1'])
    assert.throws(() => assertServableProtocol({ NODE_ENV: 'production', DUSK_ALLOW_CANDIDATE_PROTOCOL: value } as NodeJS.ProcessEnv, candidate));
  assert.doesNotThrow(() => assertServableProtocol({ NODE_ENV: 'test' } as NodeJS.ProcessEnv, candidate));
});

test('the vendored pin states its status', () => {
  assert.ok(['candidate', 'deployed'].includes(protocolLockStatus()));
});
