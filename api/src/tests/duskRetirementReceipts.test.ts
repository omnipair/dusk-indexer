import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BorshCoder,BN,utils } from '@coral-xyz/anchor';
import type { Idl } from '@coral-xyz/anchor';
import { Keypair,PublicKey,TransactionInstruction,TransactionMessage,VersionedTransaction } from '@solana/web3.js';
import { validateRetirementReceipts,encodeRetirementObservations } from '../services/duskRetirementReceipts';
import type { RetirementReceiptManifest,RetirementTransactionObservation } from '../services/duskRetirementReceipts';
const idl=JSON.parse(readFileSync(resolve(__dirname,'../../src/tests/fixtures/legacy-retirement-idl.json'),'utf8')) as Idl;
const coder=new BorshCoder(idl),program=new PublicKey(idl.address);
const key=(n:number)=>Keypair.fromSeed(new Uint8Array(32).fill(n));
function fixture(){
  const users=Array.from({length:6},(_,index)=>({owner:key(index+1).publicKey.toBase58(),baseRaw:String(index+10),quoteRaw:String(index+20)}));
  const manifest:RetirementReceiptManifest={sourceSlot:95,cutoffSlot:90,onChainManifestSha256:'ab'.repeat(32),custodyRaw:['77','137'],users,
    treasury:{owner:key(8).publicKey.toBase58(),baseRaw:'2',quoteRaw:'2'}};
  const definitions=[{name:'LegacyMarketFrozen',data:{slot:new BN(90),market_sha256:Array(32).fill(1),receipts_sha256:Array(32).fill(2)}},
    {name:'LegacyRetirementBegun',data:{manifest_sha256:Array(32).fill(171),source_slot:new BN(95),custody:[new BN(77),new BN(137)]}},
    ...users.map(user=>({name:'LegacyOwnerCleared',data:{owner:new PublicKey(user.owner),rent_lamports:new BN(42)}})),
    ...[...users,manifest.treasury].map((user,index)=>({name:'LegacyRetirementPaid',data:{owner:new PublicKey(user.owner),base:new BN(user.baseRaw),quote:new BN(user.quoteRaw),treasury:index===6}}))];
  const observations:RetirementTransactionObservation[]=definitions.map(({name,data},index)=>{
    const signer=key(9),tx=new VersionedTransaction(new TransactionMessage({payerKey:signer.publicKey,recentBlockhash:key(10).publicKey.toBase58(),
      instructions:[new TransactionInstruction({programId:program,keys:[],data:Buffer.from([index])})]}).compileToV0Message());tx.sign([signer]);
    const signature=utils.bytes.bs58.encode(Buffer.from(tx.signatures[0])),slot=index===0?90:99+index;
    const event=Buffer.concat([Buffer.from('e445a52e51cb9a1d','hex'),Buffer.from(idl.events!.find(row=>row.name===name)!.discriminator),coder.types.encode(name,data)]);
    return {signature,transaction:{slot,blockTime:1000+index,version:0,transaction:[Buffer.from(tx.serialize()).toString('base64'),'base64'],meta:{err:null,
      innerInstructions:[{index:0,instructions:[{programIdIndex:1,accounts:[],data:utils.bytes.bs58.encode(event),stackHeight:2}]}]}},
      block:{blockhash:key(10).publicKey.toBase58(),parentSlot:slot-1,blockTime:1000+index,signatures:[signature]}};
  });
  return {manifest,observations};
}
test('all six actual clear/payout receipts match the manifest while raw CPI evidence remains unchanged',()=>{
  const {manifest,observations}=fixture(),before=JSON.stringify(observations),result=validateRetirementReceipts(observations,idl,manifest,10);
  assert.equal(result.usersPaid,6);assert.equal(result.events.length,15);assert.equal(result.treasuryPaid,true);
  assert.equal(result.events[0].outerInstructionIndex,0);assert.equal(result.events[0].innerInstructionIndex,0);assert.equal(result.events[0].stackHeight,2);
  assert.equal(JSON.stringify(observations),before);assert.equal(result.observationsSha256.length,64);
});
test('a forged signed message, wrong finalized block, missing stack or earlier deployment cannot certify receipts',()=>{
  const mutations:((v:ReturnType<typeof fixture>)=>void)[]=[
    v=>{const tx=Buffer.from(v.observations[0].transaction.transaction[0],'base64');tx[tx.length-1]^=1;v.observations[0].transaction.transaction[0]=tx.toString('base64');},
    v=>{v.observations[0].block.signatures=[];},v=>{v.observations[0].transaction.meta.innerInstructions![0].instructions[0].stackHeight=null;},
    v=>{v.observations[0].transaction.blockTime++;},v=>{v.observations[0].signature=v.observations[1].signature;},
    v=>{v.observations[0].transaction.slot=1;},
  ];
  for(const mutate of mutations){const value=fixture();mutate(value);assert.throws(()=>validateRetirementReceipts(value.observations,idl,value.manifest,10));}
});
test('missing, failed, duplicated, wrong-amount and wrong-role payments never certify completion',()=>{
  const mutations:((v:ReturnType<typeof fixture>)=>void)[]=[
    v=>{v.observations.pop();},v=>{v.observations[7].transaction.meta.err={InstructionError:[0,'custom']};},
    v=>{v.observations.push(v.observations[0]);},v=>{v.manifest.users[0].baseRaw='11';},
    v=>{v.manifest.treasury.owner=v.manifest.users[0].owner;},v=>{v.manifest.onChainManifestSha256='00'.repeat(32);},
  ];
  for(const mutate of mutations){const value=fixture();mutate(value);assert.throws(()=>validateRetirementReceipts(value.observations,idl,value.manifest,10));}
});
test('local rehearsal evidence is refused before any network or verifier is invoked',async t=>{
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os');
  const {canonicalJson,sha256}=await import('../config/duskProtocol');
  const {archiveRetirementReceipts}=await import('../scripts/duskRetirementReceiptArchive');
  const directory=mkdtempSync(resolve(tmpdir(),'dusk-receipt-test-'));
  const save=(name:string,body:Record<string,unknown>)=>{const path=resolve(directory,name);writeFileSync(path,JSON.stringify({...body,contentSha256:sha256(canonicalJson(body))}));return path;};
  const manifest=save('manifest.json',{schemaVersion:'dusk-retirement-payout-manifest.v1',localOnly:true}),capture=save('capture.json',{localOnly:true});
  const network=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Unexpected network');});
  try{await assert.rejects(archiveRetirementReceipts(['not-a-checkout','not-a-bundle',manifest,capture,'model','quote','proof','proof',resolve(directory,'out.json')]),/Local manifests/);assert.equal(network.mock.callCount(),0);}
  finally{rmSync(directory,{recursive:true});}
});

test('archived RPC JSON retains signed bytes and tiny/large UI prices without cross-language numeric seals',()=>{
  const {observations}=fixture();
  (observations[0].transaction.meta as any).preTokenBalances=[{uiTokenAmount:{amount:'2',uiAmount:0.000002,uiAmountString:'0.000002',decimals:6}}];
  const encoded=encodeRetirementObservations(observations);
  assert.deepEqual(JSON.parse(encoded[0].transactionJson),observations[0].transaction);
  assert.equal(typeof encoded[0].transactionJson,'string');
  assert.equal(JSON.parse(encoded[0].transactionJson).meta.preTokenBalances[0].uiTokenAmount.amount,'2');
});

test('the shared JavaScript/Rust archive-seal fixture retains its exact canonical digest',async()=>{
  const {canonicalJson,sha256}=await import('../config/duskProtocol');
  const fixture=JSON.parse(readFileSync(resolve(__dirname,'../../src/tests/fixtures/retirement-json-seal-v2.json'),'utf8'));
  assert.equal(sha256(canonicalJson(fixture.payload)),fixture.sha256);
});

test('v1 retirement receipts verify the original message and trailing signature alongside v0', async () => {
  const kit = await import('@solana/kit');
  const { observations, manifest } = fixture();
  const signer = await kit.createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(9));
  const message = kit.pipe(
    kit.createTransactionMessage({ version: 1 }),
    m => kit.setTransactionMessageFeePayerSigner(signer, m),
    m => kit.setTransactionMessageLifetimeUsingBlockhash({
      blockhash: kit.blockhash(key(10).publicKey.toBase58()), lastValidBlockHeight: 1000n
    }, m),
    m => kit.appendTransactionMessageInstruction({
      programAddress: kit.address(program.toBase58()), data: new Uint8Array([0])
    }, m),
  );
  const tx = await kit.signTransactionMessageWithSigners(message);
  const first = observations[0];
  first.signature = kit.getSignatureFromTransaction(tx);
  first.block.signatures = [first.signature];
  first.transaction.version = 1;
  first.transaction.transaction[0] = kit.getBase64EncodedWireTransaction(tx);
  assert.equal(validateRetirementReceipts(observations, idl, manifest, 10).events.length, 15);

  first.transaction.meta.loadedAddresses = { writable: [], readonly: [program.toBase58()] };
  assert.throws(() => validateRetirementReceipts(observations, idl, manifest, 10), /address count differs/);
  delete first.transaction.meta.loadedAddresses;

  const corrupt = Buffer.from(first.transaction.transaction[0], 'base64');
  corrupt[corrupt.length - 1] ^= 1;
  first.transaction.transaction[0] = corrupt.toString('base64');
  assert.throws(() => validateRetirementReceipts(observations, idl, manifest, 10), /signature is invalid/);
});
