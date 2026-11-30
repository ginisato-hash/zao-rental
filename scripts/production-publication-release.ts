// Release of the cutover publication hold (Issue #47 / TD #7254702454). The hold is cleared ONLY when the canonical path really finished for ONE accepted-main sha and the two pinned
// candidates, and the existing acceptance checks pass against the same state: this module only COMBINES existing checks through injectable ports (the real ports spawn the existing
// verify commands and read provider metadata); it introduces no new verification mechanism.
import {migrationPlan} from '../packages/db/src/index';
import {holdDirectory,pinCandidate,readHold,releaseHold} from './production-publication-hold';
import {PRODUCTION_INGRESS_CLASSIFICATION} from '../apps/webhook-ingress/src/config';
import {productionPaymentRoleNames} from './production-payment-roles';

/** `releaseSha` is the accepted-main commit the CLI recorded for the deployment (`gitCommitSha`, consistent with any other SHA field; see `candidateIdentity`); `dirty` is true when the creating checkout was not clean. */
export type DeploymentInfo={projectId:string|null;target:string|null;readyState:string|null;createdAt:number|null;releaseSha?:string|null;/** true = created from a dirty checkout; false = EXPLICITLY clean (git metadata `gitDirty:"0"`); null = unknown (refused). */dirty?:boolean|null};
const SHA40=/^[0-9a-f]{40}$/;
/** Candidate identity from the deployment record's `meta` EXACTLY as the provider returns it for a deployment created by the Vercel CLI (measured with CLI 68.0.0 on 2026-11-30):
 *  - the CLI always records the commit it read from the checkout as `gitCommitSha` (40 hex);
 *  - it records `gitDirty:"1"` ONLY when the working tree was dirty and writes NO `gitDirty` key at all for a clean tree (a dirty-tree deployment carried `gitDirty:"1"`; clean ones, including the current
 *    formal deployments, carry none; the CLI never writes "0").
 *  So: clean = a valid CLI `gitCommitSha` AND the `gitDirty` key entirely absent (own property). Any other value (`"1"`, `"0"`, null, empty, wrong type) is refused (dirty:true or unknown:null), a missing or malformed
 *  `gitCommitSha` is refused, and every other SHA field present (`releaseSha`, `githubCommitSha`) must equal it (a contradiction is refused; an operator-supplied value alone never stands in for the CLI's own). */
export function candidateIdentity(meta:unknown):{releaseSha:string|null;dirty:boolean|null}{
 const m=(meta&&typeof meta==='object'?meta:{}) as Record<string,unknown>;
 const own=(k:string)=>Object.prototype.hasOwnProperty.call(m,k);
 const cli=m.gitCommitSha;
 if(typeof cli!=='string'||!SHA40.test(cli))return {releaseSha:null,dirty:null};
 for(const k of ['releaseSha','githubCommitSha'])if(own(k)&&m[k]!==cli)return {releaseSha:null,dirty:null};
 return {releaseSha:cli,dirty:own('gitDirty')?(m.gitDirty==='1'?true:null):false};
}
/** The deployment fields the release gate judges, from the provider's raw deployment record. */
export function deploymentInfoFromApi(d:Record<string,unknown>):DeploymentInfo{
 const id=candidateIdentity(d.meta);
 return {projectId:typeof d.projectId==='string'?d.projectId:null,target:typeof d.target==='string'?d.target:null,readyState:typeof d.readyState==='string'?d.readyState:null,createdAt:typeof d.createdAt==='number'?d.createdAt:null,releaseSha:id.releaseSha,dirty:id.dirty};
}
/** A non-destructive HTTP GET of a formal production host (status + parsed JSON body), or null when unreachable. */
export type Probe={status:number;body:unknown}|null;
export type ReleaseGate={
 /** Exact accepted-main sha of this clean checkout (throws if not accepted main). */
 acceptedSha():string;
 /** The deployment a FORMAL production alias host points at (read back from the alias itself), or null. */
 aliasDeployment(host:string):Promise<string|null>;
 deploymentInfo(deploymentId:string):Promise<DeploymentInfo|null>;
 /** Activation marker present and writes enabled on the target. */
 targetActivated(target:string):Promise<boolean>;
 /** POST_SWITCH bindings reconciliation is CONSISTENT (epoch = the hold's placement time). */
 bindingsConsistent(target:string,epochMs:number):Promise<boolean>;
 /** The REAL result objects of the existing read-only verifiers (judged below, never an exit code). */
 verifyTargetResult():Promise<unknown>;
 verifyGroupResult(target:string):Promise<unknown>;
 /** Read-only GET against a formal production host (runtime and receiver acceptance). */
 httpProbe(url:string):Promise<Probe>;
 /** The record `production:cutover-backup-switch` writes only after a REAL run against the target stored an object whose ciphertext hash matched the R2 readback; null when absent. */
 backupSwitchEvidence():unknown;
 /** Number of DISTINCT natural worker ticks that deployment `deploymentId` completed at or after `sinceMs` against database `database` with its exact runtime roles: the provider's invocation record (scheduler call, HTTP 200)
  *  joined by request id to the log line of that same invocation (see `qualifyWorkerTicks`). */
 workerTicks(deploymentId:string,sinceMs:number,database:string):Promise<number>;
 /** Number of 200 responses deployment `deploymentId` served for `path` at or after `sinceMs`, read from the provider's request records (proves a probe was answered by exactly that deployment). */
 servedBy(deploymentId:string,path:string,sinceMs:number):Promise<number>;
};
export const MAIN_PROJECT_ID='prj_ehUMOzM77em9DVnHJBJffncD5hg7',WEBHOOK_PROJECT_ID='prj_lQD8NCfFfxbgBLBbwtAgFIQV49ka';
/** The two FORMAL production aliases. */
export const MAIN_HOST='salomon-rental.yuge-zao.com',WEBHOOK_HOST='zao-rental-webhook-production.vercel.app';
/** Registry length the adopted target must have (the full canonical plan). */
const fail=(c:string)=>new Error('PRODUCTION_PUBLICATION_'+c);

/** Judges the REAL `verify-target` result: exact status (never an exit code), this accepted-main sha, the full registry, service connections explicitly NOT proven (acceptance of those is separate). */
export function judgeVerifyTarget(r:unknown,authorizedSha:string,registryLength:number):boolean{
 const x=r as {status?:unknown;sourceSha?:unknown;registry?:unknown;schemaUnchanged?:unknown;serviceConnections?:unknown}|null;
 return x!==null&&typeof x==='object'&&(x.status==='CUTOVER_TARGET_FULLY_VERIFIED'||x.status==='CUTOVER_TARGET_STRUCTURE_ONLY_PASS')&&x.sourceSha===authorizedSha&&x.registry===registryLength&&x.schemaUnchanged===true&&x.serviceConnections==='NOT_PROVEN_BY_THIS_COMMAND';
}
/** Judges the REAL group verification of the ADOPTED TARGET at the full plan, AFTER the switch: status, registry length, custody link applied and the group role LOGIN-enabled. The canonical LOGIN set
 *  (bindings `loginAfterSwitch`, POST_SWITCH) includes the group role, so a NOLOGIN group role here is an unfinished switch. The pre-switch NOLOGIN expectation belongs to the prewindow checks, never to the release.
 *  An old-DB 64/65 result never matches. */
export function judgeVerifyGroup(r:unknown,registryLength:number):boolean{
 const x=r as {status?:unknown;registry?:unknown;custodyLink?:unknown;groupRoleLogin?:unknown}|null;
 return x!==null&&typeof x==='object'&&x.status==='PRODUCTION_GROUP_VERIFIED'&&x.registry===registryLength&&x.custodyLink==='APPLIED'&&x.groupRoleLogin===true;
}
const HEX64=/^[0-9a-f]{64}$/;
/** Runtime acceptance, part 1: the formal main host serves exactly the authorized accepted-main build (`/api/release`). */
export function judgeRuntimeRelease(p:Probe,authorizedSha:string):boolean{
 const b=p?.body as {releaseSha?:unknown;buildDigest?:unknown}|null|undefined;
 return p!==null&&p.status===200&&typeof b==='object'&&b!==null&&b.releaseSha===authorizedSha&&typeof b.buildDigest==='string'&&HEX64.test(b.buildDigest);
}
/** Runtime acceptance, part 2: the main runtime's own startup state (config + identity on the NEW database's names) is READY (`/api/readiness`, which reveals nothing else). */
export const judgeRuntimeReady=(p:Probe)=>p!==null&&p.status===200&&(p.body as {status?:unknown}|null)?.status==='READY';
/** Receiver acceptance, part 1: the formal webhook host answers with the PRODUCTION ingress classification. The route answers 200 even when the ingress is not configured (it then reports the non-production class),
 *  so a bare 200 proves nothing: the production class means the receiver parsed its production binding (identity of the receiver database URL included). */
export const judgeReceiverLive=(p:Probe)=>p!==null&&p.status===200&&(p.body as {classification?:unknown}|null)?.classification===PRODUCTION_INGRESS_CLASSIFICATION;
/** A pure reader of the provider's JSON-lines (`vercel logs ... --json`): counts the DISTINCT records (by the provider's request id: a record repeated at a page boundary or by a re-query is counted once) of ONE deployment,
 *  ONE path, answered 200, not before `sinceMs`. A record without a request id is never counted. */
export function countServed(lines:string[],o:{deploymentId:string;path:string;sinceMs:number}):number{
 const seen=new Set<string>();
 for(const line of lines){
  let j:{type?:unknown;data?:Record<string,unknown>};try{j=JSON.parse(line);}catch{continue;}
  const d=j.data;if(!d||(j.type!=='invocation'&&j.type!=='request'))continue;
  if(d.deploymentId===o.deploymentId&&d.requestPath===o.path&&d.httpStatus===200&&typeof d.timestamp==='string'&&Date.parse(d.timestamp)>=o.sinceMs&&typeof d.requestId==='string'&&d.requestId)seen.add(d.requestId);
 }
 return seen.size;
}
/** Minimum spacing of two ticks that count as two (the scheduler fires once a minute; two records of one run, or a hand-made burst, are one). */
export const WORKER_TICK_MIN_SPACING_MS=30_000;
const WORKER_TICK_PATH='/api/internal/worker-tick';
/** Natural worker ticks, bound to the database and roles. A tick qualifies only when BOTH provider records agree: (1) the function-invocation record of ONE request id: this deployment, the tick path, HTTP 200, a scheduler
 *  caller (`vercel-cron`), not before `sinceMs`; and (2) the runtime log line of that SAME request id: a `normal_worker_tick` with state COMPLETED that names exactly this database and the exact three runtime roles it connected with.
 *  The qualifying ticks are then counted by time: each must be at least WORKER_TICK_MIN_SPACING_MS after the previous counted one. Malformed or foreign lines are ignored; a repeated request id is one tick. */
export function qualifyWorkerTicks(invocationLines:string[],logLines:string[],o:{deploymentId:string;sinceMs:number;database:string}):number{
 const roles=productionPaymentRoleNames(o.database);const expected=[roles.dispatcher,roles.worker,roles.projector].sort().join(',');
 const invocations=new Map<string,number>();
 for(const line of invocationLines){
  let j:{type?:unknown;data?:Record<string,unknown>};try{j=JSON.parse(line);}catch{continue;}
  const d=j.data;if(!d||j.type!=='invocation')continue;
  if(d.deploymentId!==o.deploymentId||d.requestPath!==WORKER_TICK_PATH||d.httpStatus!==200||typeof d.requestId!=='string'||!d.requestId||typeof d.timestamp!=='string'||typeof d.clientUserAgent!=='string'||!d.clientUserAgent.startsWith('vercel-cron'))continue;
  const at=Date.parse(d.timestamp);if(!Number.isFinite(at)||at<o.sinceMs||invocations.has(d.requestId))continue;
  invocations.set(d.requestId,at);
 }
 const times:number[]=[];const logged=new Set<string>();
 for(const line of logLines){
  let j:{type?:unknown;data?:Record<string,unknown>};try{j=JSON.parse(line);}catch{continue;}
  const d=j.data;if(!d||j.type!=='log'||d.source!=='function'||d.deploymentId!==o.deploymentId||d.requestPath!==WORKER_TICK_PATH||typeof d.requestId!=='string'||typeof d.message!=='string')continue;
  const at=invocations.get(d.requestId);if(at===undefined||logged.has(d.requestId))continue;
  let m:{event?:unknown;state?:unknown;database?:unknown;roles?:unknown};try{m=JSON.parse(d.message);}catch{continue;}
  if(m.event!=='normal_worker_tick'||m.state!=='COMPLETED'||m.database!==o.database||!Array.isArray(m.roles)||m.roles.some(r=>typeof r!=='string')||[...m.roles as string[]].sort().join(',')!==expected)continue;
  logged.add(d.requestId);times.push(at);
 }
 times.sort((a,b)=>a-b);
 let n=0,last=-Infinity;for(const t of times)if(t-last>=WORKER_TICK_MIN_SPACING_MS){n++;last=t;}
 return n;
}
/** Receiver acceptance, part 2: a REAL connection made by the pinned webhook candidate itself (`/health?db=1`): the Production class, answered by exactly that deployment (platform-injected id), over a TLS socket the client verified,
 *  as the receiver role of the target database, and checked after the authorization and a moment ago (never an old cached answer). No event is sent and no table is touched by the probe. */
export function judgeReceiverDatabase(p:Probe,o:{deploymentId:string;database:string;sinceMs:number;nowMs:number}):boolean{
 const b=p?.body as {classification?:unknown;deploymentId?:unknown;db?:{user?:unknown;database?:unknown;tls?:unknown;authorized?:unknown;checkedAt?:unknown}}|null|undefined;
 if(p===null||p.status!==200||typeof b!=='object'||b===null||b.classification!==PRODUCTION_INGRESS_CLASSIFICATION||b.deploymentId!==o.deploymentId)return false;
 const d=b.db;if(typeof d!=='object'||d===null||d.tls!==true||d.authorized!==true||d.database!==o.database||d.user!==productionPaymentRoleNames(o.database).receiver||typeof d.checkedAt!=='string')return false;
 const at=Date.parse(d.checkedAt);return Number.isFinite(at)&&at>=o.sinceMs&&at>=o.nowMs-120_000&&at<=o.nowMs+60_000;
}
/** Completed ticks the pinned main deployment must have served after the authorization (the cron fires every minute; a single run could be a lucky start). */
export const REQUIRED_COMPLETED_TICKS=2;
/** Backup acceptance: a switch record for THIS target, written after the hold was placed, with a real ciphertext hash and the slot-derived object key of the run it proved. */
export function judgeBackupSwitch(e:unknown,target:string,sinceMs:number):boolean{
 const x=e as {version?:unknown;state?:unknown;target?:unknown;objectKey?:unknown;ciphertextSha256?:unknown;at?:unknown;runId?:unknown}|null;
 return x!==null&&typeof x==='object'&&x.version==='production-cutover-backup-switch/1'&&x.state==='SWITCHED'&&x.target===target&&typeof x.objectKey==='string'&&/^hourly\/\d{4}\/\d{2}\/\d{2}\/[0-9T-]+Z\.dump\.age$/.test(x.objectKey)&&typeof x.ciphertextSha256==='string'&&HEX64.test(x.ciphertextSha256)&&typeof x.at==='string'&&Date.parse(x.at)>=sinceMs&&typeof x.runId==='number';
}
/** The adopted target of this cutover is fixed: `verify-target` runs against it only, so another database's result can never stand in. */
export const RELEASE_TARGET='neondb_v65';

/** Pins the webhook candidate: authorized hold + this checkout == the authorized sha + the deployment is the webhook project's own READY production candidate CREATED AFTER the authorization
 *  (an older READY production deployment can never be pinned) and not yet serving the formal alias. */
export async function pinWebhookCandidate(gate:ReleaseGate,deploymentId:string,dir:string=holdDirectory()){
 const h=readHold(dir);
 if(h===null||h==='MALFORMED'||h.state!=='PUBLICATION_AUTHORIZED')throw fail('HELD');
 if(gate.acceptedSha()!==h.authorizedSha)throw fail('AUTHORIZATION_MISMATCH');
 const d=await gate.deploymentInfo(deploymentId);
 if(!d||d.projectId!==WEBHOOK_PROJECT_ID||d.target!=='production'||d.readyState!=='READY'||d.createdAt===null||d.createdAt<Date.parse(h.authorizedAt!))throw fail('CANDIDATE_REFUSED');
 // Identity of the candidate itself: it must have been created for exactly the authorized accepted-main sha, from a clean checkout. A deployment that carries no such record is not attributable.
 if(d.releaseSha!==h.authorizedSha||d.dirty!==false)throw fail('CANDIDATE_IDENTITY_REFUSED');
 // The alias must be READABLE: an unreadable alias cannot show that this is not already the live one.
 const serving=await gate.aliasDeployment(WEBHOOK_HOST);
 if(serving===null||serving===deploymentId)throw fail('CANDIDATE_REFUSED');
 return pinCandidate('webhook',deploymentId,dir);
}

export async function releaseAfterAcceptance(target:string,gate:ReleaseGate,dir:string=holdDirectory()){
 const h=readHold(dir);
 if(h===null)return false;
 if(h==='MALFORMED'||h.target!==target||h.state!=='PUBLICATION_AUTHORIZED'||target!==RELEASE_TARGET)throw fail('HOLD_RELEASE_REFUSED');
 if(gate.acceptedSha()!==h.authorizedSha)throw fail('AUTHORIZATION_MISMATCH');
 const main=h.candidates?.main,hook=h.candidates?.webhook;
 if(!h.postAttested||!main||!hook||h.postAttested.deploymentId!==main)throw fail('RELEASE_EVIDENCE_MISSING');
 if((await gate.aliasDeployment(MAIN_HOST))!==main)throw fail('RELEASE_MAIN_ALIAS_NOT_CANDIDATE');
 if((await gate.aliasDeployment(WEBHOOK_HOST))!==hook)throw fail('RELEASE_WEBHOOK_ALIAS_NOT_CANDIDATE');
 if(!(await gate.targetActivated(target)))throw fail('HOLD_NOT_ACTIVATED');
 if(!(await gate.bindingsConsistent(target,Date.parse(h.placedAt))))throw fail('HOLD_BINDINGS_NOT_CONSISTENT');
 if(!judgeVerifyTarget(await gate.verifyTargetResult(),h.authorizedSha!,migrationPlan.length))throw fail('RELEASE_VERIFY_TARGET_FAILED');
 if(!judgeVerifyGroup(await gate.verifyGroupResult(target),migrationPlan.length))throw fail('RELEASE_VERIFY_GROUP_FAILED');
 // Non-destructive acceptance of the service connections that verify-target explicitly does NOT prove, bound to this target, this accepted-main sha and the pinned candidates.
 if(!judgeRuntimeRelease(await gate.httpProbe('https://'+MAIN_HOST+'/api/release'),h.authorizedSha!))throw fail('RELEASE_RUNTIME_NOT_ACCEPTED');
 if(!judgeRuntimeReady(await gate.httpProbe('https://'+MAIN_HOST+'/api/readiness')))throw fail('RELEASE_RUNTIME_NOT_READY');
 // The receiver: production class AND the answer was served by exactly the pinned webhook candidate (a probe of the formal alias is matched with that deployment's own request records).
 const probeAt=Date.now()-1000;
 if(!judgeReceiverLive(await gate.httpProbe('https://'+WEBHOOK_HOST+'/health')))throw fail('RELEASE_RECEIVER_NOT_ACCEPTED');
 if((await gate.servedBy(hook,'/health',probeAt))<1)throw fail('RELEASE_RECEIVER_NOT_ACCEPTED');
 // The receiver's REAL role/database/TLS connection, made by that same candidate (a health answer alone does not touch the database).
 if(!judgeReceiverDatabase(await gate.httpProbe('https://'+WEBHOOK_HOST+'/health?db=1'),{deploymentId:hook,database:target,sinceMs:Date.parse(h.authorizedAt!),nowMs:Date.now()}))throw fail('RELEASE_RECEIVER_DB_NOT_PROVEN');
 if(!judgeBackupSwitch(gate.backupSwitchEvidence(),target,Date.parse(h.placedAt)))throw fail('RELEASE_BACKUP_NOT_ACCEPTED');
 // The worker: distinct natural completed ticks of the pinned MAIN candidate after the authorization, each bound to the target database and its exact runtime roles by the provider's own records of that invocation.
 if((await gate.workerTicks(main,Date.parse(h.authorizedAt!),target))<REQUIRED_COMPLETED_TICKS)throw fail('RELEASE_WORKER_NOT_OBSERVED');
 return releaseHold(target,dir);
}
