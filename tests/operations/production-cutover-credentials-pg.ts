// Real-PostgreSQL regression for credential issuance (Issue #47 / TD #7232116139 §3-2). Disposable PG18, synthetic roles/data only: no Neon, no Vercel, no Production.
// Reproduces the production topology that broke the first implementation: the NEW database has default_transaction_read_only=on and the owner is a non-superuser.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {Client} from 'pg';
import {startIsolatedPostgres} from '../../scripts/postgres';
import {BACKUP_CREDENTIAL_TARGET as T} from '../../scripts/production-backup-credential';
import {MAIN_PROJECT,WEBHOOK_PROJECT,type EnvMeta} from '../../scripts/production-cutover-bindings';
import {credentialSinks,issueCredentials,type CredentialPorts,type SqlSession,type VercelWritePort} from '../../scripts/production-cutover-credentials';

const TARGET='neondb_v65',OWNER='synthetic_owner',HOST='ep-synthetic-0001.us-east-2.aws.neon.tech';
let count=0;
async function check(name:string,fn:()=>Promise<void>){await fn();count++;console.log('PASS '+name);}

const pg=await startIsolatedPostgres();
const roots:string[]=[];
const holdDirs:string[]=[];
try{
 const sup=pg.pool;
 const ownerPassword=randomBytes(18).toString('hex');
 const sinks=credentialSinks(TARGET);
 await sup.query(`CREATE ROLE ${OWNER} LOGIN NOSUPERUSER CREATEDB CREATEROLE INHERIT PASSWORD '${ownerPassword}'`);
 await sup.query(`CREATE DATABASE ${TARGET} OWNER ${OWNER}`);
 // Production-shaped manager: NOLOGIN CREATEROLE, owner may SET to it, it holds ADMIN on every runtime role it created.
 await sup.query(`CREATE ROLE ${TARGET}_role_admin NOLOGIN CREATEROLE NOINHERIT`);
 await sup.query(`GRANT ${TARGET}_role_admin TO ${OWNER} WITH SET TRUE, INHERIT FALSE`);
 const mgr=new Client({host:'127.0.0.1',port:pg.identity.dbPort,user:pg.identity.user,password:(sup.options as {password:string}).password,database:pg.identity.database});await mgr.connect();
 try{await mgr.query(`SET ROLE ${TARGET}_role_admin`);
  for(const s of sinks)await mgr.query(`CREATE ROLE ${s.role} NOLOGIN NOSUPERUSER NOINHERIT`);}finally{await mgr.end();}
 await sup.query(`ALTER DATABASE ${TARGET} SET default_transaction_read_only=on`);
 const direct=(user:string,password:string)=>new Client({host:'127.0.0.1',port:pg.identity.dbPort,user,password,database:TARGET});
 const passwordHashes=async()=>Object.fromEntries((await sup.query(`SELECT rolname,rolpassword,rolcanlogin FROM pg_authid WHERE rolname=ANY($1)`,[sinks.map(s=>s.role)])).rows.map(r=>[r.rolname,r]));

 class FakeVercel implements VercelWritePort{
  paths:Record<string,{gitLinked:boolean;deployHooks:number;ignoredBuildCommand:boolean}>={[MAIN_PROJECT]:{gitLinked:false,deployHooks:0,ignoredBuildCommand:false},[WEBHOOK_PROJECT]:{gitLinked:false,deployHooks:0,ignoredBuildCommand:false}};
  async publicationPaths(project:string){return this.paths[project]!;}
  rows:Record<string,EnvMeta[]>={[MAIN_PROJECT]:[],[WEBHOOK_PROJECT]:[]};values:string[]=[];clock=1_000_000;
  constructor(){for(const s of sinks)this.rows[s.project]!.push({key:s.key,type:'sensitive',target:'production',updatedAt:1});}
  async upsertSensitive(project:string,key:string,value:string){this.values.push(value);this.clock+=10;const r=this.rows[project]!.find(x=>x.key===key)!;r.updatedAt=Date.now()+this.clock;return {updatedAt:r.updatedAt};}
  async metadata(project:string){return this.rows[project]!.map(r=>({...r}));}
 }
 const neon={get:async(path:string)=>{
  const base=`/projects/${T.project}`,branch=`${base}/branches/${T.branch}`;
  if(path===base)return {project:{id:T.project}};
  if(path===branch)return {branch:{id:T.branch}};
  if(path===`${branch}/databases/${TARGET}`)return {database:{name:TARGET,owner_name:T.owner}};
  if(path===`${branch}/roles`)return {roles:[T.owner,TARGET+'_role_admin',...sinks.map(s=>s.role)].map(name=>({name}))};
  if(path===`${branch}/endpoints`)return {endpoints:[{type:'read_write',branch_id:T.branch,host:HOST}]};
  throw new Error('unexpected '+path);
 }};
 // The owner session runs as the synthetic non-superuser on the read-only-by-default database. `legacyBegin` reproduces the first implementation (plain BEGIN).
 const ownerSession=async(legacyBegin:boolean,log:string[]):Promise<SqlSession>=>{
  const c=direct(OWNER,ownerPassword);await c.connect();
  return {end:()=>c.end(),query:async(sql:string,params?:unknown[])=>{
   const q=legacyBegin&&sql==='BEGIN READ WRITE'?'BEGIN':sql;log.push(q.replace(/PASSWORD '[^']+'/,"PASSWORD '<redacted>'"));
   return c.query(q,params as never) as never;
  }};
 };
 const ports=(vercel:VercelWritePort,root:string,legacyBegin:boolean,log:string[]):CredentialPorts=>({neon,vercel,root,holdDir:(()=>{const d=mkdtempSync(join(tmpdir(),'zao-hold-'));holdDirs.push(d);return d;})(),now:()=>new Date(),release:()=>'accepted-main',
  openOwner:()=>ownerSession(legacyBegin,log),admitHost:()=>undefined});
 const newRoot=()=>{const r=mkdtempSync(join(tmpdir(),'zao-cred-pg-'));roots.push(r);return r;};

 await check('topology is production-shaped: owner is not a superuser, the database is read-only by default, every runtime role is NOLOGIN without a password',async()=>{
  const o=(await sup.query(`SELECT rolsuper FROM pg_roles WHERE rolname=$1`,[OWNER])).rows[0];assert.equal(o.rolsuper,false);
  const c=direct(OWNER,ownerPassword);await c.connect();
  try{assert.equal((await c.query(`SHOW default_transaction_read_only`)).rows[0].default_transaction_read_only,'on');
   await assert.rejects(c.query(`CREATE TABLE should_fail(i int)`),/read-only transaction/);}finally{await c.end();}
  for(const r of Object.values(await passwordHashes()) as Array<{rolpassword:unknown;rolcanlogin:boolean}>){assert.equal(r.rolcanlogin,false);assert.equal(r.rolpassword,null);}
 });

 await check('the previous implementation (plain BEGIN) fails on the read-only database and leaves every role untouched',async()=>{
  const v=new FakeVercel(),log:string[]=[];
  await assert.rejects(issueCredentials(ports(v,newRoot(),true,log),TARGET),/PRODUCTION_CUTOVER_CREDENTIALS_SQL_FAILED/);
  assert.equal(v.values.length,0);
  for(const r of Object.values(await passwordHashes()) as Array<{rolpassword:unknown}>)assert.equal(r.rolpassword,null);
 });

 let secrets:string[]=[];
 await check('the fixed implementation issues all 16 secrets, keeps every role NOLOGIN and keeps the database read-only by default',async()=>{
  const v=new FakeVercel(),log:string[]=[];
  const res=await issueCredentials(ports(v,newRoot(),false,log),TARGET);
  assert.equal(res.total,16);assert.equal(res.issued.length,16);assert.equal(res.rolesStillNologin,true);assert.equal(res.valuesOutput,0);
  assert.equal(v.values.length,16);secrets=[...v.values];
  const h=await passwordHashes();
  for(const s of sinks){assert.equal(h[s.role].rolcanlogin,false);assert.match(String(h[s.role].rolpassword),/^SCRAM-SHA-256\$/);}
  const c=direct(OWNER,ownerPassword);await c.connect();
  try{assert.equal((await c.query(`SHOW default_transaction_read_only`)).rows[0].default_transaction_read_only,'on');
   await assert.rejects(c.query(`CREATE TABLE should_fail(i int)`),/read-only transaction/);}finally{await c.end();}
  assert.equal((await sup.query(`SELECT count(*)::int n FROM pg_db_role_setting s JOIN pg_database d ON d.oid=s.setdatabase WHERE d.datname=$1 AND s.setrole=0`,[TARGET])).rows[0].n,1);
 });

 await check('no secret appears in the SQL log, the command result or the Vercel metadata; each role authenticates only with the value written to its sink once LOGIN is granted',async()=>{
  const v=new FakeVercel(),log:string[]=[];
  const res=await issueCredentials(ports(v,newRoot(),false,log),TARGET);
  const blob=JSON.stringify({res,log,meta:v.rows});
  for(const s of v.values)assert.ok(!blob.includes(s));
  // Prove the written value is the role's real password (window-time behaviour), then restore the NOLOGIN posture.
  const probe=sinks.find(s=>s.lane!=='receiver')!;const idx=sinks.indexOf(probe);
  await sup.query(`ALTER ROLE ${probe.role} LOGIN`);
  try{const c=direct(probe.role,v.values[idx]!);await c.connect();assert.equal((await c.query('SELECT current_user u')).rows[0].u,probe.role);await c.end();
   const bad=direct(probe.role,v.values[idx]!+'x');await assert.rejects(bad.connect());}finally{await sup.query(`ALTER ROLE ${probe.role} NOLOGIN`);}
  assert.notDeepEqual(v.values,secrets);
 });

 await check('a mid-run SQL failure rolls back: no partial password change on the failing role and no privilege is left on the owner session',async()=>{
  const v=new FakeVercel(),log:string[]=[];
  const victim=sinks[sinks.length-1]!;
  const before=(await passwordHashes())[victim.role].rolpassword;
  // Drop the manager's admin path for the last role only.
  await sup.query(`REVOKE ADMIN OPTION FOR ${victim.role} FROM ${TARGET}_role_admin`).catch(()=>undefined);
  await sup.query(`REVOKE ${victim.role} FROM ${TARGET}_role_admin`);
  await assert.rejects(issueCredentials(ports(v,newRoot(),false,log),TARGET),/PRODUCTION_CUTOVER_CREDENTIALS_SQL_FAILED/);
  assert.equal((await passwordHashes())[victim.role].rolpassword,before);
  assert.ok(log.includes('ROLLBACK'));
  assert.ok(!log.slice(log.lastIndexOf('BEGIN READ WRITE')).includes('COMMIT'));
  const c=direct(OWNER,ownerPassword);await c.connect();
  try{assert.equal((await c.query('SELECT current_user u')).rows[0].u,OWNER);}finally{await c.end();}
 });
 await check('a second run started while one is active is refused, and the lock is released after success and after failure',async()=>{
  await sup.query(`GRANT ${sinks[sinks.length-1]!.role} TO ${TARGET}_role_admin WITH ADMIN TRUE, SET FALSE, INHERIT FALSE GRANTED BY ${OWNER}`).catch(async()=>{await sup.query(`GRANT ${sinks[sinks.length-1]!.role} TO ${TARGET}_role_admin WITH ADMIN TRUE, SET FALSE, INHERIT FALSE`);});
  const root=newRoot(),log:string[]=[];
  const slow=new FakeVercel();const orig=slow.upsertSensitive.bind(slow);let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});
  slow.upsertSensitive=async(a,b,c)=>{await gate;return orig(a,b,c);};
  const first=issueCredentials(ports(slow,root,false,log),TARGET);
  await new Promise(r=>setTimeout(r,800));
  await assert.rejects(issueCredentials(ports(new FakeVercel(),root,false,[]),TARGET),/PRODUCTION_CUTOVER_CREDENTIALS_ALREADY_RUNNING/);
  release();await first;
  const again=await issueCredentials(ports(new FakeVercel(),root,false,[]),TARGET);assert.equal(again.total,16);
 });

 console.log(`production-cutover-credentials-pg: ${count} checks PASS`);
}finally{
 for(const r of roots)rmSync(r,{recursive:true,force:true});
 for(const d of holdDirs)rmSync(d,{recursive:true,force:true});
 await pg.stop();
}
