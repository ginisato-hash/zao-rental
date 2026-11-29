import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {placeHold,readHold,releaseHold,authorizeHold,recordPostAttested,pinCandidate,assertNoPublicationHold,HOLD_FILE} from '../../scripts/production-publication-hold';
import {main as attest} from '../../scripts/production-release-attest';
import {migrationPlan} from '../../packages/db/src/index';
import {releaseAfterAcceptance,pinWebhookCandidate,judgeVerifyTarget,judgeVerifyGroup,WEBHOOK_PROJECT_ID,MAIN_HOST,type ReleaseGate} from '../../scripts/production-publication-release';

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
 assert.throws(()=>recordPostAttested(DEP,SHA,NOW,d),{message:'PRODUCTION_PUBLICATION_HOLD_ATTEST_RECORD_REFUSED'},'no pinned candidate');
 pinCandidate('main',DEP,d);recordPostAttested(DEP,SHA,NOW,d);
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

// A fake provider/git runner that makes the REAL evaluateRelease pass (same shape as release-attestation.test.ts) for stage (alias still on PREV) and post (alias on the candidate).
const PREV='dpl_'+'p'.repeat(24),DIG='c'.repeat(64),PIN_PROJECT='prj_ehUMOzM77em9DVnHJBJffncD5hg7',PIN_TEAM='team_PVka5z4T6OMKBmUcqrK09yJz';
const APPROVAL=JSON.stringify({state:'PUBLICATION_APPROVED',origin:'https://salomon-rental.yuge-zao.com',releaseId:SHA,approvedBy:'ginisato-hash',approvedAt:'2026-11-21T16:47:01Z'});
const fakeX=(mode:'stage'|'post',sha:string=SHA)=>({readText:()=>JSON.stringify({projectId:PIN_PROJECT,orgId:PIN_TEAM}),digest:()=>DIG,run:(cmd:string,args:string[])=>{
 if(cmd==='git'){if(args[0]==='rev-parse')return sha+'\n';if(args[0]==='ls-remote')return sha+'\trefs/heads/main\n';return '';}
 const p=args[2]??'';
 if(p.startsWith('/v9/projects/')&&p.includes('/env?'))return JSON.stringify({envs:[{id:'e1',key:'PRODUCTION_RELEASE_ID',target:['production'],updatedAt:1000},{id:'e2',key:'PRODUCTION_PUBLICATION_APPROVAL',target:['production'],updatedAt:1001}]});
 if(p.startsWith('/v1/projects/'))return JSON.stringify({value:p.endsWith('/e1')?sha:APPROVAL.replace(SHA,sha)});
 if(p.startsWith('/v13/deployments/'))return JSON.stringify({id:p.split('/').pop(),projectId:PIN_PROJECT,target:'production',readyState:'READY',createdAt:2000});
 if(p.startsWith('/v4/aliases/'))return JSON.stringify({deploymentId:mode==='stage'?PREV:CAND});
 if(args[1]==='curl')return JSON.stringify({releaseSha:sha,buildDigest:DIG});
 throw new Error('unexpected '+cmd+' '+args.join(' '));}});
const CAND='dpl_'+'1'.repeat(24),OTHER='dpl_'+'3'.repeat(24),HOOK='dpl_'+'4'.repeat(24);
const quiet=<T>(f:()=>T):T=>{const log=console.log,code=process.exitCode;console.log=()=>{};try{return f();}finally{console.log=log;process.exitCode=code;}};
const N=migrationPlan.length;
const T_OK={status:'CUTOVER_TARGET_STRUCTURE_ONLY_PASS',sourceSha:SHA,registry:N,schemaUnchanged:true,serviceConnections:'NOT_PROVEN_BY_THIS_COMMAND'};
const G_OK={status:'PRODUCTION_GROUP_VERIFIED',registry:N,custodyLink:'APPLIED',groupRoleLogin:false};
const AUTH_T=Date.parse(NOW.toISOString());
const gate=(over:Partial<ReleaseGate>={}):ReleaseGate=>({acceptedSha:()=>SHA,aliasDeployment:async h=>h===MAIN_HOST?CAND:HOOK,deploymentInfo:async()=>({projectId:WEBHOOK_PROJECT_ID,target:'production',readyState:'READY',createdAt:AUTH_T+1000}),
 targetActivated:async()=>true,bindingsConsistent:async()=>true,verifyTargetResult:async()=>T_OK,verifyGroupResult:async()=>G_OK,...over});
test('canonical sequence on the real attestation evaluation: held refusal -> authorize -> stage pins the ONE main candidate -> webhook pin -> post -> acceptance -> release; every deviation is refused',async()=>{
 const d=dir();placeHold('neondb_v65','CREDENTIAL_ISSUANCE',NOW,d);
 const run=(mode:'stage'|'post',id:string,sha?:string)=>quiet(()=>attest([mode,id,PREV],process.cwd(),fakeX(mode,sha) as never,d));
 assert.deepEqual(run('stage',CAND).reasons,['CUTOVER_PUBLICATION_HELD'],'HELD: refused before any read');
 assert.throws(()=>authorizeHold('neondb_v65b',SHA,NOW,d),{message:'PRODUCTION_PUBLICATION_HOLD_AUTHORIZE_REFUSED'});
 assert.throws(()=>authorizeHold('neondb_v65','nothex',NOW,d),{message:'PRODUCTION_PUBLICATION_HOLD_AUTHORIZE_REFUSED'});
 assert.equal(authorizeHold('neondb_v65',SHA,NOW,d).authorizedSha,SHA);
 assert.throws(()=>assertNoPublicationHold(d),{message:'PRODUCTION_PUBLICATION_HELD_BY_CUTOVER'},'an authorized hold is NOT free for ordinary publication');
 // another accepted-main sha is refused even though its own evaluation would pass
 assert.deepEqual(run('stage',CAND,'b'.repeat(40)).reasons,['CUTOVER_PUBLICATION_AUTHORIZATION_MISMATCH']);
 // the post attestation before any pinned candidate is refused
 assert.deepEqual(run('post',CAND).reasons,['CUTOVER_CANDIDATE_MISMATCH']);
 const st=run('stage',CAND);assert.equal(st.status,'PASS');assert.equal((readHold(d) as {candidates:{main:string}}).candidates.main,CAND);
 // release before post/webhook evidence is refused, and the hold stays
 await assert.rejects(()=>releaseAfterAcceptance('neondb_v65',gate(),d),{message:'PRODUCTION_PUBLICATION_RELEASE_EVIDENCE_MISSING'});
 // webhook pin: wrong checkout sha / not the project's READY production candidate are refused; the right one is pinned
 await assert.rejects(()=>pinWebhookCandidate(gate({acceptedSha:()=>'b'.repeat(40)}),HOOK,d),{message:'PRODUCTION_PUBLICATION_AUTHORIZATION_MISMATCH'});
 const info=(o:object)=>async()=>({projectId:WEBHOOK_PROJECT_ID,target:'production',readyState:'READY',createdAt:AUTH_T+1000,...o});
 for(const o of [{projectId:'prj_other'},{target:'preview'},{readyState:'ERROR'},{createdAt:AUTH_T-1000},{createdAt:null}])
  await assert.rejects(()=>pinWebhookCandidate(gate({deploymentInfo:info(o)}),HOOK,d),{message:'PRODUCTION_PUBLICATION_CANDIDATE_REFUSED'},JSON.stringify(o));
 await assert.rejects(()=>pinWebhookCandidate(gate({aliasDeployment:async()=>HOOK}),HOOK,d),{message:'PRODUCTION_PUBLICATION_CANDIDATE_REFUSED'},'already serving the formal alias: not a candidate');
 const pre=gate({aliasDeployment:async()=>PREV});
 assert.equal((await pinWebhookCandidate(pre,HOOK,d)).candidates?.webhook,HOOK);
 assert.equal((await pinWebhookCandidate(pre,HOOK,d)).candidates?.webhook,HOOK,'same candidate: no-op');
 await assert.rejects(()=>pinWebhookCandidate(pre,OTHER,d),{message:'PRODUCTION_PUBLICATION_HOLD_CANDIDATE_PINNED'},'a pin never moves');
 // a different main candidate cannot be promoted/attested post: only the pinned one
 assert.deepEqual(run('post',OTHER).reasons.includes('CUTOVER_CANDIDATE_MISMATCH'),true);
 const po=run('post',CAND);assert.equal(po.status,'PASS');assert.equal((readHold(d) as {postAttested:{deploymentId:string}}).postAttested.deploymentId,CAND);
 // acceptance gates: each failing condition keeps the hold
 const cases:Array<[Partial<ReleaseGate>,string]>=[
  [{acceptedSha:()=>'b'.repeat(40)},'AUTHORIZATION_MISMATCH'],
  [{aliasDeployment:async h=>h===MAIN_HOST?OTHER:HOOK},'RELEASE_MAIN_ALIAS_NOT_CANDIDATE'],
  [{aliasDeployment:async h=>h===MAIN_HOST?CAND:OTHER},'RELEASE_WEBHOOK_ALIAS_NOT_CANDIDATE'],
  [{targetActivated:async()=>false},'HOLD_NOT_ACTIVATED'],
  [{bindingsConsistent:async()=>false},'HOLD_BINDINGS_NOT_CONSISTENT'],
  [{verifyTargetResult:async()=>({...T_OK,status:'CUTOVER_TARGET_VERIFY_FAILED'})},'RELEASE_VERIFY_TARGET_FAILED'],
  [{verifyGroupResult:async()=>({...G_OK,registry:64,custodyLink:'NOT_APPLIED'})},'RELEASE_VERIFY_GROUP_FAILED']];
 for(const [over,code] of cases){await assert.rejects(()=>releaseAfterAcceptance('neondb_v65',gate(over),d),{message:'PRODUCTION_PUBLICATION_'+code});assert.notEqual(readHold(d),null,code+': hold kept');}
 // forward-fix recovery after the boundary: a NEW accepted-main sha re-authorizes, the hold stays, the old evidence is invalid and a new candidate must be attested
 const NEW='b'.repeat(40);const re=authorizeHold('neondb_v65',NEW,NOW,d);
 assert.equal(re.authorizedSha,NEW);assert.equal(re.postAttested,undefined);assert.equal(re.candidates,undefined);
 await assert.rejects(()=>releaseAfterAcceptance('neondb_v65',gate({acceptedSha:()=>NEW}),d),{message:'PRODUCTION_PUBLICATION_RELEASE_EVIDENCE_MISSING'});
 assert.equal(quiet(()=>attest(['stage',CAND,PREV],process.cwd(),fakeX('stage',NEW) as never,d)).status,'PASS');
 await pinWebhookCandidate(gate({acceptedSha:()=>NEW,aliasDeployment:async()=>PREV}),HOOK,d);
 assert.equal(quiet(()=>attest(['post',CAND,PREV],process.cwd(),fakeX('post',NEW) as never,d)).status,'PASS');
 assert.equal(await releaseAfterAcceptance('neondb_v65',gate({acceptedSha:()=>NEW,verifyTargetResult:async()=>({...T_OK,sourceSha:NEW})}),d),true);
 assert.equal(readHold(d),null);rmSync(d,{recursive:true});
});
test('a damaged hold stays a hold; authorization needs an existing hold',()=>{
 const d=dir();assert.throws(()=>authorizeHold('neondb_v65',SHA,NOW,d),{message:'PRODUCTION_PUBLICATION_HOLD_NOT_PLACED'});
 placeHold('neondb_v65','X',NOW,d);
 writeFileSync(join(d,HOLD_FILE),JSON.stringify({version:'production-publication-hold/1',state:'PUBLICATION_AUTHORIZED',target:'neondb_v65',reason:'X',placedAt:'t'}));
 assert.equal(readHold(d),'MALFORMED','authorized without a sha is damaged, so still held');
 writeFileSync(join(d,HOLD_FILE),JSON.stringify({version:'production-publication-hold/1',state:'PUBLICATION_AUTHORIZED',target:'neondb_v65',reason:'X',placedAt:'t',authorizedAt:'t',authorizedSha:SHA,postAttested:{deploymentId:DEP,releaseSha:SHA,at:'t'}}));
 assert.equal(readHold(d),'MALFORMED','a post attestation without the pinned candidate is damaged');
 rmSync(d,{recursive:true});
});

test('judging the REAL verifier results: exit-0-with-FAILED, an old database (64/65), another sha or an inconclusive shape are all refused; the target full-plan results are accepted',()=>{
 assert.equal(judgeVerifyTarget(T_OK,SHA,N),true);
 assert.equal(judgeVerifyTarget({...T_OK,status:'CUTOVER_TARGET_FULLY_VERIFIED'},SHA,N),true);
 for(const bad of [{...T_OK,status:'CUTOVER_TARGET_VERIFY_FAILED'},{...T_OK,sourceSha:'b'.repeat(40)},{...T_OK,registry:64},{...T_OK,registry:65},{...T_OK,schemaUnchanged:false},{...T_OK,serviceConnections:undefined},null,'ok',{}])
  assert.equal(judgeVerifyTarget(bad,SHA,N),false,JSON.stringify(bad));
 assert.equal(judgeVerifyGroup(G_OK,N),true);
 for(const bad of [{...G_OK,registry:64},{...G_OK,registry:65,custodyLink:'APPLIED'},{...G_OK,custodyLink:'NOT_APPLIED'},{...G_OK,groupRoleLogin:true},{...G_OK,status:'X'},null,{}])
  assert.equal(judgeVerifyGroup(bad,N),false,JSON.stringify(bad));
});
test('a pinned candidate never moves; re-authorization (new sha, or the same sha with reset) invalidates candidates and evidence while the hold stays',()=>{
 const d=dir();placeHold('neondb_v65','X',NOW,d);authorizeHold('neondb_v65',SHA,NOW,d);
 pinCandidate('main',CAND,d);assert.equal(pinCandidate('main',CAND,d).candidates?.main,CAND);
 assert.throws(()=>pinCandidate('main',OTHER,d),{message:'PRODUCTION_PUBLICATION_HOLD_CANDIDATE_PINNED'});
 assert.equal(authorizeHold('neondb_v65',SHA,NOW,d).candidates?.main,CAND,'plain same-sha authorize is idempotent');
 const r=authorizeHold('neondb_v65',SHA,NOW,d,true);assert.equal(r.candidates,undefined);assert.equal(pinCandidate('main',OTHER,d).candidates?.main,OTHER);
 rmSync(d,{recursive:true});
});
