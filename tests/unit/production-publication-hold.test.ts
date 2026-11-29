import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {placeHold,readHold,releaseHold,authorizeHold,recordPostAttested,assertNoPublicationHold,HOLD_FILE} from '../../scripts/production-publication-hold';
import {main as attest,authorizedHoldVerdict} from '../../scripts/production-release-attest';

const NOW=new Date('2026-11-29T02:00:00Z');
const SHA='a'.repeat(40),DEP='dpl_'+'1'.repeat(24);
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
 assert.throws(()=>releaseHold('neondb_v65',d),{message:'PRODUCTION_PUBLICATION_HOLD_RELEASE_REFUSED'},'a plain HELD hold is never released');
 authorizeHold('neondb_v65',SHA,NOW,d);
 assert.throws(()=>releaseHold('neondb_v65',d),{message:'PRODUCTION_PUBLICATION_HOLD_RELEASE_REFUSED'},'authorized but not yet post-attested');
 recordPostAttested(DEP,SHA,NOW,d);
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

test('AUTHORIZED hold: the canonical attestation proceeds to its real reads, bound to exactly the authorized sha; a post PASS is recorded; only then can the hold be released',()=>{
 const d=dir();placeHold('neondb_v65','CREDENTIAL_ISSUANCE',NOW,d);
 assert.throws(()=>authorizeHold('neondb_v65b',SHA,NOW,d),{message:'PRODUCTION_PUBLICATION_HOLD_AUTHORIZE_REFUSED'});
 assert.throws(()=>authorizeHold('neondb_v65','nothex',NOW,d),{message:'PRODUCTION_PUBLICATION_HOLD_AUTHORIZE_REFUSED'});
 const a=authorizeHold('neondb_v65',SHA,NOW,d);assert.equal(a.state,'PUBLICATION_AUTHORIZED');assert.equal(a.authorizedSha,SHA);
 assert.deepEqual(authorizeHold('neondb_v65',SHA,new Date('2031-01-01'),d),a,'idempotent for the same sha');
 assert.throws(()=>authorizeHold('neondb_v65','b'.repeat(40),NOW,d),{message:'PRODUCTION_PUBLICATION_HOLD_AUTHORIZE_REFUSED'},'a different sha is refused');
 assert.doesNotThrow(()=>assertNoPublicationHold(d),'the canonical path may run');
 // the attestation now reaches its real reads (it does not stop at the hold)
 let reads=0;const x={run:()=>{reads++;throw new Error('PROBE_STOP');},readText:()=>{reads++;throw new Error('PROBE_STOP');},digest:()=>{reads++;throw new Error('PROBE_STOP');}};
 for(const mode of ['stage','post'])assert.throws(()=>attest([mode,DEP,'dpl_'+'2'.repeat(24)],process.cwd(),x as never,d),/./);
 assert.ok(reads>0);
 const pass=(m:'stage'|'post')=>({mode:m,status:'PASS' as const,reasons:[],releaseSha:SHA,deploymentId:DEP});
 const fail=(m:'stage'|'post')=>({mode:m,status:'FAIL' as const,reasons:['X'],releaseSha:SHA,deploymentId:DEP});
 assert.equal(authorizedHoldVerdict(readHold(d),'b'.repeat(40),'post',pass('post'),d),'CUTOVER_PUBLICATION_AUTHORIZATION_MISMATCH','another release stays held');
 assert.equal(authorizedHoldVerdict(readHold(d),SHA,'stage',pass('stage'),d),null);assert.equal((readHold(d) as {postAttested?:unknown}).postAttested,undefined,'a stage PASS records nothing');
 assert.equal(authorizedHoldVerdict(readHold(d),SHA,'post',fail('post'),d),null);assert.equal((readHold(d) as {postAttested?:unknown}).postAttested,undefined,'a post FAIL records nothing');
 assert.throws(()=>releaseHold('neondb_v65',d),{message:'PRODUCTION_PUBLICATION_HOLD_RELEASE_REFUSED'});
 assert.equal(authorizedHoldVerdict(readHold(d),SHA,'post',pass('post'),d),null);
 assert.equal((readHold(d) as {postAttested:{deploymentId:string}}).postAttested.deploymentId,DEP);
 assert.equal(releaseHold('neondb_v65',d),true);assert.equal(readHold(d),null);
 assert.equal(authorizedHoldVerdict(null,SHA,'post',pass('post'),d),null);
 rmSync(d,{recursive:true});
});
test('a HELD or damaged hold refuses even an otherwise valid verdict; authorization needs an existing hold',()=>{
 const d=dir();assert.throws(()=>authorizeHold('neondb_v65',SHA,NOW,d),{message:'PRODUCTION_PUBLICATION_HOLD_NOT_PLACED'});
 placeHold('neondb_v65','X',NOW,d);
 assert.equal(authorizedHoldVerdict(readHold(d),SHA,'post',{mode:'post',status:'PASS',reasons:[],releaseSha:SHA,deploymentId:DEP},d),'CUTOVER_PUBLICATION_HELD');
 writeFileSync(join(d,HOLD_FILE),JSON.stringify({version:'production-publication-hold/1',state:'PUBLICATION_AUTHORIZED',target:'neondb_v65',reason:'X',placedAt:'t'}));
 assert.equal(readHold(d),'MALFORMED','authorized without a sha is damaged, so still held');
 rmSync(d,{recursive:true});
});
