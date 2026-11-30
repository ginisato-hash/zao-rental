import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {placeHold,readHold,releaseHold,authorizeHold,recordPostAttested,pinCandidate,assertNoPublicationHold,HOLD_FILE} from '../../scripts/production-publication-hold';
import {main as attest} from '../../scripts/production-release-attest';
import {migrationPlan} from '../../packages/db/src/index';
import {releaseAfterAcceptance,pinWebhookCandidate,judgeVerifyTarget,judgeVerifyGroup,judgeRuntimeRelease,judgeRuntimeReady,judgeReceiverLive,judgeReceiverDatabase,judgeBackupSwitch,candidateIdentity,deploymentInfoFromApi,countServed,qualifyWorkerTicks,WORKER_TICK_MIN_SPACING_MS,REQUIRED_COMPLETED_TICKS,WEBHOOK_PROJECT_ID,MAIN_HOST,WEBHOOK_HOST,type ReleaseGate} from '../../scripts/production-publication-release';
import {PRODUCTION_INGRESS_CLASSIFICATION} from '../../apps/webhook-ingress/src/config';
import {buildBindingTable,verifyBindings,type RoleFact} from '../../scripts/production-cutover-bindings';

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
// AFTER the switch the canonical LOGIN set (bindings, POST_SWITCH) includes the group role: the release judges the post state, not the prewindow NOLOGIN one.
const G_OK={status:'PRODUCTION_GROUP_VERIFIED',registry:N,custodyLink:'APPLIED',groupRoleLogin:true};
const BACKUP_OK={version:'production-cutover-backup-switch/1',state:'SWITCHED',target:'neondb_v65',runId:77,scheduledAt:'2026-11-29T03:17:11.000Z',objectKey:'hourly/2026/11/29/2026-11-29T03-17-11-000Z.dump.age',ciphertextSha256:'c'.repeat(64),at:'2026-11-29T03:30:00.000Z'};
const RECV_DB=(o:Record<string,unknown>={})=>({user:'neondb_v65_pay_receipt',database:'neondb_v65',tls:true,authorized:true,checkedAt:new Date().toISOString(),...o});
const recvDb=(top:Record<string,unknown>={},db:Record<string,unknown>={})=>({classification:PRODUCTION_INGRESS_CLASSIFICATION,deploymentId:HOOK,db:RECV_DB(db),...top});
const probes=(sha:string,over:Record<string,unknown>={})=>async(u:string)=>{const m:Record<string,unknown>={['https://'+MAIN_HOST+'/api/release']:{status:200,body:{releaseSha:sha,buildDigest:'d'.repeat(64)}},['https://'+MAIN_HOST+'/api/readiness']:{status:200,body:{status:'READY'}},['https://'+WEBHOOK_HOST+'/health']:{status:200,body:{classification:PRODUCTION_INGRESS_CLASSIFICATION}},['https://'+WEBHOOK_HOST+'/health?db=1']:{status:200,body:recvDb()},...over};return (m[u]??null) as never;};
const AUTH_T=Date.parse(NOW.toISOString());
const gate=(over:Partial<ReleaseGate>={}):ReleaseGate=>{const sha=over.acceptedSha?over.acceptedSha():SHA;return {acceptedSha:()=>SHA,aliasDeployment:async h=>h===MAIN_HOST?CAND:HOOK,deploymentInfo:async()=>({projectId:WEBHOOK_PROJECT_ID,target:'production',readyState:'READY',createdAt:AUTH_T+1000,releaseSha:sha,dirty:false}),
 targetActivated:async()=>true,bindingsConsistent:async()=>true,verifyTargetResult:async()=>T_OK,verifyGroupResult:async()=>G_OK,httpProbe:probes(sha),backupSwitchEvidence:()=>BACKUP_OK,workerTicks:async()=>REQUIRED_COMPLETED_TICKS,servedBy:async()=>1,...over};};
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
 const info=(o:object)=>async()=>({projectId:WEBHOOK_PROJECT_ID,target:'production',readyState:'READY',createdAt:AUTH_T+1000,releaseSha:SHA,dirty:false,...o});
 for(const o of [{projectId:'prj_other'},{target:'preview'},{readyState:'ERROR'},{createdAt:AUTH_T-1000},{createdAt:null}])
  await assert.rejects(()=>pinWebhookCandidate(gate({deploymentInfo:info(o)}),HOOK,d),{message:'PRODUCTION_PUBLICATION_CANDIDATE_REFUSED'},JSON.stringify(o));
 await assert.rejects(()=>pinWebhookCandidate(gate({aliasDeployment:async()=>HOOK}),HOOK,d),{message:'PRODUCTION_PUBLICATION_CANDIDATE_REFUSED'},'already serving the formal alias: not a candidate');
 await assert.rejects(()=>pinWebhookCandidate(gate({aliasDeployment:async()=>null}),HOOK,d),{message:'PRODUCTION_PUBLICATION_CANDIDATE_REFUSED'},'an unreadable alias cannot show the candidate is not already live');
 // the candidate itself must be attributable to the authorized accepted-main sha, from a clean checkout
 for(const o of [{releaseSha:'b'.repeat(40)},{releaseSha:null},{releaseSha:undefined},{dirty:true},{dirty:null}])
  await assert.rejects(()=>pinWebhookCandidate(gate({deploymentInfo:info(o)}),HOOK,d),{message:'PRODUCTION_PUBLICATION_CANDIDATE_IDENTITY_REFUSED'},JSON.stringify(o));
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
  [{verifyGroupResult:async()=>({...G_OK,registry:64,custodyLink:'NOT_APPLIED'})},'RELEASE_VERIFY_GROUP_FAILED'],
  [{verifyGroupResult:async()=>({...G_OK,groupRoleLogin:false})},'RELEASE_VERIFY_GROUP_FAILED'],
  // non-destructive acceptance of what verify-target does not prove: runtime identity/readiness, receiver, backup, worker
  [{httpProbe:probes(SHA,{['https://'+MAIN_HOST+'/api/release']:{status:200,body:{releaseSha:'b'.repeat(40),buildDigest:'d'.repeat(64)}}})},'RELEASE_RUNTIME_NOT_ACCEPTED'],
  [{httpProbe:probes(SHA,{['https://'+MAIN_HOST+'/api/release']:null})},'RELEASE_RUNTIME_NOT_ACCEPTED'],
  [{httpProbe:probes(SHA,{['https://'+MAIN_HOST+'/api/readiness']:{status:503,body:{status:'UNAVAILABLE'}}})},'RELEASE_RUNTIME_NOT_READY'],
  [{httpProbe:probes(SHA,{['https://'+WEBHOOK_HOST+'/health']:{status:502,body:null}})},'RELEASE_RECEIVER_NOT_ACCEPTED'],
  [{backupSwitchEvidence:()=>null},'RELEASE_BACKUP_NOT_ACCEPTED'],
  [{backupSwitchEvidence:()=>({...BACKUP_OK,target:'neondb_v65b'})},'RELEASE_BACKUP_NOT_ACCEPTED'],
  [{backupSwitchEvidence:()=>({...BACKUP_OK,at:'2026-11-29T01:00:00.000Z'})},'RELEASE_BACKUP_NOT_ACCEPTED'],
  [{workerTicks:async()=>REQUIRED_COMPLETED_TICKS-1},'RELEASE_WORKER_NOT_OBSERVED'],
  [{workerTicks:async()=>0},'RELEASE_WORKER_NOT_OBSERVED'],
  // the receiver answered 200 but with the NON-production class (not configured), or the answer was not served by the pinned candidate
  [{httpProbe:probes(SHA,{['https://'+WEBHOOK_HOST+'/health']:{status:200,body:{classification:'WEBHOOK_INGRESS_ONLY'}}})},'RELEASE_RECEIVER_NOT_ACCEPTED'],
  [{servedBy:async()=>0},'RELEASE_RECEIVER_NOT_ACCEPTED'],
  // the receiver's REAL role/database/TLS connection (`/health?db=1`) must come from the pinned candidate, as the receiver role of the target, over verified TLS, freshly
  [{httpProbe:probes(SHA,{['https://'+WEBHOOK_HOST+'/health?db=1']:{status:503,body:{classification:'RECEIVER_DB_UNREACHABLE'}}})},'RELEASE_RECEIVER_DB_NOT_PROVEN'],
  [{httpProbe:probes(SHA,{['https://'+WEBHOOK_HOST+'/health?db=1']:null})},'RELEASE_RECEIVER_DB_NOT_PROVEN'],
  [{httpProbe:probes(SHA,{['https://'+WEBHOOK_HOST+'/health?db=1']:{status:200,body:recvDb({deploymentId:OTHER})}})},'RELEASE_RECEIVER_DB_NOT_PROVEN'],
  [{httpProbe:probes(SHA,{['https://'+WEBHOOK_HOST+'/health?db=1']:{status:200,body:recvDb({},{user:'neondb_v65_pay_dispatch'})}})},'RELEASE_RECEIVER_DB_NOT_PROVEN'],
  [{httpProbe:probes(SHA,{['https://'+WEBHOOK_HOST+'/health?db=1']:{status:200,body:recvDb({},{database:'neondb'})}})},'RELEASE_RECEIVER_DB_NOT_PROVEN'],
  [{httpProbe:probes(SHA,{['https://'+WEBHOOK_HOST+'/health?db=1']:{status:200,body:recvDb({},{tls:false})}})},'RELEASE_RECEIVER_DB_NOT_PROVEN'],
  [{httpProbe:probes(SHA,{['https://'+WEBHOOK_HOST+'/health?db=1']:{status:200,body:recvDb({},{checkedAt:'2026-11-29T01:00:00.000Z'})}})},'RELEASE_RECEIVER_DB_NOT_PROVEN']];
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
 for(const bad of [{...G_OK,registry:64},{...G_OK,registry:65,custodyLink:'APPLIED'},{...G_OK,custodyLink:'NOT_APPLIED'},{...G_OK,groupRoleLogin:false},{...G_OK,groupRoleLogin:undefined},{...G_OK,status:'X'},null,{}])
  assert.equal(judgeVerifyGroup(bad,N),false,JSON.stringify(bad));
});
test('the post-switch group LOGIN judgement and the bindings reconciliation succeed from the SAME role facts (and the prewindow NOLOGIN state is the other half, never mixed)',()=>{
 const table=buildBindingTable('neondb','neondb_v65');
 const groupRow=table.roles.find(r=>r.role==='neondb_v65_group')!;
 assert.equal(groupRow.loginAfterSwitch,true,'the canonical LOGIN set includes the group role');
 const facts=(stage:'PRE_SWITCH'|'POST_SWITCH')=>Object.fromEntries(table.roles.map(r=>[r.role,{exists:true,login:stage==='POST_SWITCH'&&r.loginAfterSwitch,superuser:false,createdb:false,createrole:false,memberships:[...r.allowedMemberships]} as RoleFact]));
 const loginFindings=(stage:'PRE_SWITCH'|'POST_SWITCH')=>verifyBindings(table,{vercel:{main:[],webhook:[]},github:{secrets:[],variables:[]},roles:facts(stage),stage,credentialEpoch:0}).filter(f=>f.code==='ROLE_LOGIN_STATE'||f.code==='ROLE_MISSING');
 assert.deepEqual(loginFindings('POST_SWITCH'),[],'POST_SWITCH roles as the switch leaves them reconcile');
 assert.deepEqual(loginFindings('PRE_SWITCH'),[],'PRE_SWITCH roles (all NOLOGIN) reconcile');
 const post=facts('POST_SWITCH'),pre=facts('PRE_SWITCH');
 assert.equal(judgeVerifyGroup({...G_OK,groupRoleLogin:post.neondb_v65_group!.login},N),true,'the same post facts satisfy the release judgement');
 assert.equal(judgeVerifyGroup({...G_OK,groupRoleLogin:pre.neondb_v65_group!.login},N),false,'a group role still NOLOGIN is an unfinished switch');
});
test('provider records: only 200 answers of THAT deployment and path, not before the cut-off, are counted ONCE per request id; malformed or foreign lines are ignored',()=>{
 const T=Date.parse('2026-11-30T00:00:00.000Z'),o={deploymentId:CAND,path:'/api/internal/worker-tick',sinceMs:T};let k=0;
 const rec=(over:Record<string,unknown>={},type='invocation')=>JSON.stringify({type,data:{timestamp:'2026-11-30T00:01:00.000Z',deploymentId:CAND,requestPath:'/api/internal/worker-tick',httpStatus:200,requestId:'req-'+(++k),...over}});
 assert.equal(countServed([rec(),rec({timestamp:'2026-11-30T00:02:00.000Z'}),rec({},'request')],o),3);
 // the same provider record twice (page boundary / re-query) is ONE
 const dup=rec({requestId:'same'});assert.equal(countServed([dup,dup,rec({requestId:'same',timestamp:'2026-11-30T00:03:00.000Z'})],o),1,'a repeated request id counts once');
 assert.equal(countServed([rec({requestId:undefined}),rec({requestId:''})],o),0,'no request id, no count');
 for(const bad of [rec({httpStatus:500}),rec({httpStatus:202}),rec({httpStatus:401}),rec({deploymentId:OTHER}),rec({requestPath:'/api/health'}),rec({timestamp:'2026-11-29T23:59:59.000Z'}),rec({timestamp:undefined}),rec({},'summary'),'not json','{"type":"invocation"}',JSON.stringify({type:'invocation',data:null})])assert.equal(countServed([bad],o),0,String(bad).slice(0,60));
 assert.equal(countServed([],o),0);
});
test('worker ticks are bound to the database and roles: provider invocation + runtime log of the SAME request id (real record shapes), distinct natural ticks only',()=>{
 const T=Date.parse('2026-11-30T00:00:00.000Z'),o={deploymentId:CAND,sinceMs:T,database:'neondb_v65'};
 const ROLES=['neondb_v65_pay_dispatch','neondb_v65_pay_truth','neondb_v65_pay_projection'];
 // Shapes exactly as `vercel logs function-invocations --json` and `vercel logs --json` return them (captured read-only from a live production deployment; ids replaced).
 const inv=(id:string,at:string,over:Record<string,unknown>={})=>JSON.stringify({type:'invocation',data:{timestamp:at,projectId:'prj_x',requestId:id,invocationId:'01M8MYKKMPF0PVX2JX21JTXPNK',deploymentId:CAND,environment:'production',requestHostname:'h.vercel.app',requestPath:'/api/internal/worker-tick',requestMethod:'GET',httpStatus:200,route:'/api/internal/worker-tick',pathType:'streaming_func',runtime:'nodejs24.x',clientUserAgent:'vercel-cron/1.0',...over}});
 const log=(id:string,at:string,msg:Record<string,unknown>|string,over:Record<string,unknown>={})=>JSON.stringify({type:'log',data:{timestamp:at,projectId:'prj_x',requestId:id,branch:'',deploymentId:CAND,domain:'h.vercel.app',environment:'production',requestPath:'/api/internal/worker-tick',requestMethod:'GET',source:'function',isSystemLog:false,level:'info',message:typeof msg==='string'?msg:JSON.stringify(msg),stream:'stdout',...over}});
 const ok=(extra:Record<string,unknown>={})=>({event:'normal_worker_tick',state:'COMPLETED',groupNotifications:'PROCESSED',projected:0,database:'neondb_v65',roles:ROLES,durationMs:194,...extra});
 const t1='2026-11-30T00:01:18.194Z',t2='2026-11-30T00:02:18.194Z',t3='2026-11-30T00:02:30.000Z';
 const good=[[inv('a',t1),inv('b',t2)],[log('a',t1,ok()),log('b',t2,ok())]] as const;
 assert.equal(qualifyWorkerTicks([...good[0]],[...good[1]],o),2);
 assert.equal(qualifyWorkerTicks([...good[0],...good[0]],[...good[1],...good[1]],o),2,'the same records twice are the same two ticks');
 assert.equal(REQUIRED_COMPLETED_TICKS,2);assert.equal(WORKER_TICK_MIN_SPACING_MS,30_000);
 // two requests 12 seconds apart are one natural tick, not two
 assert.equal(qualifyWorkerTicks([inv('b',t2),inv('c',t3)],[log('b',t2,ok()),log('c',t3,ok())],o),1,'a burst is not two scheduler ticks');
 // each condition alone disqualifies the tick
 const one=(i:string,l:string)=>qualifyWorkerTicks([i],[l],o);
 assert.equal(one(inv('a',t1),log('a',t1,ok())),1);
 for(const [name,i,l] of [
  ['log of ANOTHER request',inv('a',t1),log('z',t1,ok())],
  ['no database in the log',inv('a',t1),log('a',t1,ok({database:undefined}))],
  ['another database',inv('a',t1),log('a',t1,ok({database:'neondb'}))],
  ['a role of the old database',inv('a',t1),log('a',t1,ok({roles:['neondb_pay_dispatch','neondb_pay_truth','neondb_pay_projection']}))],
  ['one role missing',inv('a',t1),log('a',t1,ok({roles:ROLES.slice(1)}))],
  ['not COMPLETED',inv('a',t1),log('a',t1,ok({state:'STOP'}))],
  ['another event',inv('a',t1),log('a',t1,ok({event:'normal_worker_tick_dormant'}))],
  ['message is not JSON',inv('a',t1),log('a',t1,'not json')],
  ['not a function log',inv('a',t1),log('a',t1,ok(),{source:'middleware'})],
  ['HTTP 202',inv('a',t1,{httpStatus:202}),log('a',t1,ok())],
  ['not a scheduler caller',inv('a',t1,{clientUserAgent:'Mozilla/5.0'}),log('a',t1,ok())],
  ['another deployment',inv('a',t1,{deploymentId:OTHER}),log('a',t1,ok())],
  ['before the cut-off',inv('a','2026-11-29T23:59:00.000Z'),log('a','2026-11-29T23:59:00.000Z',ok())],
  ['no request id',inv('' ,t1),log('',t1,ok())],
 ] as Array<[string,string,string]>)assert.equal(one(i,l),0,name);
 assert.equal(qualifyWorkerTicks([],[],o),0);
});
test('receiver database proof: pinned candidate, target receiver role, verified TLS, fresh; anything else is refused',()=>{
 const now=Date.now(),since=now-3600_000,o={deploymentId:HOOK,database:'neondb_v65',sinceMs:since,nowMs:now};
 const p=(body:unknown,status=200)=>({status,body});
 assert.equal(judgeReceiverDatabase(p(recvDb()),o),true);
 for(const bad of [null,p(recvDb(),503),p(null),p(recvDb({classification:'WEBHOOK_INGRESS_ONLY'})),p(recvDb({deploymentId:OTHER})),p(recvDb({deploymentId:null})),p(recvDb({},{user:'neondb_v65_pay_truth'})),p(recvDb({},{user:'neondb_pay_receipt'})),p(recvDb({},{database:'neondb_v65b'})),p(recvDb({},{tls:false})),p(recvDb({},{authorized:false})),
  p(recvDb({},{checkedAt:new Date(since-1000).toISOString()})),p(recvDb({},{checkedAt:new Date(now-600_000).toISOString()})),p(recvDb({},{checkedAt:new Date(now+600_000).toISOString()})),p(recvDb({},{checkedAt:'garbage'})),p(recvDb({db:null}))])assert.equal(judgeReceiverDatabase(bad as never,o),false,JSON.stringify(bad).slice(0,120));
});
test('acceptance judgements: runtime identity must be the authorized sha, readiness READY, the receiver alive, the backup record this target\'s and fresh',()=>{
 const p=(status:number,body:unknown)=>({status,body});
 assert.equal(judgeRuntimeRelease(p(200,{releaseSha:SHA,buildDigest:'d'.repeat(64)}),SHA),true);
 for(const bad of [null,p(500,{releaseSha:SHA,buildDigest:'d'.repeat(64)}),p(200,{releaseSha:'UNBOUND',buildDigest:'d'.repeat(64)}),p(200,{releaseSha:SHA,buildDigest:'UNBUILT'}),p(200,{releaseSha:'b'.repeat(40),buildDigest:'d'.repeat(64)}),p(200,null)])assert.equal(judgeRuntimeRelease(bad as never,SHA),false);
 assert.equal(judgeRuntimeReady(p(200,{status:'READY'})),true);assert.equal(judgeRuntimeReady(p(503,{status:'UNAVAILABLE'})),false);assert.equal(judgeRuntimeReady(null),false);assert.equal(judgeRuntimeReady(p(200,{status:'UNAVAILABLE'})),false);
 assert.equal(judgeReceiverLive(p(200,{classification:PRODUCTION_INGRESS_CLASSIFICATION})),true);assert.equal(judgeReceiverLive(p(200,null)),false,'a bare 200 proves nothing');assert.equal(judgeReceiverLive(p(200,{classification:'WEBHOOK_INGRESS_ONLY'})),false);assert.equal(judgeReceiverLive(p(404,{classification:PRODUCTION_INGRESS_CLASSIFICATION})),false);assert.equal(judgeReceiverLive(null),false);
 const since=Date.parse(NOW.toISOString());
 assert.equal(judgeBackupSwitch(BACKUP_OK,'neondb_v65',since),true);
 for(const bad of [null,{...BACKUP_OK,state:'ROLLED_BACK'},{...BACKUP_OK,target:'neondb_v65b'},{...BACKUP_OK,ciphertextSha256:'zz'},{...BACKUP_OK,objectKey:'daily/x'},{...BACKUP_OK,at:'2026-11-28T00:00:00.000Z'},{...BACKUP_OK,runId:undefined}])assert.equal(judgeBackupSwitch(bad,'neondb_v65',since),false,JSON.stringify(bad));
});
test('the release is fixed to the adopted target: another database name is refused, never validated through verify-target of the default',async()=>{
 const d=dir();placeHold('neondb_v65b','X',NOW,d);authorizeHold('neondb_v65b',SHA,NOW,d);
 await assert.rejects(()=>releaseAfterAcceptance('neondb_v65b',gate(),d),{message:'PRODUCTION_PUBLICATION_HOLD_RELEASE_REFUSED'});
 assert.notEqual(readHold(d),null);rmSync(d,{recursive:true});
});
test('a pinned candidate never moves; re-authorization (new sha, or the same sha with reset) invalidates candidates and evidence while the hold stays',()=>{
 const d=dir();placeHold('neondb_v65','X',NOW,d);authorizeHold('neondb_v65',SHA,NOW,d);
 pinCandidate('main',CAND,d);assert.equal(pinCandidate('main',CAND,d).candidates?.main,CAND);
 assert.throws(()=>pinCandidate('main',OTHER,d),{message:'PRODUCTION_PUBLICATION_HOLD_CANDIDATE_PINNED'});
 assert.equal(authorizeHold('neondb_v65',SHA,NOW,d).candidates?.main,CAND,'plain same-sha authorize is idempotent');
 const r=authorizeHold('neondb_v65',SHA,NOW,d,true);assert.equal(r.candidates,undefined);assert.equal(pinCandidate('main',OTHER,d).candidates?.main,OTHER);
 rmSync(d,{recursive:true});
});

test('candidate identity from the provider record in the REAL CLI shape: clean = valid CLI gitCommitSha and NO gitDirty key; anything else is refused (measured with CLI 68.0.0)',async()=>{
 // Shapes as the provider returns them for CLI deployments: a clean tree writes no gitDirty key at all; a dirty tree writes gitDirty:"1"; the CLI never writes "0".
 const base={gitCommitAuthorName:'x',gitCommitAuthorEmail:'x',gitCommitMessage:'x',gitCommitRef:'HEAD',gitCommitSha:SHA,gitRootDirectory:'',actor:'x',lambdaRuntimeStats:'{}'};
 const clean={...base,releaseSha:SHA};
 assert.deepEqual(candidateIdentity(clean),{releaseSha:SHA,dirty:false},'the measured clean webhook candidate (operator releaseSha agrees with the CLI sha)');
 assert.deepEqual(candidateIdentity(base),{releaseSha:SHA,dirty:false},'the measured clean main candidate (no operator field at all)');
 assert.deepEqual(candidateIdentity({...base,gitDirty:'1'}),{releaseSha:SHA,dirty:true},'the measured dirty-tree deployment');
 // refused: dirty values that are not the CLI\'s own, wrong types, missing or malformed CLI sha, contradictions, self-declared substitutes
 for(const bad of [{...base,gitDirty:'0'},{...base,gitDirty:null},{...base,gitDirty:''},{...base,gitDirty:false},{...base,gitDirty:0},{...base,gitDirty:undefined},{...base,gitDirty:'true'}]){
  const r=candidateIdentity(bad);assert.notEqual(r.dirty,false,JSON.stringify(bad.gitDirty));assert.ok(r.dirty===true||r.dirty===null);
 }
 for(const bad of [{},null,undefined,'x',[],{releaseSha:SHA},{githubCommitSha:SHA},{...base,gitCommitSha:undefined},{...base,gitCommitSha:null},{...base,gitCommitSha:''},{...base,gitCommitSha:SHA.slice(1)},{...base,gitCommitSha:SHA.toUpperCase()},{...base,gitCommitSha:12345},
  {...base,releaseSha:'b'.repeat(40)},{...base,releaseSha:null},{...base,releaseSha:''},{...base,githubCommitSha:'b'.repeat(40)}])
  assert.deepEqual(candidateIdentity(bad),{releaseSha:null,dirty:null},JSON.stringify(bad)?.slice(0,80));
 // adapter from the provider's raw deployment record to the gate's facts, then through the existing pin
 const raw=(meta:unknown,over:Record<string,unknown>={})=>({id:HOOK,projectId:WEBHOOK_PROJECT_ID,target:'production',readyState:'READY',createdAt:AUTH_T+1000,meta,...over});
 assert.deepEqual(deploymentInfoFromApi(raw(clean)),{projectId:WEBHOOK_PROJECT_ID,target:'production',readyState:'READY',createdAt:AUTH_T+1000,releaseSha:SHA,dirty:false});
 const pinWith=async(meta:unknown)=>{const d=dir();placeHold('neondb_v65','X',NOW,d);authorizeHold('neondb_v65',SHA,NOW,d);return pinWebhookCandidate(gate({deploymentInfo:async()=>deploymentInfoFromApi(raw(meta)),aliasDeployment:async()=>PREV}),HOOK,d);};
 assert.equal((await pinWith(clean)).candidates?.webhook,HOOK,'a real clean candidate is pinned');
 assert.equal((await pinWith(base)).candidates?.webhook,HOOK);
 for(const bad of [{...base,gitDirty:'1'},{...base,gitDirty:'0'},{...base,gitCommitSha:'b'.repeat(40)},{...base,gitCommitSha:undefined},{},{...base,releaseSha:'b'.repeat(40)}])
  await assert.rejects(()=>pinWith(bad),{message:'PRODUCTION_PUBLICATION_CANDIDATE_IDENTITY_REFUSED'},JSON.stringify(bad).slice(0,80));
});
