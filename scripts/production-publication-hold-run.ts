// `npm run production:publication-hold-check`   exit 0 ONLY when there is no hold (a held/authorized cutover is never "free" for ordinary publication).
// `npm run production:publication-hold-check -- webhook <dpl_id>`   pins the webhook candidate (authorized hold, this checkout == the authorized accepted-main sha, the deployment is the webhook project's READY production candidate); run after the candidate exists and BEFORE it is promoted.
// `npm run production:publication-hold-authorize -- <target>`   HELD -> PUBLICATION_AUTHORIZED for the accepted-main sha, only after the activation boundary, writes enabled and a CONSISTENT POST_SWITCH bindings reconciliation. Running it again for a NEW accepted-main sha is the forward-fix recovery (old authorization/candidates/evidence are invalidated; the hold stays).
// `npm run production:publication-hold-reauthorize -- <target>`   same sha: invalidates the pinned candidates and post evidence (a failed candidate must be recreated); the hold stays.
// `npm run production:publication-hold-release -- <target>`   clears the hold ONLY after the canonical path finished: post attestation of the pinned main candidate, both formal production deployments == the pinned candidates, and the existing verify-target / verify-group / bindings checks pass.
import {execFile} from 'node:child_process';
import {existsSync,lstatSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {CUTOVER_TARGETS} from './production-cutover-bindings';
import {assertAcceptedMainRelease,assertNoTlsOverrides} from './lib/production-owner-session';
import {authorizeHold,readHold} from './production-publication-hold';
import {countServed,qualifyWorkerTicks,deploymentInfoFromApi,pinWebhookCandidate,releaseAfterAcceptance,REQUIRED_COMPLETED_TICKS,MAIN_PROJECT_ID,type Probe,type ReleaseGate} from './production-publication-release';

const vercelApi=(path:string)=>new Promise<Record<string,unknown>|null>(resolve=>execFile('npx',['vercel','api',path,'--raw'],{maxBuffer:8_000_000},(e,o)=>{if(e)return resolve(null);try{resolve(JSON.parse(String(o)) as Record<string,unknown>);}catch{resolve(null);}}));
async function activated(target:string){
 const {productionPorts}=await import('./production-cutover-run');
 const {readActivationMarker,readFenceState}=await import('./production-cutover');
 const h=await productionPorts().openOwner(target);
 try{
  if(await readActivationMarker(h.pool,target)===null)return false;
  return (await readFenceState(h.pool,target,[])).dbSetting!=='on';
 }finally{await h.close();}
}
async function bindingsOk(target:string,epoch:number){
 const {bindingStatus}=await import('./production-cutover-bindings-check');
 return (await bindingStatus(target,'POST_SWITCH',epoch)).status==='CONSISTENT';
}
/** Read-only provider records (`vercel logs <source> --json`), one deployment and one path, never before `sinceMs`. Unreadable output is an empty list (the caller then fails closed). */
const vercelLogLines=(source:'function-invocations'|'requests'|'runtime',projectId:string,deploymentId:string,path:string,sinceMs:number)=>new Promise<string[]>(resolve=>
 execFile('npx',['vercel','logs',...(source==='runtime'?[]:[source]),'--deployment',deploymentId,'--since',new Date(sinceMs).toISOString(),'--json','--limit','200','-q','requestPath:'+path,'--project',projectId,'--scope','zao-food-map'],{maxBuffer:16_000_000},(e,o)=>resolve(e?[]:String(o).split('\n').filter(Boolean))));
const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const realGate:ReleaseGate={
 acceptedSha:()=>assertAcceptedMainRelease(),
 aliasDeployment:async host=>{const a=await vercelApi(`/v4/aliases/${host}`);return typeof a?.deploymentId==='string'?a.deploymentId:null;},
 deploymentInfo:async id=>{const d=await vercelApi(`/v13/deployments/${id}`);return d===null?null:deploymentInfoFromApi(d);},
 httpProbe:async url=>{
  try{
   const r=await fetch(url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(15000),headers:{accept:'application/json'}});
   let body:unknown=null;try{body=await r.json();}catch{body=null;}
   return {status:r.status,body} as Probe;
  }catch{return null;}
 },
 backupSwitchEvidence:()=>{
  const f=join(process.cwd(),'.local/evidence/production-cutover/backup-switch.json');
  try{if(!existsSync(f)||!lstatSync(f).isFile()||lstatSync(f).size>4096)return null;return JSON.parse(readFileSync(f,'utf8')) as unknown;}catch{return null;}
 },
 workerTicks:async(deploymentId,sinceMs,database)=>{
  // The cron fires every minute on the production deployment. Distinct natural ticks of THIS deployment: the provider's invocation records joined by request id to the runtime log line of the same invocation (database and runtime roles named
  // there); poll (records arrive with a short delay) for up to ~2.5 minutes.
  const until=Date.now()+150_000;let n=0;
  for(;;){
   const inv=await vercelLogLines('function-invocations',MAIN_PROJECT_ID,deploymentId,'/api/internal/worker-tick',sinceMs),logs=await vercelLogLines('runtime',MAIN_PROJECT_ID,deploymentId,'/api/internal/worker-tick',sinceMs);
   n=qualifyWorkerTicks(inv,logs,{deploymentId,sinceMs,database});
   if(n>=REQUIRED_COMPLETED_TICKS||Date.now()>=until)return n;await sleep(15_000);}
 },
 servedBy:async(deploymentId,path,sinceMs)=>{
  const info=await vercelApi(`/v13/deployments/${deploymentId}`);const projectId=typeof info?.projectId==='string'?info.projectId:null;if(projectId===null)return 0;
  const until=Date.now()+60_000;let n=0;
  for(;;){n=countServed(await vercelLogLines('requests',projectId,deploymentId,path,sinceMs),{deploymentId,path,sinceMs});if(n>=1||Date.now()>=until)return n;await sleep(10_000);}
 },
 targetActivated:activated,
 bindingsConsistent:bindingsOk,
 // The REAL result objects of the existing read-only verifiers, judged field by field (an exit code alone proves nothing: verify-target prints FAILED with exit 0).
 verifyTargetResult:async()=>{const {productionPorts,runCommand}=await import('./production-cutover-run');return runCommand('verify-target',productionPorts());},
 verifyGroupResult:async target=>{
  const {productionPorts,PRODUCTION_OWNER}=await import('./production-cutover-run');
  const {verifyProductionGroup}=await import('./production-group-delta');
  const h=await productionPorts().openOwner(target);const c=await h.pool.connect();
  try{return await verifyProductionGroup(c,target,PRODUCTION_OWNER,'TARGET_FULL');}finally{c.release();await h.close();}
 },
};

const [command,target,...rest]=process.argv.slice(2);
try{
 if(command==='check'){
  assertNoTlsOverrides();
  if(target==='webhook'&&rest.length===1){
   const a=await pinWebhookCandidate(realGate,rest[0]!);
   // Non-secret identity evidence bound to this pin: the raw (allowlisted) provider fields, the CLI version in use and the accepted-main sha. Written only after the pin passed.
   const raw=await vercelApi(`/v13/deployments/${rest[0]!}`);const meta=(raw?.meta&&typeof raw.meta==='object'?raw.meta:{}) as Record<string,unknown>;
   const cliVersion=await new Promise<string>(r=>execFile('npx',['vercel','--version'],(e,o)=>r(e?'UNKNOWN':String(o).trim().split('\n').pop()??'UNKNOWN')));
   const f=join(process.cwd(),'.local/evidence/production-cutover/webhook-candidate-identity.json');
   mkdirSync(join(process.cwd(),'.local/evidence/production-cutover'),{recursive:true});
   writeFileSync(f,JSON.stringify({version:'webhook-candidate-identity/1',at:new Date().toISOString(),deploymentId:rest[0],cliVersion,acceptedMainSha:assertAcceptedMainRelease(),gitCommitSha:meta.gitCommitSha??null,releaseShaMeta:meta.releaseSha??null,gitDirtyKeyPresent:Object.prototype.hasOwnProperty.call(meta,'gitDirty'),createdAt:raw?.createdAt??null},null,2)+'\n',{mode:0o600});
   console.log(JSON.stringify({status:'WEBHOOK_CANDIDATE_PINNED',deploymentId:a.candidates?.webhook}));process.exit(0);
  }
  if(target!==undefined)throw new Error('PRODUCTION_PUBLICATION_HOLD_ARGUMENTS_REJECTED');
  const h=readHold();
  console.log(JSON.stringify(h===null?{status:'NO_HOLD'}:{status:h!=='MALFORMED'&&h.state==='PUBLICATION_AUTHORIZED'?'PUBLICATION_AUTHORIZED_CANONICAL_PATH_ONLY':'HELD',target:h==='MALFORMED'?null:h.target,reason:h==='MALFORMED'?'MALFORMED':h.reason}));
  process.exit(h===null?0:1);
 }
 if((command!=='release'&&command!=='authorize'&&command!=='reauthorize')||rest.length||!(CUTOVER_TARGETS as readonly string[]).includes(target??''))throw new Error('PRODUCTION_PUBLICATION_HOLD_ARGUMENTS_REJECTED');
 assertNoTlsOverrides();const sha=assertAcceptedMainRelease();
 if(command==='authorize'||command==='reauthorize'){
  const hold=readHold();
  if(hold===null||hold==='MALFORMED')throw new Error('PRODUCTION_PUBLICATION_HOLD_NOT_PLACED');
  if(!(await activated(target!)))throw new Error('PRODUCTION_PUBLICATION_HOLD_NOT_ACTIVATED');
  if(!(await bindingsOk(target!,Date.parse(hold.placedAt))))throw new Error('PRODUCTION_PUBLICATION_HOLD_BINDINGS_NOT_CONSISTENT');
  const a=authorizeHold(target!,sha,new Date(),undefined,command==='reauthorize');
  console.log(JSON.stringify({status:'PUBLICATION_AUTHORIZED',target:a.target,authorizedSha:a.authorizedSha}));process.exit(0);
 }
 console.log(JSON.stringify({status:(await releaseAfterAcceptance(target!,realGate))?'HOLD_RELEASED':'NO_HOLD'}));
}catch(e){
 const m=String((e as Error)?.message??'');
 console.error(JSON.stringify({status:'STOP',code:/^PRODUCTION_PUBLICATION_[A-Z0-9_]{1,80}$/.test(m)?m:'PRODUCTION_PUBLICATION_HOLD_FAILED'}));process.exit(1);
}
