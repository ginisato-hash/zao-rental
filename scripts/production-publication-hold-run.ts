// `npm run production:publication-hold-check`   exit 0 ONLY when there is no hold (a held/authorized cutover is never "free" for ordinary publication).
// `npm run production:publication-hold-check -- webhook <dpl_id>`   pins the webhook candidate (authorized hold, this checkout == the authorized accepted-main sha, the deployment is the webhook project's READY production candidate); run after the candidate exists and BEFORE it is promoted.
// `npm run production:publication-hold-authorize -- <target>`   HELD -> PUBLICATION_AUTHORIZED for the accepted-main sha, only after the activation boundary, writes enabled and a CONSISTENT POST_SWITCH bindings reconciliation. Running it again for a NEW accepted-main sha is the forward-fix recovery (old authorization/candidates/evidence are invalidated; the hold stays).
// `npm run production:publication-hold-reauthorize -- <target>`   same sha: invalidates the pinned candidates and post evidence (a failed candidate must be recreated); the hold stays.
// `npm run production:publication-hold-release -- <target>`   clears the hold ONLY after the canonical path finished: post attestation of the pinned main candidate, both formal production deployments == the pinned candidates, and the existing verify-target / verify-group / bindings checks pass.
import {execFile} from 'node:child_process';
import {CUTOVER_TARGETS} from './production-cutover-bindings';
import {assertAcceptedMainRelease,assertNoTlsOverrides} from './lib/production-owner-session';
import {authorizeHold,readHold} from './production-publication-hold';
import {pinWebhookCandidate,releaseAfterAcceptance,type ReleaseGate} from './production-publication-release';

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
const realGate:ReleaseGate={
 acceptedSha:()=>assertAcceptedMainRelease(),
 aliasDeployment:async host=>{const a=await vercelApi(`/v4/aliases/${host}`);return typeof a?.deploymentId==='string'?a.deploymentId:null;},
 deploymentInfo:async id=>{const d=await vercelApi(`/v13/deployments/${id}`);return d===null?null:{projectId:typeof d.projectId==='string'?d.projectId:null,target:typeof d.target==='string'?d.target:null,readyState:typeof d.readyState==='string'?d.readyState:null,createdAt:typeof d.createdAt==='number'?d.createdAt:null};},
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
