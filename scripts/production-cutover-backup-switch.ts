// In-window switch of the scheduled GitHub backup from the source database to the cutover target (Issue #47 / TD #7231931611 §4 "backup切替").
// This is NOT the first-time provisioning lifecycle (production-backup-credential.ts, pinned): that one refuses a present password sink and a present activation variable, which is exactly
// the state of the running hourly backup. This command keeps the old pipeline intact until the new one has proven itself:
//  1. preconditions (read-only): the three sinks, the R2 owner secrets and the activation variable are present; NO backup run is queued or in progress (a run reads the sinks while it runs);
//  2. the target's backup role is pristine (NOLOGIN, reviewed posture) and receives a fresh password through the target's manager (same path as the runtime credentials);
//  3. a bounded LOGIN lease from the database clock, then a direct login with the real client path and the read-only probes (identity, read-all-data only, write denied);
//  4. only the three sinks that change (database, user, password) are rewritten, password last, and read back by metadata. Host, port, schedule, R2 and the age recipient are untouched;
//  5. one workflow_dispatch run must conclude `success` against the target; only then is the target role finalized (VALID UNTIL infinity) and the OLD backup role contained;
//  6. any failure after the sinks were rewritten restores the source: a new password for the OLD role, the three sinks back, the target role contained. Nothing deletes the shared
//     secrets or the activation variable; a failed restore is reported as ROLLBACK_FAILED and never retried silently.
// The secret lives in memory only; output is fixed codes.
import {randomBytes} from 'node:crypto';
import {objectKeyForScheduledAt,parseBackupResult,type BackupResult} from './production-cutover-backup-evidence';
import {BACKUP_ACTIVATION_VALUE,BACKUP_CREDENTIAL_TARGET as T,BACKUP_OWNER_SECRETS,BACKUP_SINKS,PRODUCTION_CREDENTIAL_DATABASES,
 backupContainSql,backupFinalizeSql,backupLeaseDeadline,backupLoginSql,backupPostureDrift,backupTemporaryPasswordSql,readRoleState,selectProductionCredentialDatabase,
 type ConnectionConfig,type GitHubPort,type SqlSession} from './production-backup-credential';

/** The target role's LOGIN lease must outlive the longest wait for a run against it (80 minutes for the next scheduled run) plus a margin; the finalize step then lifts it to `infinity`. */
export const TARGET_LEASE_MINUTES=130;
export const BACKUP_SWITCH_VERSION='production-cutover-backup-switch/1';
const fail=(code:string)=>new Error(code);
const SAFE=/^PRODUCTION_CUTOVER_BACKUP_SWITCH_[A-Z0-9_]{1,80}$/;
export const safeSwitchCode=(e:unknown)=>{const m=String((e as Error)?.message??'');return SAFE.test(m)?m:'PRODUCTION_CUTOVER_BACKUP_SWITCH_FAILED';};

export interface RunsPort{
 /** True when any run of the backup workflow is queued or in progress. */
 active():Promise<boolean>;
 /** Starts one workflow_dispatch run and waits for its conclusion (`success` or anything else). */
 dispatchAndWait():Promise<{conclusion:string;runId?:number;dumpStep?:string|null;
  /** The producer's own result line of THE run this call started/awaited (slot, object key, ciphertext hash). */result?:BackupResult|null;event?:string}>;
}
export interface BackupSwitchPorts{
 openOwner(database:string):Promise<SqlSession>;
 /** READ-ONLY readback of the object a run stored in R2: its CIPHERTEXT SHA-256 (the existing pinned wrapper), or null when unreadable. Required: the old backup is retired only after THIS run's object matches. */
 objectSha256(key:string):Promise<string|null>;
 connectBackup(c:ConnectionConfig):Promise<SqlSession&{transportVerified?():boolean}>;
 github:GitHubPort;runs:RunsPort;
 host:string;/** Test seam only (isolated PostgreSQL); production uses the pinned port. */ port?:number;expectTls:boolean;now():Date;
}
export type BackupSwitchEvidence=Readonly<{version:typeof BACKUP_SWITCH_VERSION;state:'SWITCHED';source:string;target:string;probes:string[];sinksRewritten:3;
 workflowConclusion:'success';runId:number|null;scheduledAt:string;objectKey:string;ciphertextSha256:string;targetFinalized:true;oldRoleContained:true;sharedSecretsDeleted:0;steps:string[]}>;

const SQL_FAILED=()=>fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_SQL_FAILED');
async function tx(s:SqlSession,sql:string[]){
 await s.query('BEGIN READ WRITE');
 try{for(const q of sql)await s.query(q);await s.query('COMMIT');}
 catch{try{await s.query('ROLLBACK');}catch{/* connection gone */}throw SQL_FAILED();}
}
const password=()=>randomBytes(32).toString('base64url');
async function withDatabase<R>(database:string,fn:()=>Promise<R>):Promise<R>{
 const previous=selectProductionCredentialDatabase(database);
 try{return await fn();}finally{selectProductionCredentialDatabase(previous);}
}
/** Gives `database`'s backup role a fresh password and a bounded lease, logs in with it and runs the read-only probes. Returns the password (caller keeps it in memory only). */
async function arm(p:BackupSwitchPorts,database:string,owner:SqlSession,leaseMinutes:number){
 return withDatabase(database,async()=>{
  const pw=password();
  await tx(owner,backupTemporaryPasswordSql(pw));
  const clock=await owner.query<{now:string}>('SELECT clock_timestamp()::text AS now');
  await tx(owner,backupLoginSql(backupLeaseDeadline(String(clock.rows[0]?.now),leaseMinutes)));
  const probes=await probe(p,database,pw);
  return {pw,probes};
 });
}
async function probe(p:BackupSwitchPorts,database:string,pw:string){
 const c=await p.connectBackup({host:p.host,port:p.port??Number(T.port),database,user:database+'_backup',password:pw});
 try{
  const who=await c.query<{current_user:string;session_user:string}>('SELECT current_user,session_user');
  if(who.rows[0]?.current_user!==database+'_backup'||who.rows[0].session_user!==database+'_backup')throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_PROBE_IDENTITY');
  if(p.expectTls&&c.transportVerified?.()!==true)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_PROBE_TLS');
  const f=await c.query<{read_all:boolean;write_all:boolean;flags:boolean}>(`SELECT pg_has_role(current_user,'pg_read_all_data','USAGE') AS read_all,pg_has_role(current_user,'pg_write_all_data','USAGE') AS write_all,
   (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls) AS flags FROM pg_roles r WHERE r.rolname=current_user`);
  if(f.rows[0]?.read_all!==true||f.rows[0].write_all!==false||f.rows[0].flags!==false)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_PROBE_ROLE_FLAGS');
  const t=await c.query<{relname:string}>(`SELECT c.relname FROM pg_class c WHERE c.relkind='r' AND c.relnamespace='public'::regnamespace ORDER BY c.relname LIMIT 1`);
  const name=t.rows[0]?.relname;if(typeof name!=='string'||!/^[a-z_][a-z0-9_]*$/.test(name))throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_PROBE_TABLE');
  await c.query(`SELECT 1 FROM public."${name}" LIMIT 0`);
  let denied:string|undefined;await c.query('BEGIN READ WRITE');
  try{await c.query(`DELETE FROM public."${name}" WHERE false`);}catch(e){denied=(e as {code?:string})?.code;}
  try{await c.query('ROLLBACK');}catch{/* aborted */}
  if(denied!=='42501')throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_PROBE_WRITE_NOT_DENIED');
  return ['IDENTITY',...(p.expectTls?['TLS_VERIFY_FULL_CHANNEL_BINDING']:[]),'PG_READ_ALL_DATA_ONLY','READ_PRIVILEGE_NO_ROWS','WRITE_DENIED_42501'];
 }finally{await c.end().catch(()=>undefined);}
}
const PAUSED_VALUE='CUTOVER_PAUSED';
/** While the three sinks are rewritten, a scheduled run must not read a half-changed triple. The activation gate of the workflow skips the dump (exit 0) for any value other than
 * R4_APPROVED, so the variable is set to a pause value (never deleted) and no run may be active after that. The pause is held from BEFORE the first sink change until the triple is
 * known to be consistent again (all target values written, or all source values restored): a partial update or a failed restore never re-enables the backup on a mixed triple. */
async function pauseActivation(p:BackupSwitchPorts){
 await p.github.setVariable('PRODUCTION_BACKUP_ACTIVATION',PAUSED_VALUE);
 try{
  if((await p.github.variables()).PRODUCTION_BACKUP_ACTIVATION!==PAUSED_VALUE)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_PAUSE_READBACK_FAILED');
  if(await p.runs.active())throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_RUN_ACTIVE');
 }catch(e){
  // Nothing has been changed yet, so the triple is still consistent: resuming is safe; a failed resume stays paused and is reported.
  await resumeActivation(p);throw e;
 }
}
async function resumeActivation(p:BackupSwitchPorts){
 await p.github.setVariable('PRODUCTION_BACKUP_ACTIVATION',BACKUP_ACTIVATION_VALUE);
 if((await p.github.variables()).PRODUCTION_BACKUP_ACTIVATION!==BACKUP_ACTIVATION_VALUE)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_ACTIVATION_RESTORE_FAILED');
}
async function writeSinks(p:BackupSwitchPorts,database:string,pw:string){
 await p.github.setSecret(BACKUP_SINKS.database,database);
 await p.github.setSecret(BACKUP_SINKS.user,database+'_backup');
 await p.github.setSecret(BACKUP_SINKS.password,pw);
 const present=await p.github.secretNames();
 for(const need of [BACKUP_SINKS.database,BACKUP_SINKS.user,BACKUP_SINKS.password])if(!present.includes(need))throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_SINK_READBACK_FAILED');
}
async function contain(database:string,owner:SqlSession){
 await withDatabase(database,async()=>{
  await tx(owner,backupContainSql());
  const s=await readRoleState(owner);
  if(s.rolcanlogin||s.passwordIsNull===false)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_CONTAIN_INCOMPLETE');
 });
}

export async function switchBackup(p:BackupSwitchPorts,source:string,target:string):Promise<BackupSwitchEvidence>{
 const allowed=PRODUCTION_CREDENTIAL_DATABASES as readonly string[];
 if(source===target||!allowed.includes(source)||!allowed.includes(target)||target==='neondb')throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_TARGET_REFUSED');
 const steps:string[]=[];
 // 1. preconditions, read-only.
 const names=await p.github.secretNames(),vars=await p.github.variables();
 for(const need of [...BACKUP_OWNER_SECRETS,BACKUP_SINKS.database,BACKUP_SINKS.user,BACKUP_SINKS.password])if(!names.includes(need))throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_PRECONDITION_SINK_MISSING');
 if(vars.PRODUCTION_BACKUP_ACTIVATION!==BACKUP_ACTIVATION_VALUE)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_PRECONDITION_ACTIVATION');
 if(await p.runs.active())throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_RUN_ACTIVE');
 steps.push('PRECONDITIONS_NO_ACTIVE_RUN');
 const targetOwner=await p.openOwner(target),sourceOwner=await p.openOwner(source);
 let rewritten=false,armedTarget=false;
 // Restores the OLD pipeline while the activation pause is held: fresh password for the old role, the three sinks back to it, old role finalized, target role contained.
 const restoreSourceHeld=async()=>{
  const back=await arm(p,source,sourceOwner,90);
  await writeSinks(p,source,back.pw);
  await withDatabase(source,async()=>{await tx(sourceOwner,backupFinalizeSql());});
  await contain(target,targetOwner);
 };
 try{
  // 2. the target role is pristine and well-formed.
  await withDatabase(target,async()=>{
   const s=await readRoleState(targetOwner);
   if(s.rolcanlogin||s.passwordIsNull===false)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_TARGET_ROLE_NOT_PRISTINE');
   if(backupPostureDrift(s).length)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_TARGET_ROLE_DRIFT');
  });
  steps.push('TARGET_ROLE_PRISTINE');
  // 3. fresh password, lease, direct login and probes.
  armedTarget=true;
  const armed=await arm(p,target,targetOwner,TARGET_LEASE_MINUTES);
  steps.push('TARGET_LOGIN_LEASE_AND_PROBES');
  // 4. the three sinks, password last, under ONE pause held until the triple is consistent again.
  await pauseActivation(p);
  rewritten=true;
  try{await writeSinks(p,target,armed.pw);}
  catch(e){
   // A partial update leaves a mixed triple: restore the source triple INSIDE the same pause; only a verified restore resumes the backup.
   try{await restoreSourceHeld();}catch{throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_ROLLBACK_FAILED');}
   await resumeActivation(p);rewritten=false;
   throw Object.assign(fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_ROLLED_BACK'),{cause:safeSwitchCode(e)});
  }
  await resumeActivation(p);
  steps.push('SINKS_REWRITTEN_3');
  // 5. one real run against the target, then finalize and retire the old role.
  const run=await p.runs.dispatchAndWait();
  if(run.conclusion!=='success')throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_RUN_NOT_SUCCESS');
  // A green workflow can skip the dump (activation gate, exit 0): only a run whose `Run production backup` step itself succeeded proves a backup of the target.
  if(run.dumpStep!=='success')throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_DUMP_NOT_PROVEN');
  // The run must be the one this switch started/awaited, with the producer's own result: slot, object key derived from that slot, ciphertext hash.
  const res=run.result;
  if(!res||objectKeyForScheduledAt(res.generatedAt)!==res.key||!/^[0-9a-f]{64}$/.test(res.sha256)||!(res.bytes>0))throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_RUN_RESULT_UNBOUND');
  // `sha256`/`bytes` of the producer are PLAINTEXT facts. What can be compared with the stored object is the logged `ciphertextSha256`; a run without it (or with a malformed one) proves nothing about the object.
  const cipher=res.ciphertextSha256;
  if(typeof cipher!=='string'||!/^[0-9a-f]{64}$/.test(cipher))throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_CIPHERTEXT_HASH_NOT_LOGGED');
  let stored:string|null=null;try{stored=await p.objectSha256(res.key);}catch{stored=null;}
  if(stored===null)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_OBJECT_READBACK_UNAVAILABLE');
  if(stored!==cipher)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_OBJECT_HASH_MISMATCH');
  steps.push('WORKFLOW_RUN_SUCCESS_AGAINST_TARGET');
  await withDatabase(target,async()=>{
   await tx(targetOwner,backupFinalizeSql());
   // Read back the steady state: LOGIN stays on, the password never expires (VALID UNTIL is the password expiry, separate from LOGIN) and the reviewed posture is intact.
   const s=await readRoleState(targetOwner);
   if(!s.rolcanlogin||s.rolvaliduntil===null||s.rolvaliduntil!=='infinity'||backupPostureDrift(s).length)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_FINAL_STATE_UNVERIFIED');
  });
  steps.push('TARGET_ROLE_FINALIZED');
  await contain(source,sourceOwner);
  steps.push('OLD_ROLE_CONTAINED');
  return Object.freeze({version:BACKUP_SWITCH_VERSION,state:'SWITCHED' as const,source,target,probes:armed.probes,sinksRewritten:3 as const,workflowConclusion:'success' as const,runId:run.runId??null,scheduledAt:res.generatedAt,objectKey:res.key,ciphertextSha256:cipher,
   targetFinalized:true as const,oldRoleContained:true as const,sharedSecretsDeleted:0 as const,steps});
 }catch(e){
  const code=safeSwitchCode(e);
  if(code==='PRODUCTION_CUTOVER_BACKUP_SWITCH_ACTIVATION_RESTORE_FAILED'||code==='PRODUCTION_CUTOVER_BACKUP_SWITCH_ROLLBACK_FAILED'||code==='PRODUCTION_CUTOVER_BACKUP_SWITCH_ROLLED_BACK')throw e;
  if(rewritten){
   // The triple is consistent (target) but the new pipeline failed afterwards: restore the source triple under a fresh pause.
   try{await pauseActivation(p);await restoreSourceHeld();}catch{throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_ROLLBACK_FAILED');}
   await resumeActivation(p);
   throw Object.assign(fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_ROLLED_BACK'),{cause:code});
  }
  if(armedTarget)await contain(target,targetOwner).catch(()=>undefined);
  throw e;
 }finally{await targetOwner.end().catch(()=>undefined);await sourceOwner.end().catch(()=>undefined);}
}

// ---------------------------------------------------------------- production adapters (gh CLI; child output is parsed, never forwarded)
import {execFile} from 'node:child_process';
const WORKFLOW='production-backup.yml',REPO='ginisato-hash/zao-rental';
export type GhExec=(args:string[])=>Promise<string>;
const ghExec:GhExec=args=>new Promise((resolve,reject)=>execFile('gh',args,{maxBuffer:4<<20,timeout:60_000,encoding:'utf8',windowsHide:true},(e,out)=>e?reject(fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_GH_FAILED')):resolve(String(out))));
export type RunRow={databaseId:number;status:string;conclusion:string|null;createdAt:string;event:string};
export function parseRuns(text:string):RunRow[]{
 let v:unknown;try{v=JSON.parse(text);}catch{throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_GH_FAILED');}
 if(!Array.isArray(v))throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_GH_FAILED');
 return v.map(r=>{const o=r as Record<string,unknown>;
  if(typeof o.databaseId!=='number'||typeof o.status!=='string'||typeof o.createdAt!=='string'||typeof o.event!=='string')throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_GH_FAILED');
  return {databaseId:o.databaseId,status:o.status,conclusion:typeof o.conclusion==='string'&&o.conclusion?o.conclusion:null,createdAt:o.createdAt,event:o.event};});
}
export function dumpStepJob(text:string):{conclusion:string|null;jobId:number|null}{
 let v:unknown;try{v=JSON.parse(text);}catch{throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_GH_FAILED');}
 const jobs=(v as {jobs?:unknown})?.jobs;if(!Array.isArray(jobs))throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_GH_FAILED');
 const found:Array<{c:string;id:number|null}>=[];
 for(const j of jobs){const id=typeof (j as {databaseId?:unknown}).databaseId==='number'?(j as {databaseId:number}).databaseId:typeof (j as {id?:unknown}).id==='number'?(j as {id:number}).id:null;
  for(const st of ((j as {steps?:unknown[]}).steps??[]) as Array<{name?:unknown;conclusion?:unknown}>)if(st.name==='Run production backup')found.push({c:typeof st.conclusion==='string'?st.conclusion:'',id});}
 return found.length===1&&found[0]!.c?{conclusion:found[0]!.c,jobId:found[0]!.id}:{conclusion:null,jobId:null};
}
export function dumpStepConclusion(text:string):string|null{return dumpStepJob(text).conclusion;}
/** `active()` = any run still queued/in progress. `dispatchAndWait()` = the first run created AFTER this call whose conclusion is final: a dispatch when the Cloudflare scheduler source is selected
 * (scheduled_at = now), otherwise the next scheduled run (it starts at :17 and reads the freshly written sinks). Bounded wait; a timeout is not a success. */
export function ghRunsPort(opts:{exec?:GhExec;now?:()=>Date;sleep?:(ms:number)=>Promise<void>;timeoutMs?:number;pollMs?:number}={}):RunsPort{
 const exec=opts.exec??ghExec,now=opts.now??(()=>new Date()),sleep=opts.sleep??(ms=>new Promise(r=>setTimeout(r,ms)));
 const timeout=opts.timeoutMs??80*60_000,poll=opts.pollMs??30_000;
 const list=async()=>parseRuns(await exec(['run','list','--repo',REPO,'--workflow',WORKFLOW,'--limit','30','--json','databaseId,status,conclusion,createdAt,event']));
 return {
  active:async()=>(await list()).some(r=>r.status!=='completed'),
  dispatchAndWait:async()=>{
   const startedAt=now().getTime();
   const source=(await exec(['variable','get','PRODUCTION_BACKUP_SCHEDULER_SOURCE','--repo',REPO])).trim();
   // The run this call waits for is bound to the request: a dispatch carries our own scheduled_at and its log must report that exact slot; a scheduled run must be of event `schedule`.
   let slot:string|null=null,event:'workflow_dispatch'|'schedule';
   if(source==='CLOUDFLARE_DISPATCH'){slot=now().toISOString();event='workflow_dispatch';await exec(['workflow','run',WORKFLOW,'--repo',REPO,'-f',`scheduled_at=${slot}`]);}
   else if(source==='GITHUB_SCHEDULE')event='schedule';
   else throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_SCHEDULER_SOURCE_UNSET');
   const seen=new Set<number>();
   for(;;){
    const fresh=(await list()).filter(r=>Date.parse(r.createdAt)>=startedAt-2000&&r.event===event).sort((a,b)=>a.databaseId-b.databaseId);
    for(const done of fresh.filter(r=>r.status==='completed'&&!seen.has(r.databaseId))){
     const job=dumpStepJob(await exec(['run','view',String(done.databaseId),'--repo',REPO,'--json','jobs']));
     let result:BackupResult|null=null;
     if(job.conclusion==='success'&&job.jobId!==null){try{result=parseBackupResult(await exec(['api',`repos/${REPO}/actions/jobs/${job.jobId}/logs`]));}catch{result=null;}}
     // Not ours: another dispatch slot (or no result to read for a success). A scheduled run is ours when its slot is not older than this request.
     if(slot!==null&&result&&result.generatedAt!==slot){seen.add(done.databaseId);continue;}
     if(slot===null&&result&&Date.parse(result.generatedAt)<startedAt-2000){seen.add(done.databaseId);continue;}
     return {conclusion:done.conclusion??'unknown',runId:done.databaseId,dumpStep:job.conclusion,result,event};
    }
    if(now().getTime()-startedAt>timeout)throw fail('PRODUCTION_CUTOVER_BACKUP_SWITCH_RUN_TIMEOUT');
    await sleep(poll);
   }
  },
 };
}
