import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {placeHold,readHold,releaseHold,assertNoPublicationHold,HOLD_FILE} from '../../scripts/production-publication-hold';
import {main as attest} from '../../scripts/production-release-attest';

const NOW=new Date('2026-11-29T02:00:00Z');
const dir=()=>mkdtempSync(join(tmpdir(),'zao-hold-'));
test('the hold is placed once, idempotent for the same target, never overwritten for another, and read fail-closed',()=>{
 const d=dir();
 assert.equal(readHold(d),null);assert.doesNotThrow(()=>assertNoPublicationHold(d));
 const h=placeHold('neondb_v65','CREDENTIAL_ISSUANCE',NOW,d);assert.equal(h.state,'HELD');
 assert.deepEqual(placeHold('neondb_v65','OTHER',new Date('2030-01-01'),d),h,'idempotent: the original placement is kept');
 assert.throws(()=>placeHold('neondb_v65b','X',NOW,d),{message:'PRODUCTION_PUBLICATION_HOLD_OTHER_TARGET'});
 assert.throws(()=>placeHold('neondb','X',NOW,dir()),{message:'PRODUCTION_PUBLICATION_HOLD_TARGET_REFUSED'});
 assert.throws(()=>assertNoPublicationHold(d),{message:'PRODUCTION_PUBLICATION_HELD_BY_CUTOVER'});
 // a damaged file is still a hold
 writeFileSync(join(d,HOLD_FILE),'{not json');assert.equal(readHold(d),'MALFORMED');assert.throws(()=>assertNoPublicationHold(d));
 assert.throws(()=>releaseHold('neondb_v65',d),{message:'PRODUCTION_PUBLICATION_HOLD_RELEASE_REFUSED'});
 assert.throws(()=>placeHold('neondb_v65','X',NOW,d),{message:'PRODUCTION_PUBLICATION_HOLD_MALFORMED'});
 rmSync(d,{recursive:true});
});
test('release needs the same target and removes the hold; releasing nothing is a no-op',()=>{
 const d=dir();
 assert.equal(releaseHold('neondb_v65',d),false);
 placeHold('neondb_v65','CREDENTIAL_ISSUANCE',NOW,d);
 assert.throws(()=>releaseHold('neondb_v65b',d),{message:'PRODUCTION_PUBLICATION_HOLD_RELEASE_REFUSED'});
 assert.equal(releaseHold('neondb_v65',d),true);assert.equal(existsSync(join(d,HOLD_FILE)),false);assert.equal(readHold(d),null);
 rmSync(d,{recursive:true});
});
test('the mandatory stage/post attestation FAILS while a hold exists, before any provider or git read',()=>{
 const d=dir();placeHold('neondb_v65','CREDENTIAL_ISSUANCE',NOW,d);
 const x={run:()=>{throw new Error('no provider/git read may happen while held');},readText:()=>{throw new Error('no read');},digest:()=>{throw new Error('no read');}};
 const logs:string[]=[];const log=console.log;console.log=(m:string)=>{logs.push(String(m));};const code=process.exitCode;
 try{
  for(const mode of ['stage','post']){
   const r=attest([mode,'dpl_'+'1'.repeat(24),'dpl_'+'2'.repeat(24)],process.cwd(),x as never,d);
   assert.equal(r.status,'FAIL');assert.deepEqual(r.reasons,['CUTOVER_PUBLICATION_HELD']);
  }
 }finally{console.log=log;process.exitCode=code;}
 assert.equal(logs.length,2);rmSync(d,{recursive:true});
});

test('after the release the canonical stage/post attestation is no longer blocked by the hold (it proceeds to the real provider/git reads)',()=>{
 const d=dir();placeHold('neondb_v65','CREDENTIAL_ISSUANCE',NOW,d);assert.equal(releaseHold('neondb_v65',d),true);
 let reads=0;const x={run:()=>{reads++;throw new Error('PROBE_STOP');},readText:()=>{reads++;throw new Error('PROBE_STOP');},digest:()=>{reads++;throw new Error('PROBE_STOP');}};
 const logs:string[]=[];const log=console.log;console.log=(m:string)=>{logs.push(String(m));};const code=process.exitCode;
 try{
  for(const mode of ['stage','post'])assert.throws(()=>attest([mode,'dpl_'+'1'.repeat(24),'dpl_'+'2'.repeat(24)],process.cwd(),x as never,d),/./);
 }finally{console.log=log;process.exitCode=code;}
 assert.ok(reads>0,'the attestation reached its real reads');assert.equal(logs.length,0,'no CUTOVER_PUBLICATION_HELD verdict was emitted');rmSync(d,{recursive:true});
});
