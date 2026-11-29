// Real-PostgreSQL proof of the in-window backup switch (Issue #47 / TD #7231931611 §4). Disposable PG18, synthetic roles; GitHub and the workflow run are fakes.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Client} from 'pg';
import {startIsolatedPostgres} from '../../scripts/postgres';
import {BACKUP_ACTIVATION_VALUE,BACKUP_OWNER_SECRETS,BACKUP_SINKS,type GitHubPort,type SqlSession} from '../../scripts/production-backup-credential';
import {switchBackup,type BackupSwitchPorts} from '../../scripts/production-cutover-backup-switch';
import {objectKeyForScheduledAt} from '../../scripts/production-cutover-backup-evidence';

const OWNER='synthetic_owner',SRC='neondb',DST='neondb_v65';
let count=0;
// The producer logs a PLAINTEXT hash (`sha256`, with the plaintext size) and, separately, the hash of the stored ciphertext object. Only the latter can match what R2 holds.
const PLAIN='5'.repeat(64),CIPHER='a'.repeat(64);
const SLOT='2026-11-29T01:17:11.000Z',okRun=()=>({conclusion:'success',dumpStep:'success',runId:77,event:'workflow_dispatch',result:{key:objectKeyForScheduledAt(SLOT)!,sha256:PLAIN,ciphertextSha256:CIPHER,bytes:2048,generatedAt:SLOT}});
async function check(name:string,fn:()=>Promise<void>){await fn();count++;console.log('PASS '+name);}
const pg=await startIsolatedPostgres();
try{
 const sup=pg.pool,supPw=(sup.options as {password:string}).password,ownerPw=randomBytes(18).toString('hex');
 await sup.query(`CREATE ROLE ${OWNER} LOGIN NOSUPERUSER CREATEDB CREATEROLE INHERIT PASSWORD '${ownerPw}'`);
 for(const d of [SRC,DST]){
  await sup.query(`CREATE DATABASE ${d} OWNER ${OWNER}`);
  await sup.query(`CREATE ROLE ${d}_role_admin NOLOGIN CREATEROLE NOINHERIT`);
  await sup.query(`GRANT ${d}_role_admin TO ${OWNER} WITH SET TRUE, INHERIT FALSE`);
  await sup.query(`GRANT pg_read_all_data TO ${d}_role_admin WITH ADMIN OPTION`);
  const m=new Client({host:'127.0.0.1',port:pg.identity.dbPort,user:pg.identity.user,password:supPw,database:pg.identity.database});await m.connect();
  try{await m.query(`SET ROLE ${d}_role_admin`);await m.query(`CREATE ROLE ${d}_backup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS`);await m.query(`GRANT pg_read_all_data TO ${d}_backup`);}finally{await m.end();}
  const x=new Client({host:'127.0.0.1',port:pg.identity.dbPort,user:pg.identity.user,password:supPw,database:d});await x.connect();
  try{await x.query('CREATE TABLE public.t1(id int)');await x.query(`ALTER DATABASE ${d} SET default_transaction_read_only=on`);}finally{await x.end();}
 }
 const auth=async(user:string)=>(await sup.query(`SELECT rolcanlogin,rolpassword IS NULL AS nopw FROM pg_authid WHERE rolname=$1`,[user])).rows[0] as {rolcanlogin:boolean;nopw:boolean};
 // The running source pipeline: old role live with a password the fake "GitHub" knows only as a value we hold in memory.
 let oldSecret=randomBytes(24).toString('hex');
 await sup.query(`ALTER ROLE ${SRC}_backup LOGIN PASSWORD '${oldSecret}'`);

 class FakeGitHub implements GitHubPort{
  secrets=new Map<string,string>();vars:Record<string,string>={PRODUCTION_BACKUP_ACTIVATION:BACKUP_ACTIVATION_VALUE};deleted=0;
  constructor(){for(const n of BACKUP_OWNER_SECRETS)this.secrets.set(n,'x');this.secrets.set(BACKUP_SINKS.database,SRC);this.secrets.set(BACKUP_SINKS.user,SRC+'_backup');this.secrets.set(BACKUP_SINKS.password,oldSecret);}
  async secretNames(){return [...this.secrets.keys()];}async variables(){return {...this.vars};}
  secretWrites:Array<{n:string;activation:string|undefined}>=[];onSecret?:(n:string,v:string)=>void;
  async setSecret(n:string,v:string){this.secretWrites.push({n,activation:this.vars.PRODUCTION_BACKUP_ACTIVATION});this.onSecret?.(n,v);this.secrets.set(n,v);}varLog:string[]=[];async setVariable(n:string,v:string){this.vars[n]=v;if(n==='PRODUCTION_BACKUP_ACTIVATION')this.varLog.push(v);}
  async deleteSecret(n:string){this.deleted++;this.secrets.delete(n);}async deleteVariable(n:string){this.deleted++;delete this.vars[n];}
 }
 const open=async(database:string):Promise<SqlSession>=>{const c=new Client({host:'127.0.0.1',port:pg.identity.dbPort,user:OWNER,password:ownerPw,database});await c.connect();
  return {query:(sql:string,params?:unknown[])=>c.query(sql,params as never) as never,end:()=>c.end()};};
 const connectBackup:BackupSwitchPorts['connectBackup']=async cfg=>{const c=new Client({host:cfg.host,port:cfg.port,user:cfg.user,password:cfg.password,database:cfg.database});await c.connect();
  return {query:(sql:string,params?:unknown[])=>c.query(sql,params as never) as never,end:()=>c.end()};};
 const ports=(gh:FakeGitHub,runs:BackupSwitchPorts['runs']):BackupSwitchPorts=>({openOwner:open,objectSha256:async()=>CIPHER,connectBackup,github:gh,runs,host:'127.0.0.1',port:pg.identity.dbPort,expectTls:false,now:()=>new Date()});
 const sinkLogin=async(gh:FakeGitHub)=>{const c=new Client({host:'127.0.0.1',port:pg.identity.dbPort,user:gh.secrets.get(BACKUP_SINKS.user),password:gh.secrets.get(BACKUP_SINKS.password),database:gh.secrets.get(BACKUP_SINKS.database)});
  await c.connect();try{return (await c.query('SELECT current_database() d,current_user u')).rows[0] as {d:string;u:string};}finally{await c.end();}};

 await check('a queued or running backup blocks the switch before anything changes',async()=>{
  const gh=new FakeGitHub();
  await assert.rejects(switchBackup(ports(gh,{active:async()=>true,dispatchAndWait:async()=>({conclusion:'success'})}),SRC,DST),/PRODUCTION_CUTOVER_BACKUP_SWITCH_RUN_ACTIVE/);
  assert.equal(gh.secrets.get(BACKUP_SINKS.database),SRC);assert.equal((await auth(DST+'_backup')).rolcanlogin,false);
 });
 await check('a missing activation variable or sink blocks the switch (this is not first-time provisioning)',async()=>{
  const gh=new FakeGitHub();delete gh.vars.PRODUCTION_BACKUP_ACTIVATION;
  await assert.rejects(switchBackup(ports(gh,{active:async()=>false,dispatchAndWait:async()=>({conclusion:'success'})}),SRC,DST),/PRECONDITION_ACTIVATION/);
  const gh2=new FakeGitHub();gh2.secrets.delete(BACKUP_SINKS.password);
  await assert.rejects(switchBackup(ports(gh2,{active:async()=>false,dispatchAndWait:async()=>({conclusion:'success'})}),SRC,DST),/PRECONDITION_SINK_MISSING/);
 });
 await check('a failed run against the target restores the source pipeline: old sinks back and working, target role contained, shared secrets and activation kept',async()=>{
  const gh=new FakeGitHub();
  await assert.rejects(switchBackup(ports(gh,{active:async()=>false,dispatchAndWait:async()=>({conclusion:'failure'})}),SRC,DST),/PRODUCTION_CUTOVER_BACKUP_SWITCH_ROLLED_BACK/);
  assert.equal(gh.deleted,0);assert.equal(gh.vars.PRODUCTION_BACKUP_ACTIVATION,BACKUP_ACTIVATION_VALUE);
  assert.deepEqual(await sinkLogin(gh),{d:SRC,u:SRC+'_backup'});
  const t=await auth(DST+'_backup');assert.equal(t.rolcanlogin,false);assert.equal(t.nopw,true);
  assert.notEqual(gh.secrets.get(BACKUP_SINKS.password),oldSecret);oldSecret=gh.secrets.get(BACKUP_SINKS.password)!;
 });
 await check('the switch rewrites exactly the three sinks, logs in as the target backup role, finalizes it, contains the old role and deletes nothing',async()=>{
  const gh=new FakeGitHub();const before=new Map(gh.secrets);let dispatched=0;
  const ev=await switchBackup(ports(gh,{active:async()=>false,dispatchAndWait:async()=>{dispatched++;assert.deepEqual(await sinkLogin(gh),{d:DST,u:DST+'_backup'});return okRun();}}),SRC,DST);
  assert.equal(dispatched,1);assert.equal(ev.state,'SWITCHED');assert.equal(ev.runId,77);assert.equal(ev.scheduledAt,SLOT);assert.equal(ev.objectKey,objectKeyForScheduledAt(SLOT));assert.equal(ev.ciphertextSha256,CIPHER);assert.notEqual(ev.ciphertextSha256,PLAIN);
  // every sink write happened while the activation gate was paused (a scheduled run can never read a half-changed triple)
  assert.equal(gh.secretWrites.length,3);for(const w of gh.secretWrites)assert.equal(w.activation,'CUTOVER_PAUSED',w.n);assert.equal(ev.sinksRewritten,3);assert.equal(ev.sharedSecretsDeleted,0);
  for(const [k,v] of before)if(![BACKUP_SINKS.database,BACKUP_SINKS.user,BACKUP_SINKS.password].includes(k as never))assert.equal(gh.secrets.get(k),v,k+' must be untouched');
  assert.equal(gh.secrets.get(BACKUP_SINKS.database),DST);assert.equal(gh.secrets.get(BACKUP_SINKS.user),DST+'_backup');
  assert.equal(gh.deleted,0);assert.equal(gh.vars.PRODUCTION_BACKUP_ACTIVATION,BACKUP_ACTIVATION_VALUE);
  assert.ok(gh.varLog.includes('CUTOVER_PAUSED'));assert.equal(gh.varLog[gh.varLog.length-1],BACKUP_ACTIVATION_VALUE);
  const t=await auth(DST+'_backup'),o=await auth(SRC+'_backup');
  assert.equal(t.rolcanlogin,true);assert.equal(o.rolcanlogin,false);assert.equal(o.nopw,true);
  const until=(await sup.query(`SELECT rolvaliduntil::text v FROM pg_authid WHERE rolname=$1`,[DST+'_backup'])).rows[0].v;assert.equal(until,'infinity');
  const blob=JSON.stringify(ev);for(const v of gh.secrets.values())if(v.length>=24)assert.ok(!blob.includes(v));
  // the old password no longer opens anything
  const bad=new Client({host:'127.0.0.1',port:pg.identity.dbPort,user:SRC+'_backup',password:oldSecret,database:SRC});await assert.rejects(bad.connect());
 });
 const resetState=async()=>{await sup.query(`ALTER ROLE ${DST}_backup NOLOGIN PASSWORD NULL VALID UNTIL 'infinity'`);oldSecret=randomBytes(24).toString('hex');await sup.query(`ALTER ROLE ${SRC}_backup LOGIN PASSWORD '${oldSecret}'`);};
 await check('a green workflow whose dump step was skipped does not prove the target backup (roll back, activation restored)',async()=>{
  await resetState();const gh=new FakeGitHub();
  await assert.rejects(switchBackup(ports(gh,{active:async()=>false,dispatchAndWait:async()=>({conclusion:'success',dumpStep:'skipped'})}),SRC,DST),/ROLLED_BACK/);
  assert.equal(gh.vars.PRODUCTION_BACKUP_ACTIVATION,BACKUP_ACTIVATION_VALUE);assert.deepEqual(await sinkLogin(gh),{d:SRC,u:SRC+'_backup'});
  oldSecret=gh.secrets.get(BACKUP_SINKS.password)!;
 });
 await check('a run that starts while the sinks are paused aborts the switch and the activation variable is restored',async()=>{
  await resetState();const gh=new FakeGitHub();let calls=0;
  await assert.rejects(switchBackup(ports(gh,{active:async()=>++calls>1,dispatchAndWait:async()=>okRun()}),SRC,DST),/RUN_ACTIVE/);
  assert.equal(gh.vars.PRODUCTION_BACKUP_ACTIVATION,BACKUP_ACTIVATION_VALUE);assert.equal(gh.secrets.get(BACKUP_SINKS.database),SRC);
 });
 await check('a target role that is not pristine (already LOGIN) is refused and left as found',async()=>{
  await sup.query(`ALTER ROLE ${DST}_backup LOGIN`);
  const gh=new FakeGitHub();
  await assert.rejects(switchBackup(ports(gh,{active:async()=>false,dispatchAndWait:async()=>({conclusion:'success'})}),SRC,DST),/TARGET_ROLE_NOT_PRISTINE/);
  assert.equal(gh.secrets.get(BACKUP_SINKS.database),SRC);
 });
 await check('a partial sink update (database name written, user write fails) restores the source triple INSIDE the same pause and only then resumes the backup (TD #7248999783 §2)',async()=>{
  await resetState();const gh=new FakeGitHub();let failed=false;
  gh.onSecret=n=>{if(!failed&&n===BACKUP_SINKS.user){failed=true;throw new Error('network error');}};
  await assert.rejects(switchBackup(ports(gh,{active:async()=>false,dispatchAndWait:async()=>okRun()}),SRC,DST),/ROLLED_BACK/);
  // the activation value is never R4_APPROVED while any sink write is in flight, and the restore writes were made under the pause too
  for(const w of gh.secretWrites)assert.equal(w.activation,'CUTOVER_PAUSED',w.n);
  assert.deepEqual(gh.varLog,['CUTOVER_PAUSED',BACKUP_ACTIVATION_VALUE],'paused once, resumed once, after the triple was consistent');
  assert.equal(gh.secrets.get(BACKUP_SINKS.database),SRC);assert.equal(gh.secrets.get(BACKUP_SINKS.user),SRC+'_backup');
  assert.deepEqual(await sinkLogin(gh),{d:SRC,u:SRC+'_backup'});
  const t=await auth(DST+'_backup');assert.equal(t.rolcanlogin,false);assert.equal(t.nopw,true);
  oldSecret=gh.secrets.get(BACKUP_SINKS.password)!;
 });
 await check('when the restore itself fails the activation stays PAUSED (never re-enabled on a mixed triple) and the failure is reported as ROLLBACK_FAILED',async()=>{
  await resetState();const gh=new FakeGitHub();let writes=0;
  gh.onSecret=()=>{writes++;if(writes>=2)throw new Error('network error');};   // 1st write (target database) ok, then every later write fails, including the restore
  await assert.rejects(switchBackup(ports(gh,{active:async()=>false,dispatchAndWait:async()=>okRun()}),SRC,DST),/ROLLBACK_FAILED/);
  assert.equal(gh.vars.PRODUCTION_BACKUP_ACTIVATION,'CUTOVER_PAUSED');assert.deepEqual(gh.varLog,['CUTOVER_PAUSED']);
  oldSecret=randomBytes(24).toString('hex');await sup.query(`ALTER ROLE ${SRC}_backup LOGIN PASSWORD '${oldSecret}'`);
 });
 await check('a run result that is not bound to the awaited run (missing, or a key that does not follow from its slot) does not prove the switch and rolls back',async()=>{
  await resetState();let gh=new FakeGitHub();
  await assert.rejects(switchBackup(ports(gh,{active:async()=>false,dispatchAndWait:async()=>({...okRun(),result:null})}),SRC,DST),/ROLLED_BACK/);
  oldSecret=gh.secrets.get(BACKUP_SINKS.password)!;
  await resetState();gh=new FakeGitHub();
  await assert.rejects(switchBackup(ports(gh,{active:async()=>false,dispatchAndWait:async()=>({...okRun(),result:{...okRun().result,key:objectKeyForScheduledAt('2026-11-29T01:17:13.000Z')!}})}),SRC,DST),/ROLLED_BACK/);
  assert.equal(gh.vars.PRODUCTION_BACKUP_ACTIVATION,BACKUP_ACTIVATION_VALUE);assert.deepEqual(await sinkLogin(gh),{d:SRC,u:SRC+'_backup'});
  oldSecret=gh.secrets.get(BACKUP_SINKS.password)!;
 });
 await check('the stored object must match the ciphertext hash of THIS run before the old backup is retired: plaintext hash, missing field, unreadable object and another object each roll back with their own cause',async()=>{
  const cases:Array<[string,Partial<BackupSwitchPorts>,Record<string,unknown>,string]>=[
   ['plaintext hash where the object is encrypted',{objectSha256:async()=>CIPHER},{ciphertextSha256:PLAIN},'PRODUCTION_CUTOVER_BACKUP_SWITCH_OBJECT_HASH_MISMATCH'],
   ['an object that is not this run\'s',{objectSha256:async()=>'b'.repeat(64)},{},'PRODUCTION_CUTOVER_BACKUP_SWITCH_OBJECT_HASH_MISMATCH'],
   ['an older run that never logged the ciphertext hash',{},{ciphertextSha256:undefined},'PRODUCTION_CUTOVER_BACKUP_SWITCH_CIPHERTEXT_HASH_NOT_LOGGED'],
   ['a malformed logged hash',{},{ciphertextSha256:'zz'},'PRODUCTION_CUTOVER_BACKUP_SWITCH_CIPHERTEXT_HASH_NOT_LOGGED'],
   ['an unreadable object',{objectSha256:async()=>null},{},'PRODUCTION_CUTOVER_BACKUP_SWITCH_OBJECT_READBACK_UNAVAILABLE'],
   ['a readback that throws',{objectSha256:async()=>{throw new Error('wrangler');}},{},'PRODUCTION_CUTOVER_BACKUP_SWITCH_OBJECT_READBACK_UNAVAILABLE'],
  ];
  for(const [name,over,result,cause] of cases){
   await resetState();const gh=new FakeGitHub();
   const run=()=>({...okRun(),result:{...okRun().result,...result}});
   await assert.rejects(switchBackup({...ports(gh,{active:async()=>false,dispatchAndWait:async()=>run()}),...over},SRC,DST),(e:Error&{cause?:unknown})=>/ROLLED_BACK/.test(e.message)&&e.cause===cause,name);
   assert.equal(gh.vars.PRODUCTION_BACKUP_ACTIVATION,BACKUP_ACTIVATION_VALUE,name);assert.deepEqual(await sinkLogin(gh),{d:SRC,u:SRC+'_backup'},name+': the old pipeline is restored');
   oldSecret=gh.secrets.get(BACKUP_SINKS.password)!;
  }
 });
 await check('the final state of the new role is READ BACK: if LOGIN is lost right after the finalize step, the switch stops with FINAL_STATE_UNVERIFIED, restores the source pipeline and never reports SWITCHED',async()=>{
  await resetState();const gh=new FakeGitHub();let broke=false,finalizeSeen=false,ranRun=false;
  const breaking:BackupSwitchPorts['openOwner']=async database=>{const s=await open(database);
   return {end:()=>s.end(),query:async(sql:string,params?:unknown[])=>{const r=await s.query(sql,params);
    // once the finalize transaction of the TARGET role has COMMITTED, something else turns LOGIN off (the readback must notice; it must not run inside the open transaction: that would wait on its own lock)
    if(database===DST&&ranRun&&/VALID UNTIL 'infinity'/.test(sql))finalizeSeen=true;
    if(database===DST&&finalizeSeen&&!broke&&sql==='COMMIT'){broke=true;await sup.query(`ALTER ROLE ${DST}_backup NOLOGIN`);}
    return r;}} as SqlSession;};
  await assert.rejects(switchBackup({...ports(gh,{active:async()=>false,dispatchAndWait:async()=>{ranRun=true;return okRun();}}),openOwner:breaking},SRC,DST),(e:Error&{cause?:unknown})=>/ROLLED_BACK/.test(e.message)&&e.cause==='PRODUCTION_CUTOVER_BACKUP_SWITCH_FINAL_STATE_UNVERIFIED');
  assert.equal(broke,true);assert.equal(gh.vars.PRODUCTION_BACKUP_ACTIVATION,BACKUP_ACTIVATION_VALUE);assert.deepEqual(await sinkLogin(gh),{d:SRC,u:SRC+'_backup'});
  oldSecret=gh.secrets.get(BACKUP_SINKS.password)!;
 });
 console.log(`production-cutover-backup-switch-pg: ${count} checks PASS`);
}finally{await pg.stop();}
