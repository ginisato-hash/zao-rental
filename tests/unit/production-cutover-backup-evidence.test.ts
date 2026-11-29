import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Pool} from 'pg';
import {objectKeyForScheduledAt,parseBackupResult,runReasons,selectBackupRun,collectBackupEvidence,writeBackupEvidence,independentBackupOnline,githubBackupPort,readPipelineBinding,OPERATIONAL_BACKUP_FILE,type BackupRun,type BackupPort} from '../../scripts/production-cutover-backup-evidence';

const NOW=new Date('2026-11-27T17:00:00.000Z');
const COMMITTED=new Date('2026-11-27T10:00:00.000Z');
const BINDING={objectKey:'hourly/2026/11/27/2026-11-27T05-17-11-000Z.dump.age',migrations:63,result:'PASS'};
const SCHEDULED='2026-11-27T16:17:09.000Z'; // real runs: the slot instant differs from the run's created_at by seconds (TD #7248999783)
const SHA='1'.repeat(64); // the producer's PLAINTEXT hash
const CSHA='c'.repeat(64); // the CIPHERTEXT hash of the uploaded object (what an R2 readback can be compared with)
const run=(over:Partial<BackupRun>={}):BackupRun=>({id:1001,createdAt:'2026-11-27T16:17:11Z',headSha:'a'.repeat(40),event:'schedule',stepConclusion:'success',stepStartedAt:'2026-11-27T16:18:11Z',stepCompletedAt:'2026-11-27T16:19:35Z',
 jobId:5001,result:{key:objectKeyForScheduledAt(SCHEDULED)!,sha256:SHA,ciphertextSha256:CSHA,bytes:1234,generatedAt:SCHEDULED},...over});
const pool={} as Pool;
const root=()=>{const r=mkdtempSync(join(tmpdir(),'zao-be-'));mkdirSync(join(r,'.local/evidence/production-backup'),{recursive:true});
 writeFileSync(join(r,'.local/evidence/production-backup/restore-pass-pre-0064.json'),JSON.stringify({result:'PASS',objectKey:BINDING.objectKey,migrations:63}));return r;};
const port=(runs:BackupRun[],committed:Date|null=COMMITTED):BackupPort=>({runs:async()=>runs,migrationCommittedAt:async()=>committed});

test('the object key derives from the producer scheduled instant (not created_at) with the naming of the backup that passed the restore drill',()=>{
 assert.equal(objectKeyForScheduledAt('2026-11-27T05:17:11.000Z'),BINDING.objectKey);
 assert.equal(objectKeyForScheduledAt('2026-11-29T01:17:11.000Z'),'hourly/2026/11/29/2026-11-29T01-17-11-000Z.dump.age','the real run of 2026-11-29: slot :11 while created_at was :13');
 for(const bad of ['garbage','2026-11-29T01:17:13Z','2026-11-29T01:17:11.0Z','2026-13-29T01:17:11.000Z'])assert.equal(objectKeyForScheduledAt(bad),null);
});
test('a successful run after 0064 inside the window qualifies and is honest about restore',()=>{
 const v=selectBackupRun([run()],NOW,COMMITTED,BINDING);
 assert.equal(v.ok,true);assert.equal(v.evidence!.restoreTested,false);assert.equal(v.evidence!.restoreEvidence,'PRE_0064_DRILL_SAME_PIPELINE');
 assert.equal(v.evidence!.objectKey,'hourly/2026/11/27/2026-11-27T16-17-09-000Z.dump.age','key from the logged scheduled instant, not created_at');assert.equal(v.evidence!.ciphertextSha256,CSHA);assert.equal(v.evidence!.scheduledAt,SCHEDULED);
});
test('every missing condition is its own reason',()=>{
 const r=(runs:BackupRun[],c:Date|null=COMMITTED,b=BINDING as typeof BINDING|null)=>selectBackupRun(runs,NOW,c,b).reasons;
 assert.deepEqual(r([]),['NO_SUCCESSFUL_BACKUP_RUN']);
 assert.deepEqual(r([run({stepConclusion:'skipped'})]),['NO_SUCCESSFUL_BACKUP_RUN']);
 assert.deepEqual(r([run({stepConclusion:null,stepStartedAt:null,stepCompletedAt:null})]),['NO_SUCCESSFUL_BACKUP_RUN']);
 assert.deepEqual(r([run({stepCompletedAt:'2026-11-27T14:00:00Z'})]),['BACKUP_RUN_NOT_FRESH','SCHEDULED_INSTANT_INCONSISTENT']);
 assert.deepEqual(r([run({stepStartedAt:'2026-11-27T09:59:59Z'})]),['BACKUP_PREDATES_MIGRATION_0064']);
 assert.deepEqual(r([run()],null),['MIGRATION_COMMIT_TIME_UNAVAILABLE']);
 assert.deepEqual(r([run()],COMMITTED,null),['PIPELINE_BINDING_MISSING']);
 assert.deepEqual(r([run({headSha:'xyz'})]),['RUN_SHA_INVALID']);
});
test('pipeline binding reads only a PASS restore record with the same key naming',()=>{
 const r=root();assert.equal(readPipelineBinding(r)!.objectKey,BINDING.objectKey);
 writeFileSync(join(r,'.local/evidence/production-backup/restore-pass-pre-0064.json'),JSON.stringify({result:'FAIL',objectKey:BINDING.objectKey,migrations:63}));
 assert.equal(readPipelineBinding(r),null);rmSync(r,{recursive:true});
});
test('stored evidence is re-verified ONLINE: a file alone, a hand-written record or another run is ABSENT',async()=>{
 const r=root();const p=port([run()]);
 assert.equal((await independentBackupOnline(p,pool,r,NOW)).state,'ABSENT','no file');
 const v=await collectBackupEvidence(p,pool,r,NOW);assert.equal(v.ok,true);
 writeBackupEvidence(r,v.evidence!);
 assert.deepEqual(await independentBackupOnline(p,pool,r,NOW),{state:'PRESENT',reasons:[],runId:1001});
 assert.equal((await independentBackupOnline(undefined,pool,r,NOW)).state,'ABSENT','no GitHub port');
 // the run disappears / fails online -> the stored file no longer counts
 assert.equal((await independentBackupOnline(port([]),pool,r,NOW)).state,'ABSENT');
 assert.equal((await independentBackupOnline(port([run({stepConclusion:'failure'})]),pool,r,NOW)).state,'ABSENT');
 // a different run id online (stored one unknown to GitHub) -> ABSENT
 assert.deepEqual((await independentBackupOnline(port([run({id:2002})]),pool,r,NOW)).reasons,['STORED_RUN_NOT_CONFIRMED_ONLINE']);
 // sha edited by hand
 const file=join(r,'.local/evidence/production-cutover',OPERATIONAL_BACKUP_FILE);const doc=JSON.parse(readFileSync(file,'utf8'));
 writeFileSync(file,JSON.stringify({...doc,headSha:'b'.repeat(40)}));assert.equal((await independentBackupOnline(p,pool,r,NOW)).state,'ABSENT');
 // extra field / restoreTested:true claim -> rejected shape
 writeFileSync(file,JSON.stringify({...doc,restoreTested:true}));assert.equal((await independentBackupOnline(p,pool,r,NOW)).state,'ABSENT');
 writeFileSync(file,JSON.stringify({...doc,extra:1}));assert.equal((await independentBackupOnline(p,pool,r,NOW)).state,'ABSENT');
 // the 0064 commit time cannot be read -> ABSENT even with a valid file
 writeFileSync(file,JSON.stringify(doc));assert.equal((await independentBackupOnline(port([run()],null),pool,r,NOW)).state,'ABSENT');
 // a retained-source-copy record is never an independent backup
 rmSync(file);writeFileSync(join(r,'.local/evidence/production-cutover/retained-source-copy.json'),JSON.stringify({kind:'RETAINED_SOURCE_COPY'}));
 assert.equal((await independentBackupOnline(p,pool,r,NOW)).state,'ABSENT');
 rmSync(r,{recursive:true});
});
test('GitHub port keeps only completed successful runs and reads the backup step times (read-only API calls)',async()=>{
 const calls:string[][]=[];
 const exec=async(args:string[])=>{calls.push(args);
  if(args[1]!.includes('/workflows/'))return JSON.stringify({workflow_runs:[{id:7,created_at:'2026-11-27T16:17:11Z',head_sha:'c'.repeat(40),event:'schedule',conclusion:'success'},{id:8,created_at:'2026-11-27T15:17:11Z',head_sha:'c'.repeat(40),event:'schedule',conclusion:'failure'}]});
  return JSON.stringify({jobs:[{steps:[{name:'Activation gate',conclusion:'success'},{name:'Run production backup',conclusion:'success',started_at:'2026-11-27T16:18:11Z',completed_at:'2026-11-27T16:19:35Z'}]}]});};
 const runs=await githubBackupPort('o/r',exec).runs();
 assert.deepEqual(runs.map(x=>[x.id,x.stepConclusion,x.stepCompletedAt]),[[7,'success','2026-11-27T16:19:35Z']]);
 assert.ok(calls.every(c=>c[0]==='api'&&!c.includes('-X')&&!c.includes('--method')),'GET only');
});

test('0064 commit time: a real timestamp wins when tracking is on; the provider bound applies only to the canonical row with tracking off; everything else fails closed',async()=>{
 const {defaultMigrationCommittedAt,PROVIDER_BOUND_0064}=await import('../../scripts/production-cutover-backup-evidence');
 const {readFile}=await import('node:fs/promises');const {createHash}=await import('node:crypto');const {migrationPlan,migrationsDirectory}=await import('../../packages/db/src/index');
 const file=migrationPlan.find(m=>m.id==='0064')!.file;
 const good=createHash('sha256').update(await readFile(migrationsDirectory+'/'+file,'utf8')).digest('hex');
 const real=new Date('2026-11-27T06:00:00.000Z');
 // The fake mirrors PostgreSQL: pg_xact_commit_timestamp raises while tracking is off, so the first query must not call it.
 const pool=(rows:unknown[],ts:unknown=real)=>({query:async(sql:string)=>{if(/pg_xact_commit_timestamp/.test(sql)&&rows.some(r=>(r as {tracking?:string}).tracking!=='on'))throw new Error('could not get commit timestamp data');
  return /pg_xact_commit_timestamp/.test(sql)?{rows:[{t:ts}]}:{rows};}}) as unknown as Pool;
 assert.equal((await defaultMigrationCommittedAt(pool([{checksum:good,tracking:'on'}])))?.toISOString(),real.toISOString());
 assert.equal(await defaultMigrationCommittedAt(pool([{checksum:'x',tracking:'on'}])),null,'tracking on: the canonical checksum is required too');
 assert.equal(await defaultMigrationCommittedAt(pool([{checksum:good,tracking:'on'}],null)),null,'tracking on but no timestamp');
 assert.equal((await defaultMigrationCommittedAt(pool([{checksum:good,tracking:'off'}])))?.toISOString(),PROVIDER_BOUND_0064.toISOString());
 assert.equal(await defaultMigrationCommittedAt(pool([])),null,'row absent');
 assert.equal(await defaultMigrationCommittedAt(pool([{checksum:good,tracking:'off'},{checksum:good,tracking:'off'}])),null,'row ambiguous');
 assert.equal(await defaultMigrationCommittedAt(pool([{checksum:'deadbeef',tracking:'off'}])),null,'wrong checksum');
 assert.equal(await defaultMigrationCommittedAt({query:async()=>{throw new Error('permission denied');}} as unknown as Pool),null,'query error');
});

test('result binding: a key derived from created_at, a missing/invalid result and an inconsistent slot are each refused (TD #7248999783 §1)',()=>{
 const reasons=(r:BackupRun)=>runReasons(r,NOW,COMMITTED);
 assert.deepEqual(reasons(run()),[]);
 // the previous implementation's key (from created_at, seconds :11 vs slot :09) names a different object
 assert.deepEqual(reasons(run({result:{key:'hourly/2026/11/27/2026-11-27T16-17-11-000Z.dump.age',sha256:SHA,ciphertextSha256:CSHA,bytes:1,generatedAt:SCHEDULED}})),['OBJECT_KEY_MISMATCH']);
 assert.deepEqual(reasons(run({result:null})),['BACKUP_RESULT_MISSING']);
 assert.deepEqual(reasons(run({jobId:null})),['BACKUP_RESULT_MISSING']);
 assert.deepEqual(reasons(run({result:{key:objectKeyForScheduledAt(SCHEDULED)!,sha256:'zz',ciphertextSha256:CSHA,bytes:1,generatedAt:SCHEDULED}})),['BACKUP_RESULT_INVALID']);
 assert.deepEqual(reasons(run({result:{key:objectKeyForScheduledAt(SCHEDULED)!,sha256:SHA,ciphertextSha256:CSHA,bytes:0,generatedAt:SCHEDULED}})),['BACKUP_RESULT_INVALID']);
 // a run from before the ciphertext hash was logged cannot be read back: refused as such, never as a (false) hash mismatch
 assert.deepEqual(reasons(run({result:{key:objectKeyForScheduledAt(SCHEDULED)!,sha256:SHA,bytes:1,generatedAt:SCHEDULED}})),['BACKUP_CIPHERTEXT_HASH_NOT_LOGGED']);
 assert.deepEqual(reasons(run({result:{key:objectKeyForScheduledAt(SCHEDULED)!,sha256:SHA,ciphertextSha256:'zz',bytes:1,generatedAt:SCHEDULED}})),['BACKUP_CIPHERTEXT_HASH_NOT_LOGGED']);
 const later='2026-11-27T16:30:00.000Z';
 assert.deepEqual(reasons(run({result:{key:objectKeyForScheduledAt(later)!,sha256:SHA,ciphertextSha256:CSHA,bytes:1,generatedAt:later}})),['SCHEDULED_INSTANT_INCONSISTENT']);
});
test('the producer result line is parsed from the step log and nothing else',()=>{
 const line=JSON.stringify({key:objectKeyForScheduledAt(SCHEDULED),sha256:SHA,ciphertextSha256:CSHA,bytes:9,generatedAt:SCHEDULED,backupClass:'hourly',secretsExposed:false});
 assert.deepEqual(parseBackupResult('noise\n'+'2026-11-27T16:19:35.1Z '+line+'\ntail'),{key:objectKeyForScheduledAt(SCHEDULED)!,sha256:SHA,ciphertextSha256:CSHA,bytes:9,generatedAt:SCHEDULED});
 assert.equal(parseBackupResult('{"key":"x"}'),null);assert.equal(parseBackupResult(''),null);
 assert.equal(parseBackupResult(line.replace('"secretsExposed":false','"secretsExposed":true')),null);
});
test('a stored old run is NOT vouched for by a newer unrelated run; key/hash edits and an object hash mismatch are refused',async()=>{
 const r=root();
 const old=run({id:1001,stepStartedAt:'2026-11-27T16:18:11Z',stepCompletedAt:'2026-11-27T16:19:35Z'});
 const p0=port([old]);const v=await collectBackupEvidence(p0,pool,r,NOW);assert.equal(v.ok,true);writeBackupEvidence(r,v.evidence!);
 const file=join(r,'.local/evidence/production-cutover',OPERATIONAL_BACKUP_FILE);const doc=JSON.parse(readFileSync(file,'utf8'));
 // later: the stored run is older than the freshness window, a newer run exists and is fresh
 const later=new Date('2026-11-27T19:30:00.000Z');
 const newer=run({id:2002,createdAt:'2026-11-27T19:17:11Z',stepStartedAt:'2026-11-27T19:18:11Z',stepCompletedAt:'2026-11-27T19:19:35Z',result:{key:objectKeyForScheduledAt('2026-11-27T19:17:09.000Z')!,sha256:'2'.repeat(64),ciphertextSha256:'4'.repeat(64),bytes:5,generatedAt:'2026-11-27T19:17:09.000Z'}});
 assert.deepEqual((await independentBackupOnline(port([newer,old]),pool,r,later)).reasons,['BACKUP_RUN_NOT_FRESH']);
 // tampered stored key / hash / slot
 for(const patch of [{objectKey:'hourly/2026/11/27/2026-11-27T16-17-11-000Z.dump.age'},{ciphertextSha256:'3'.repeat(64)},{scheduledAt:'2026-11-27T16:17:10.000Z'},{bytes:1},{jobId:9}]){
  writeFileSync(file,JSON.stringify({...doc,...patch}));
  assert.deepEqual((await independentBackupOnline(p0,pool,r,NOW)).reasons,['STORED_EVIDENCE_MISMATCH'],JSON.stringify(patch));
 }
 writeFileSync(file,JSON.stringify(doc));assert.equal((await independentBackupOnline(p0,pool,r,NOW)).state,'PRESENT');
 // R2 readback: matching hash passes and is recorded; a different hash or an unreadable object is refused
 const rb=(sha:string|null):BackupPort=>({...p0,objectSha256:async()=>sha});
 assert.equal((await collectBackupEvidence(rb(CSHA),pool,r,NOW)).evidence!.objectReadback,true);
 // the PLAINTEXT hash can never match the stored (encrypted) object: comparing with it was the defect found at the first real readback
 assert.deepEqual((await collectBackupEvidence(rb(SHA),pool,r,NOW)).reasons,['OBJECT_HASH_MISMATCH']);
 assert.deepEqual((await collectBackupEvidence(rb('9'.repeat(64)),pool,r,NOW)).reasons,['OBJECT_HASH_MISMATCH']);
 assert.deepEqual((await collectBackupEvidence(rb(null),pool,r,NOW)).reasons,['OBJECT_READBACK_UNAVAILABLE']);
 assert.deepEqual((await independentBackupOnline(rb('9'.repeat(64)),pool,r,NOW)).reasons,['OBJECT_HASH_MISMATCH']);
 assert.equal((await independentBackupOnline(rb(CSHA),pool,r,NOW)).state,'PRESENT');
 // the PLAINTEXT hash can never match the stored (encrypted) object: comparing with it was the defect found at the first real readback
 assert.deepEqual((await independentBackupOnline(rb(SHA),pool,r,NOW)).reasons,['OBJECT_HASH_MISMATCH']);
 assert.deepEqual((await independentBackupOnline(rb(null),pool,r,NOW)).reasons,['OBJECT_READBACK_UNAVAILABLE']);
 rmSync(r,{recursive:true});
});
test('GitHub port reads the producer result from the backup job log of the SAME run (read-only), not from the run list',async()=>{
 const calls:string[][]=[];const g='2026-11-29T01:17:11.000Z',key=objectKeyForScheduledAt(g)!;
 const exec=async(args:string[])=>{calls.push(args);
  if(args[1]!.includes('/workflows/'))return JSON.stringify({workflow_runs:[{id:46210461686,created_at:'2026-11-29T01:17:13Z',head_sha:'c'.repeat(40),event:'schedule',conclusion:'success'}]});
  if(args[1]!.endsWith('/jobs'))return JSON.stringify({jobs:[{id:141182811927,steps:[{name:'Resolve scheduled_at (secret-free)',conclusion:'success'}]},{id:141182841404,steps:[{name:'Run production backup',conclusion:'success',started_at:'2026-11-29T01:18:00Z',completed_at:'2026-11-29T01:19:00Z'}]}]});
  if(args[1]!.endsWith('/jobs/141182841404/logs'))return '2026-11-29T01:18:59Z > backup:production\n2026-11-29T01:19:00Z '+JSON.stringify({key,sha256:SHA,ciphertextSha256:CSHA,bytes:777,generatedAt:g,secretsExposed:false});
  throw new Error('unexpected '+args.join(' '));};
 const [r]=await githubBackupPort('o/r',exec).runs();
 assert.equal(r!.jobId,141182841404);assert.deepEqual(r!.result,{key,sha256:SHA,ciphertextSha256:CSHA,bytes:777,generatedAt:g});
 assert.equal(r!.createdAt,'2026-11-29T01:17:13Z','created_at differs from the slot, as in the real run');
 assert.deepEqual(runReasons(r!,new Date('2026-11-29T01:30:00Z'),new Date('2026-11-27T08:19:21.658Z')),[]);
 assert.ok(calls.every(c=>c[0]==='api'&&!c.includes('-X')),'GET only');
});

test('R2 readback runs in its own throw-away root: the restore drill key file of the repository is never touched, and the temp root is removed',async()=>{
 const {r2ObjectSha256}=await import('../../scripts/production-cutover-backup-readback');
 const {existsSync,readFileSync}=await import('node:fs');
 const key=objectKeyForScheduledAt('2026-11-29T01:17:11.000Z')!;
 const mine=join(process.cwd(),'.local/evidence/production-backup/object-key.txt');
 const before=existsSync(mine)?readFileSync(mine,'utf8'):null;
 let seenRoot='',seenKey='';
 const sha=await r2ObjectSha256((async(root:string)=>{seenRoot=root;seenKey=readFileSync(join(root,'.local/evidence/production-backup/object-key.txt'),'utf8').trim();return {ciphertextSha256:'7'.repeat(64)};}) as never)(key);
 assert.equal(sha,'7'.repeat(64));assert.equal(seenKey,key);
 assert.notEqual(seenRoot,process.cwd());assert.ok(!existsSync(seenRoot),'throw-away root removed');
 assert.equal(existsSync(mine)?readFileSync(mine,'utf8'):null,before,'the shared object-key.txt is untouched');
 assert.equal(await r2ObjectSha256((async()=>{throw new Error('x');}) as never)(key),null);
 assert.equal(await r2ObjectSha256((async()=>({ciphertextSha256:'1'})) as never)('not a key'),null);
});
