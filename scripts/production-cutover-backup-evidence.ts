// INDEPENDENT RECOVERY POINT for the cutover window, bound to a REAL operational fact instead of a self-declared record.
//
// What it proves: the scheduled production backup (GitHub Actions workflow production-backup.yml, the pipeline whose earlier output passed the pre-0064 restore drill) had a
// run whose `Run production backup` step SUCCEEDED, started AFTER migration 0064 committed in the source database (so that run's dump contains registry 64), completed within
// the freshness window, and whose OWN log result (object key, ciphertext SHA-256, size, scheduled instant — the producer's `Run production backup` output) is internally consistent: the key is
// derived from the logged scheduled instant (NOT from the run's created_at, which differs by seconds in real runs) with the encrypted-object naming of the backup that passed the restore drill.
// When a reader is available the encrypted object itself is read back from R2 and its SHA-256 compared with the logged one.
// What it does NOT prove: that THIS backup was restored. A restore needs the Owner's age key, which is not requested again; the restore of this pipeline's output is evidenced only by
// the earlier pre-0064 drill (same pipeline, same format). This file says so in `restoreTested:false`.
// It is re-verified ONLINE against GitHub whenever it is used (prewindow-check, preflight): a stored file alone is never trusted. A retained same-cluster source copy never counts here.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {migrationPlan,migrationsDirectory} from '../packages/db/src/index';
import {chmodSync,existsSync,lstatSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {Pool} from 'pg';

export const BACKUP_WORKFLOW='production-backup.yml';
export const BACKUP_STEP='Run production backup';
export const OPERATIONAL_BACKUP_FILE='independent-backup.json';
export const OPERATIONAL_BACKUP_VERSION='production-operational-backup-evidence/1';
export const OPERATIONAL_BACKUP_MAX_AGE_MS=2*60*60*1000;
export const MIGRATION_0064_ID='0064';

/** The producer's own result line (`npm run backup:production` prints it as JSON in the step log). */
/** `sha256` is the PLAINTEXT hash (producer-internal; never comparable with the stored object). `ciphertextSha256` is the hash of the object uploaded to R2; runs from before it was logged have none. */
export type BackupResult={key:string;sha256:string;ciphertextSha256?:string;bytes:number;generatedAt:string};
export type BackupRun={id:number;createdAt:string;headSha:string;event:string;stepConclusion:string|null;stepStartedAt:string|null;stepCompletedAt:string|null;
 /** Job that ran the step and the parsed producer result (null when the log is unavailable or has no valid result line). */
 jobId:number|null;result:BackupResult|null};
export type BackupPort={
 /** Recent runs of the production backup workflow with the conclusion/times of the `Run production backup` step (newest first). READ ONLY. */
 runs():Promise<BackupRun[]>;
 /** Commit time of migration 0064 in the source database (null when the server cannot tell). Default: pg_xact_commit_timestamp of the registry row. */
 migrationCommittedAt?(pool:Pool):Promise<Date|null>;
 /** Reads the encrypted object back from R2 and returns its ciphertext SHA-256 (null when it cannot be read). READ ONLY. */
 objectSha256?(key:string):Promise<string|null>;
};
export type PipelineBinding={objectKey:string;migrations:number;result:string};
export type Verdict={ok:boolean;reasons:string[];evidence?:OperationalBackupEvidence};
export type OperationalBackupEvidence={version:typeof OPERATIONAL_BACKUP_VERSION;kind:'OPERATIONAL_BACKUP_RUN';registry:64;recordedAt:string;runId:number;jobId:number;headSha:string;createdAt:string;
 stepStartedAt:string;stepCompletedAt:string;scheduledAt:string;objectKey:string;ciphertextSha256:string;bytes:number;objectReadback:boolean;migrationCommittedAt:string;pipelineBoundTo:string;restoreTested:false;restoreEvidence:'PRE_0064_DRILL_SAME_PIPELINE'};

const KEY=/^hourly\/\d{4}\/\d{2}\/\d{2}\/\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.dump\.age$/;
/** The object key the producer derives from the scheduled instant (`objectKey()` in production-backup.ts): millisecond ISO timestamp, `:` and `.` replaced by `-`. Strict input: a fixed-width UTC ISO string. */
export function objectKeyForScheduledAt(scheduledAt:string):string|null{
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(scheduledAt)||!Number.isFinite(Date.parse(scheduledAt))||new Date(scheduledAt).toISOString()!==scheduledAt)return null;
 const [y,m,d]=scheduledAt.slice(0,10).split('-');
 const key=`hourly/${y}/${m}/${d}/${scheduledAt.replace(/[:.]/g,'-')}.dump.age`;
 return KEY.test(key)?key:null;
}

/** The earlier restore drill PASS that shares the pipeline: fixed shape, its object key must have the same naming. */
export function readPipelineBinding(root:string):PipelineBinding|null{
 const p=join(root,'.local/evidence/production-backup/restore-pass-pre-0064.json');
 try{
  if(!existsSync(p)||!lstatSync(p).isFile()||lstatSync(p).size>8192)return null;
  const r=JSON.parse(readFileSync(p,'utf8')) as {result?:unknown;objectKey?:unknown;migrations?:unknown};
  if(r.result!=='PASS'||typeof r.objectKey!=='string'||!KEY.test(r.objectKey)||typeof r.migrations!=='number')return null;
  return{objectKey:r.objectKey,migrations:r.migrations,result:r.result};
 }catch{return null;}
}

/** Commit time of migration 0064. A real commit timestamp always wins. The provider-recorded bound is used ONLY when the canonical row exists exactly once with the canonical checksum
 * AND the server states that it keeps no commit timestamps (track_commit_timestamp=off, the Neon configuration). A missing row, a wrong checksum, a server that does keep timestamps
 * yet returns none, or any connection/permission/query error is `null` (the backup evidence then refuses): a fixed instant never turns a failure into a pass. */
export async function defaultMigrationCommittedAt(pool:Pool):Promise<Date|null>{
 try{
  // pg_xact_commit_timestamp() RAISES an error while track_commit_timestamp is off, so the setting and the row are read first and the function is only called when tracking is on.
  const r=await pool.query("SELECT checksum,current_setting('track_commit_timestamp') AS tracking FROM foundation_migrations WHERE id=$1",[MIGRATION_0064_ID]);
  if(r.rows.length!==1)return null;
  const row=r.rows[0] as {checksum?:unknown;tracking?:unknown};
  if(row.checksum!==await canonical0064Checksum())return null;
  if(row.tracking==='on'){
   const t=(await pool.query('SELECT pg_xact_commit_timestamp(xmin) AS t FROM foundation_migrations WHERE id=$1',[MIGRATION_0064_ID])).rows[0]?.t as unknown;
   return t instanceof Date&&Number.isFinite(t.getTime())?t:null;
  }
  if(row.tracking!=='off')return null;
  return PROVIDER_BOUND_0064;
 }catch{return null;}
}
async function canonical0064Checksum(){
 const file=migrationPlan.find(m=>m.id===MIGRATION_0064_ID)?.file;if(!file)throw new Error('CUTOVER_BACKUP_EVIDENCE_0064_UNKNOWN');
 return createHash('sha256').update(await readFile(migrationsDirectory+'/'+file,'utf8')).digest('hex');
}
/** Fallback when the server keeps no commit timestamps (Neon: track_commit_timestamp=off). Upper bound of the 0064 commit taken from the PROVIDER's own record:
 * 0064 was applied before the group-connection release (verify-group PASS is a precondition of that release), and Vercel recorded that production deployment
 * (dpl_8ZmA5B872dm7KYQsgRBDsknfp9xT) aliased at 2026-11-27T08:19:21.658Z. A backup whose step started after this instant therefore contains 0064. Conservative: it can only
 * make a qualifying backup newer, never older. */
export const PROVIDER_BOUND_0064=new Date('2026-11-27T08:19:21.658Z');

/** Reasons a single run cannot serve as the recovery point (empty = it can). Uses only facts of THIS run. */
export function runReasons(run:BackupRun,now:Date,committedAt:Date|null):string[]{
 const reasons:string[]=[];
 if(committedAt===null)reasons.push('MIGRATION_COMMIT_TIME_UNAVAILABLE');
 if(run.stepConclusion!=='success'||!run.stepStartedAt||!run.stepCompletedAt)return[...reasons,'NO_SUCCESSFUL_BACKUP_RUN'];
 const done=Date.parse(run.stepCompletedAt),started=Date.parse(run.stepStartedAt),age=now.getTime()-done;
 if(!Number.isFinite(done)||!Number.isFinite(started)||age<0||age>OPERATIONAL_BACKUP_MAX_AGE_MS)reasons.push('BACKUP_RUN_NOT_FRESH');
 if(committedAt&&started<=committedAt.getTime())reasons.push('BACKUP_PREDATES_MIGRATION_0064');
 if(!/^[0-9a-f]{40}$/.test(run.headSha))reasons.push('RUN_SHA_INVALID');
 const r=run.result;
 if(!r||run.jobId===null)reasons.push('BACKUP_RESULT_MISSING');
 else{
  const key=objectKeyForScheduledAt(r.generatedAt);
  if(key===null||r.key!==key||!KEY.test(r.key))reasons.push('OBJECT_KEY_MISMATCH');
  if(!/^[0-9a-f]{64}$/.test(r.sha256)||!Number.isSafeInteger(r.bytes)||r.bytes<=0)reasons.push('BACKUP_RESULT_INVALID');
  if(typeof r.ciphertextSha256!=='string'||!/^[0-9a-f]{64}$/.test(r.ciphertextSha256))reasons.push('BACKUP_CIPHERTEXT_HASH_NOT_LOGGED');
  // The scheduled instant is the slot the dump belongs to: not after the step ended and not older than the freshness window before it started.
  const g=Date.parse(r.generatedAt);
  if(Number.isFinite(g)&&Number.isFinite(done)&&Number.isFinite(started)&&(g>done||started-g>OPERATIONAL_BACKUP_MAX_AGE_MS))reasons.push('SCHEDULED_INSTANT_INCONSISTENT');
 }
 return[...new Set(reasons)];
}
function evidenceOf(run:BackupRun,now:Date,committedAt:Date,binding:PipelineBinding,objectReadback:boolean):OperationalBackupEvidence{
 const r=run.result!;
 return{version:OPERATIONAL_BACKUP_VERSION,kind:'OPERATIONAL_BACKUP_RUN',registry:64,recordedAt:now.toISOString(),runId:run.id,jobId:run.jobId!,headSha:run.headSha,createdAt:run.createdAt,
  stepStartedAt:run.stepStartedAt!,stepCompletedAt:run.stepCompletedAt!,scheduledAt:r.generatedAt,objectKey:r.key,ciphertextSha256:r.ciphertextSha256!,bytes:r.bytes,objectReadback,
  migrationCommittedAt:committedAt.toISOString(),pipelineBoundTo:binding.objectKey,restoreTested:false,restoreEvidence:'PRE_0064_DRILL_SAME_PIPELINE'};
}

/** Pure decision: newest eligible run, or the reasons nothing qualifies. `objectReadback` states that the object's SHA-256 was read from R2 and equals the logged one. */
export function selectBackupRun(runs:BackupRun[],now:Date,committedAt:Date|null,binding:PipelineBinding|null,objectReadback=false):Verdict{
 const reasons:string[]=[];
 if(binding===null)reasons.push('PIPELINE_BINDING_MISSING');
 const eligible=runs.filter(r=>r.stepConclusion==='success'&&r.stepStartedAt&&r.stepCompletedAt)
  .sort((a,b)=>Date.parse(b.stepCompletedAt!)-Date.parse(a.stepCompletedAt!));
 if(eligible.length===0)reasons.push('NO_SUCCESSFUL_BACKUP_RUN');
 const newest=eligible[0];
 if(newest)reasons.push(...runReasons(newest,now,committedAt));
 else if(committedAt===null)reasons.push('MIGRATION_COMMIT_TIME_UNAVAILABLE');
 if(reasons.length||!newest||!committedAt||!binding)return{ok:false,reasons:[...new Set(reasons)]};
 return{ok:true,reasons:[],evidence:evidenceOf(newest,now,committedAt,binding,objectReadback)};
}

/** Reads the object back (when a reader exists) and compares with the logged ciphertext hash. `true` = verified, `false` = no reader, string = failure reason. */
async function readbackReason(port:BackupPort,run:BackupRun):Promise<true|false|string>{
 if(!port.objectSha256)return false;
 let sha:string|null;try{sha=await port.objectSha256(run.result!.key);}catch{return 'OBJECT_READBACK_UNAVAILABLE';}
 if(sha===null)return 'OBJECT_READBACK_UNAVAILABLE';
 return sha===run.result!.ciphertextSha256?true:'OBJECT_HASH_MISMATCH';
}
export async function collectBackupEvidence(port:BackupPort,source:Pool,root:string,now:Date):Promise<Verdict>{
 const committedAt=await (port.migrationCommittedAt??defaultMigrationCommittedAt)(source);
 const runs=await port.runs(),binding=readPipelineBinding(root);
 const first=selectBackupRun(runs,now,committedAt,binding);
 if(!first.ok||!first.evidence)return first;
 const run=runs.find(r=>r.id===first.evidence!.runId)!;
 const rb=await readbackReason(port,run);
 if(typeof rb==='string')return{ok:false,reasons:[rb]};
 return selectBackupRun(runs,now,committedAt,binding,rb);
}

const SHAPE='bytes,ciphertextSha256,createdAt,headSha,jobId,kind,migrationCommittedAt,objectKey,objectReadback,pipelineBoundTo,recordedAt,registry,restoreEvidence,restoreTested,runId,scheduledAt,stepCompletedAt,stepStartedAt,version';
export function writeBackupEvidence(root:string,e:OperationalBackupEvidence):string{
 const dir=join(root,'.local/evidence/production-cutover');mkdirSync(dir,{recursive:true,mode:0o700});
 const file=join(dir,OPERATIONAL_BACKUP_FILE);writeFileSync(file,JSON.stringify(e),{mode:0o600});chmodSync(file,0o600);return file;
}
function readStored(root:string):OperationalBackupEvidence|null{
 const p=join(root,'.local/evidence/production-cutover',OPERATIONAL_BACKUP_FILE);
 try{
  if(!existsSync(p)||!lstatSync(p).isFile()||lstatSync(p).size>8192)return null;
  const r=JSON.parse(readFileSync(p,'utf8')) as Record<string,unknown>;
  if(Object.keys(r).sort().join()!==SHAPE||r.version!==OPERATIONAL_BACKUP_VERSION||r.kind!=='OPERATIONAL_BACKUP_RUN'||r.registry!==64||r.restoreTested!==false)return null;
  if(typeof r.runId!=='number'||typeof r.headSha!=='string'||typeof r.objectKey!=='string'||typeof r.createdAt!=='string')return null;
  return r as unknown as OperationalBackupEvidence;
 }catch{return null;}
}

/** PRESENT only when a stored record exists AND the SAME run (by id) is, online and now, a run that qualifies on its own facts (success, fresh, after 0064, internally consistent result) AND every stored
 *  field equals the evidence rebuilt from that live run (a hand-edited key/hash/time is refused) AND, when a reader exists, the R2 object still has the logged ciphertext hash.
 *  A newer unrelated run never vouches for an old stored one. Never throws. */
export async function independentBackupOnline(port:BackupPort|undefined,source:Pool,root:string,now:Date):Promise<{state:'PRESENT'|'ABSENT';reasons:string[];runId?:number}>{
 const absent=(...reasons:string[])=>({state:'ABSENT' as const,reasons});
 if(!port)return absent('BACKUP_PORT_MISSING');
 const stored=readStored(root);if(!stored)return absent('EVIDENCE_FILE_MISSING_OR_MALFORMED');
 let committedAt:Date|null,runs:BackupRun[];
 try{committedAt=await (port.migrationCommittedAt??defaultMigrationCommittedAt)(source);runs=await port.runs();}catch{return absent('BACKUP_VERIFICATION_FAILED');}
 const live=runs.find(r=>r.id===stored.runId);
 if(!live)return absent('STORED_RUN_NOT_CONFIRMED_ONLINE');
 const binding=readPipelineBinding(root);
 const reasons=[...runReasons(live,now,committedAt),...(binding===null?['PIPELINE_BINDING_MISSING']:[])];
 if(reasons.length||!committedAt||!binding)return absent(...new Set(reasons));
 const rb=await readbackReason(port,live);
 if(typeof rb==='string')return absent(rb);
 const rebuilt=evidenceOf(live,new Date(stored.recordedAt),committedAt,binding,rb);
 const differs=Object.keys(rebuilt).filter(k=>k!=='recordedAt'&&k!=='objectReadback'&&JSON.stringify((rebuilt as Record<string,unknown>)[k])!==JSON.stringify((stored as unknown as Record<string,unknown>)[k]));
 if(differs.length)return absent('STORED_EVIDENCE_MISMATCH');
 return{state:'PRESENT',reasons:[],runId:stored.runId};
}

// ---------------------------------------------------------------- GitHub (read only, through the gh CLI the Owner is already logged in with)
const gh=(args:string[])=>new Promise<string>((resolve,reject)=>execFile('gh',args,{maxBuffer:16*1024*1024},(e,o)=>e?reject(new Error('CUTOVER_BACKUP_GITHUB_FAILED')):resolve(String(o))));
/** The last producer result line in a step log (`{"key":…,"sha256":…,"bytes":…,"generatedAt":…,"secretsExposed":false}`). Anything else is null. */
export function parseBackupResult(log:string):BackupResult|null{
 for(const line of log.split(/\r?\n/).reverse()){
  const i=line.indexOf('{"key":');if(i<0)continue;
  try{
   const j=JSON.parse(line.slice(i)) as Record<string,unknown>;
   if(typeof j.key==='string'&&typeof j.sha256==='string'&&typeof j.bytes==='number'&&typeof j.generatedAt==='string'&&j.secretsExposed===false)return{key:j.key,sha256:j.sha256,...(typeof j.ciphertextSha256==='string'?{ciphertextSha256:j.ciphertextSha256}:{}),bytes:j.bytes,generatedAt:j.generatedAt};
  }catch{/* not the result line */}
 }
 return null;
}
export function githubBackupPort(repo:string='ginisato-hash/zao-rental',exec:(args:string[])=>Promise<string>=gh,objectSha256?:(key:string)=>Promise<string|null>):BackupPort{
 return{...(objectSha256?{objectSha256}:{}),async runs(){
  const list=JSON.parse(await exec(['api',`repos/${repo}/actions/workflows/${BACKUP_WORKFLOW}/runs?per_page=10&status=completed`])) as {workflow_runs?:Array<{id:number;created_at:string;head_sha:string;event:string;conclusion:string|null}>};
  const out:BackupRun[]=[];
  for(const r of (list.workflow_runs??[]).filter(x=>x.conclusion==='success').slice(0,6)){
   const jobs=JSON.parse(await exec(['api',`repos/${repo}/actions/runs/${r.id}/jobs`])) as {jobs?:Array<{id:number;steps?:Array<{name:string;conclusion:string|null;started_at?:string|null;completed_at?:string|null}>}>};
   const job=(jobs.jobs??[]).find(j=>(j.steps??[]).some(s=>s.name===BACKUP_STEP));
   const step=job?.steps?.find(s=>s.name===BACKUP_STEP);
   let result:BackupResult|null=null;
   if(job&&step?.conclusion==='success'){try{result=parseBackupResult(await exec(['api',`repos/${repo}/actions/jobs/${job.id}/logs`]));}catch{result=null;}}
   out.push({id:r.id,createdAt:r.created_at,headSha:r.head_sha,event:r.event,stepConclusion:step?.conclusion??null,stepStartedAt:step?.started_at??null,stepCompletedAt:step?.completed_at??null,jobId:job?.id??null,result});
  }
  return out;
 }};
}
