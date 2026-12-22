import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { loadPinnedProtocol, loadProtocolAt, sha256 } from '../config/duskProtocol';
import { checkedPortfolioHistoryRevisions, readPortfolioHistoryRevisions } from '../services/duskPortfolioHistoryRevisions';

const protocol=resolve(__dirname,'../../../protocol');

/** A temporary protocol directory whose registry lists one synthetic archived
 * release. Stored history only accepts archives of the active programs, so the
 * archive reuses the active lock with its own revision and byte-identical
 * copies of the active IDLs. It is a registry fixture, not a real release. */
function syntheticProtocol(prefix:string){
  const root=mkdtempSync(resolve(tmpdir(),prefix));
  const lock=JSON.parse(readFileSync(resolve(protocol,'protocol.lock.json'),'utf8'));
  const revision=`${lock.revision}-synthetic-archive`,archive=resolve(root,'archive',revision);
  for(const program of lock.programs as {idl:{path:string}}[]){
    const relative=program.idl.path.replace(/^protocol\//,'');
    mkdirSync(resolve(archive,relative,'..'),{recursive:true});
    cpSync(resolve(protocol,relative),resolve(archive,relative));
  }
  const lockBytes=Buffer.from(JSON.stringify({...lock,revision,status:'deployed'},null,2)+'\n');
  writeFileSync(resolve(archive,'protocol.lock.json'),lockBytes);
  const registry={schemaVersion:'dusk-history-revisions.v1',releases:[{revision,lockSha256:sha256(lockBytes)}]};
  const writeRegistry=()=>writeFileSync(resolve(root,'history-revisions.json'),JSON.stringify(registry));
  writeRegistry();
  return {root,archive,revision,registry,writeRegistry,cleanup:()=>rmSync(root,{recursive:true,force:true})};
}

test('the checked-in registry verifies and lists only archives of the active programs',()=>{
  const active=loadPinnedProtocol(),pins=readPortfolioHistoryRevisions(protocol,active);
  assert.deepEqual(pins[0],active);
  for(const pin of pins){
    assert.equal(pin.cluster,active.cluster); assert.equal(pin.genesisHash,active.genesisHash);
    assert.equal(pin.dusk.programId,active.dusk.programId); assert.equal(pin.leverageDelegate.programId,active.leverageDelegate.programId);
  }
});

test('a registered archive verifies byte-for-byte and deduplicates the current identity',()=>{
  const fixture=syntheticProtocol('dusk-history-registered-');
  try {
    const active=loadPinnedProtocol(),archived=loadProtocolAt(fixture.archive);
    assert.equal(archived.revision,fixture.revision); assert.notEqual(archived.revision,active.revision);
    assert.deepEqual(readPortfolioHistoryRevisions(fixture.root,active),[active,archived]);
    assert.deepEqual(readPortfolioHistoryRevisions(fixture.root,archived),[archived]);
    // Synthetic future active identity tests archive selection only; it is not a
    // substitute for a real published lock or decoder.
    const future={...active,revision:`${active.revision}-future-test`,dusk:{...active.dusk,idlCanonicalSha256:'a'.repeat(64)}};
    assert.deepEqual(readPortfolioHistoryRevisions(fixture.root,future),[future,archived]);
  } finally {fixture.cleanup();}
});

test('the previous deployment\'s archive is refused for stored history: its programs differ',()=>{
  const fixture=syntheticProtocol('dusk-history-previous-');
  try {
    const active=loadPinnedProtocol(),revision='mainnet-2026-11-19',source=resolve(protocol,'archive',revision);
    const previous=loadProtocolAt(source);
    assert.notEqual(previous.dusk.programId,active.dusk.programId);
    cpSync(source,resolve(fixture.root,'archive',revision),{recursive:true});
    fixture.registry.releases=[{revision,lockSha256:sha256(readFileSync(resolve(source,'protocol.lock.json')))}];
    fixture.writeRegistry();
    assert.throws(()=>readPortfolioHistoryRevisions(fixture.root,active),/network or program/);
  } finally {fixture.cleanup();}
});

test('absent archives preserve current-pin behavior without reading another deployment',()=>{
  const root=mkdtempSync(resolve(tmpdir(),'dusk-history-empty-'));
  try {const active=loadPinnedProtocol();assert.deepEqual(readPortfolioHistoryRevisions(root,active),[active]);}
  finally {rmSync(root,{recursive:true,force:true});}
});

test('cross-network/program archives, missing active identity and conflicting pins fail closed',()=>{
  const active=loadPinnedProtocol(),old={...active,revision:`${active.revision}-old-test`};
  for(const changed of [{...old,cluster:'devnet'},{...old,genesisHash:'wrong-genesis'},
    {...old,dusk:{...old.dusk,programId:'wrong-program'}},
    {...old,leverageDelegate:{...old.leverageDelegate,programId:'wrong-delegate'}}])
    assert.throws(()=>checkedPortfolioHistoryRevisions(active,[active,changed]),/network or program/);
  assert.throws(()=>checkedPortfolioHistoryRevisions(active,[old]),/omitted the active/);
  assert.throws(()=>checkedPortfolioHistoryRevisions(active,[active,{...active,dusk:{...active.dusk,binarySha256:'b'.repeat(64)}}]),/Conflicting active/);
  assert.throws(()=>checkedPortfolioHistoryRevisions(active,[active,old,{...old,dusk:{...old.dusk,binarySha256:'b'.repeat(64)}}]),/Conflicting portfolio/);
  assert.throws(()=>checkedPortfolioHistoryRevisions(active,Array(18).fill(active)),/bounded/);
});

test('archive lock/IDL mutation, revision substitution and path traversal cannot pass registry verification',()=>{
  const active=loadPinnedProtocol(),fixture=syntheticProtocol('dusk-history-check-');
  const {registry,writeRegistry,archive}=fixture;
  try {
    assert.equal(readPortfolioHistoryRevisions(fixture.root,active).length,2);
    const lockPath=resolve(archive,'protocol.lock.json'),lock=readFileSync(lockPath);
    writeFileSync(lockPath,Buffer.concat([lock,Buffer.from('\n')]));
    assert.throws(()=>readPortfolioHistoryRevisions(fixture.root,active),/lock hash differs/);
    writeFileSync(lockPath,lock);
    const idlPath=resolve(archive,'idl/dusk.json'),idl=readFileSync(idlPath);
    writeFileSync(idlPath,Buffer.concat([idl,Buffer.from('\n')]));
    assert.throws(()=>readPortfolioHistoryRevisions(fixture.root,active),/hashes to/);
    writeFileSync(idlPath,idl);
    assert.equal(readPortfolioHistoryRevisions(fixture.root,active).length,2);
    const changed=JSON.parse(lock.toString());changed.revision+='-substituted';
    const changedBytes=Buffer.from(JSON.stringify(changed));writeFileSync(lockPath,changedBytes);
    registry.releases[0].lockSha256=sha256(changedBytes);writeRegistry();
    assert.throws(()=>readPortfolioHistoryRevisions(fixture.root,active),/revision differs/);
    registry.releases[0].revision='../outside';writeRegistry();
    assert.throws(()=>readPortfolioHistoryRevisions(fixture.root,active),/release reference/);
    registry.releases=Array(17).fill(registry.releases[0]);writeRegistry();
    assert.throws(()=>readPortfolioHistoryRevisions(fixture.root,active),/revision registry/);
  } finally {fixture.cleanup();}
});
