// Credential issuance for the NEW database's runtime roles (Issue #47 / TD #7219973419 §2-B; design: docs/execution/group/CUTOVER_BINDINGS.md, CUTOVER_RUNBOOK.md).
// Issues one fresh secret per NEW_SECRET Vercel sink of cutover-bindings (12 DB passwords + 3 worker passwords on the main project, the receiver URL on the webhook project),
// BEFORE the stop window, without ever making a role usable:
//  - the secret is generated in memory (32 random bytes) and set on the role through the new database's manager (`ALTER ROLE ... NOLOGIN PASSWORD ...`); this is the same
//    manager path the existing credential lifecycles use for the temporary password, and it avoids Neon's reset_password on a NOLOGIN role (a known first-attempt failure);
//  - the role stays NOLOGIN: no LOGIN, no lease, no connection is made with the new secret (the window grants LOGIN after its activation boundary);
//  - the secret goes to Vercel only as a request body on stdin (type sensitive, target production, upsert); it never appears in argv, a file, a log or an output;
//  - Vercel applies environment values only to NEW deployments: the running Production deployment, the Webhook ingress and the cron keep their current values until the
//    candidate is built in the window. Do not deploy either project between this command and the switch;
//  - backup sinks are NOT touched here (the scheduled GitHub backup reads them at every run: they move inside the window, see production-cutover-backup-switch.ts).
// Per sink: read-back of the sink METADATA (exactly one row, sensitive, production only, updatedAt moved forward; the value is never read), a durable per-sink state
// (PASSWORD_SET -> SINK_WRITTEN) written atomically, re-runs skip finished sinks and re-issue (at most 2 attempts) only a sink whose write was not confirmed.
import {execFile,spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chmodSync,closeSync,existsSync,lstatSync,mkdirSync,openSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {buildBindingTable,collectVercelMetadata,CUTOVER_TARGETS,MAIN_PROJECT,SOURCE_DATABASE,WEBHOOK_PROJECT,type EnvMeta,type Row} from './production-cutover-bindings';
import {BACKUP_CREDENTIAL_TARGET as T} from './production-backup-credential';
import {assertProductionHost,assertProductionHostFingerprint,assertProductionPort} from './production-backup';
import {holdDirectory,placeHold} from './production-publication-hold';

export const CREDENTIALS_VERSION='production-cutover-credentials/1';
export const CREDENTIALS_STATE_FILE='credentials-state.json';
export const MAX_ATTEMPTS=2;
export const CREDENTIALS_LOCK_FILE='credentials.lock';
const fail=(code:string)=>new Error(code);
const SAFE=/^PRODUCTION_CUTOVER_CREDENTIALS_[A-Z0-9_]{1,80}$/;
const qi=(v:string)=>{if(!/^[a-z][a-z0-9_]{2,62}$/.test(v))throw fail('PRODUCTION_CUTOVER_CREDENTIALS_NAME_INVALID');return '"'+v+'"';};

export type Sink={id:string;project:typeof MAIN_PROJECT|typeof WEBHOOK_PROJECT;key:string;role:string;lane:string};
/** The exact sinks this command may write: every Vercel NEW_SECRET row of the binding table, nothing else (checked, not assumed). */
export function credentialSinks(target:string):Sink[]{
 const table=buildBindingTable(SOURCE_DATABASE,target);
 const rows=table.rows.filter((r:Row)=>r.change==='NEW_SECRET'&&r.sink?.kind==='VERCEL_ENV');
 const sinks=rows.map(r=>{
  const s=r.sink as {kind:'VERCEL_ENV';project:typeof MAIN_PROJECT|typeof WEBHOOK_PROJECT;key:string};
  if(!r.newRole)throw fail('PRODUCTION_CUTOVER_CREDENTIALS_BINDING_INVALID');
  return {id:r.id,project:s.project,key:s.key,role:r.newRole,lane:r.lane};
 });
 const main=sinks.filter(s=>s.project===MAIN_PROJECT),hook=sinks.filter(s=>s.project===WEBHOOK_PROJECT);
 const okMain=main.filter(s=>/^PRODUCTION_DB_PASSWORD_[A-Z_]+$/.test(s.key)).length===12&&main.filter(s=>/^PRODUCTION_WORKER_DB_PASSWORD_[A-Z]+$/.test(s.key)).length===3&&main.length===15;
 const okHook=hook.length===1&&hook[0]!.key==='PRODUCTION_RECEIVER_DATABASE_URL';
 if(!okMain||!okHook||new Set(sinks.map(s=>s.key)).size!==sinks.length||sinks.some(s=>!s.role.startsWith(target+'_')||/backup|owner|role_admin/.test(s.role)))throw fail('PRODUCTION_CUTOVER_CREDENTIALS_BINDING_INVALID');
 return sinks;
}

// ---------------------------------------------------------------- ports
export interface SqlSession{query<R=Record<string,unknown>>(sql:string,params?:unknown[]):Promise<{rows:R[]}>;end():Promise<void>}
export interface VercelWritePort{
 /** Upserts a sensitive Production variable; the value travels only as the request body on stdin. */
 upsertSensitive(project:string,key:string,value:string):Promise<UpsertReceipt>;
 /** Metadata only (key/type/target/updatedAt). */
 metadata(project:string):Promise<EnvMeta[]>;
 /** Read-only publication-path facts of a project (Git link, deploy hooks, ignored-build command). */
 publicationPaths(project:string):Promise<PublicationPaths>;
}
/** Only the server-stamped `updatedAt` of THIS upsert (never the value). A port that cannot return it yields nothing and the metadata check falls back to "strictly newer than before our write". */
export type UpsertReceipt=void|{updatedAt?:number};
/** The ways a deployment can start WITHOUT an explicit operator command. Any of them present means a half-written configuration could be published. */
export type PublicationPaths={gitLinked:boolean;deployHooks:number;ignoredBuildCommand:boolean};
export const noAutomaticPublication=(x:PublicationPaths)=>!x.gitLinked&&x.deployHooks===0;
export interface NeonReadPort{get(path:string):Promise<unknown>}
export interface CredentialPorts{
 neon:NeonReadPort;vercel:VercelWritePort;
 /** Owner session on the NEW database (verify-full TLS, host pinned) — production adapter reuses the cutover runner's admission. */
 openOwner(database:string):Promise<SqlSession>;
 release():string;now():Date;
 root:string;
 /** Publication hold directory (default: the operator's fixed location); tests pass a temporary one. */
 holdDir?:string;
 /** Test seam only: replaces the pinned host admission (production never sets it; the CLI does not). */
 admitHost?:(host:string)=>void;
}
export type ItemState={status:'PASSWORD_SET'|'SINK_WRITTEN';attempts:number;passwordSetAt?:string;sinkWrittenAt?:string;/** The exact `updatedAt` the sink had right after THIS tool wrote it: a later update by anyone else changes it. */sinkUpdatedAt?:number};
export type CredentialState={version:typeof CREDENTIALS_VERSION;target:string;startedAt:string;items:Record<string,ItemState>};

// ---------------------------------------------------------------- durable state
const stateDir=(root:string)=>join(root,'.local/evidence/production-cutover');
function readState(root:string,target:string,now:Date):CredentialState{
 const p=join(stateDir(root),CREDENTIALS_STATE_FILE);
 if(!existsSync(p))return {version:CREDENTIALS_VERSION,target,startedAt:now.toISOString(),items:{}};
 try{
  if(!lstatSync(p).isFile()||lstatSync(p).size>65536)throw 0;
  const s=JSON.parse(readFileSync(p,'utf8')) as CredentialState;
  if(s.version!==CREDENTIALS_VERSION||s.target!==target||typeof s.items!=='object'||s.items===null)throw 0;
  return s;
 }catch{throw fail('PRODUCTION_CUTOVER_CREDENTIALS_STATE_INVALID');}
}
function writeState(root:string,s:CredentialState){
 const dir=stateDir(root);mkdirSync(dir,{recursive:true,mode:0o700});
 const p=join(dir,CREDENTIALS_STATE_FILE),tmp=p+'.tmp';
 writeFileSync(tmp,JSON.stringify(s),{mode:0o600});chmodSync(tmp,0o600);renameSync(tmp,p);
}

/** Exclusive single-run guard: a concurrent or crashed run leaves the lock behind and the next run refuses (the operator removes it only after confirming no run is alive). */
function acquireLock(root:string){
 const dir=stateDir(root);mkdirSync(dir,{recursive:true,mode:0o700});
 const p=join(dir,CREDENTIALS_LOCK_FILE);
 let fd:number;
 try{fd=openSync(p,'wx',0o600);}catch{throw fail('PRODUCTION_CUTOVER_CREDENTIALS_ALREADY_RUNNING');}
 try{writeFileSync(fd,String(process.pid));}finally{closeSync(fd);}
 return ()=>{try{unlinkSync(p);}catch{/* already gone */}};
}

// ---------------------------------------------------------------- target admission (names/ids only)
type Json=Record<string,unknown>;
const obj=(v:unknown):Json=>{if(!v||typeof v!=='object'||Array.isArray(v))throw fail('PRODUCTION_CUTOVER_CREDENTIALS_TARGET_MISMATCH');return v as Json;};
export async function verifyTarget(p:Pick<CredentialPorts,'neon'|'admitHost'>,target:string,roles:string[]){
 const base=`/projects/${T.project}`,branch=`${base}/branches/${T.branch}`;
 if(obj(obj(await p.neon.get(base)).project).id!==T.project)throw fail('PRODUCTION_CUTOVER_CREDENTIALS_TARGET_MISMATCH');
 if(obj(obj(await p.neon.get(branch)).branch).id!==T.branch)throw fail('PRODUCTION_CUTOVER_CREDENTIALS_TARGET_MISMATCH');
 const d=obj(obj(await p.neon.get(`${branch}/databases/${target}`)).database);
 if(d.name!==target||d.owner_name!==T.owner)throw fail('PRODUCTION_CUTOVER_CREDENTIALS_TARGET_MISMATCH');
 const have=obj(await p.neon.get(`${branch}/roles`)).roles;
 const names=Array.isArray(have)?have.map(r=>obj(r).name):[];
 for(const need of [T.owner,target+'_role_admin',...roles])if(!names.includes(need))throw fail('PRODUCTION_CUTOVER_CREDENTIALS_TARGET_MISMATCH');
 const eps=obj(await p.neon.get(`${branch}/endpoints`)).endpoints;
 const rw=(Array.isArray(eps)?eps:[]).map(obj).filter(e=>e.type==='read_write'&&e.branch_id===T.branch);
 if(rw.length!==1||typeof rw[0]!.host!=='string')throw fail('PRODUCTION_CUTOVER_CREDENTIALS_ENDPOINT_AMBIGUOUS');
 const host=(rw[0]!.host as string).trim().toLowerCase();
 if(p.admitHost)p.admitHost(host);
 else{assertProductionHost(host);assertProductionPort(T.port);assertProductionHostFingerprint(host);}
 return host;
}

/** Connection URI of the receiver role on the NEW database: direct host, verify-full. Built only in memory. */
export function receiverUri(role:string,password:string,host:string,database:string){
 const u=new URL('postgresql://placeholder/');u.hostname=host;u.username=role;u.password=password;u.pathname='/'+database;u.search='?sslmode=verify-full';
 return u.toString();
}

const lookup=(rows:EnvMeta[],key:string)=>rows.filter(r=>r.key===key);
/** Sink metadata acceptable after OUR write: exactly one row, sensitive, production only, and its `updatedAt` is bound to this write —
 *  equal to the stamp the upsert returned, or (when the port returns none) strictly newer than the metadata read immediately BEFORE the write. A stale row, an unchanged row and an
 *  update by someone else are refused (the latter is additionally caught by the stability re-read in the caller). */
export function sinkWrittenAfter(rows:EnvMeta[],key:string,preUpdatedAt:number|null,receipt:UpsertReceipt):boolean{
 const m=lookup(rows,key);
 if(!(m.length===1&&m[0]!.type==='sensitive'&&m[0]!.target==='production'&&typeof m[0]!.updatedAt==='number'))return false;
 const u=m[0]!.updatedAt as number;
 if(preUpdatedAt===null||u<=preUpdatedAt)return false;
 return receipt&&typeof receipt.updatedAt==='number'?u===receipt.updatedAt:true;
}

export type IssueResult={target:string;issued:string[];skipped:string[];total:number;rolesStillNologin:true;backupSinksTouched:0;valuesOutput:0};

export async function issueCredentials(p:CredentialPorts,target:string):Promise<IssueResult>{
 if(!(CUTOVER_TARGETS as readonly string[]).includes(target))throw fail('PRODUCTION_CUTOVER_CREDENTIALS_TARGET_REFUSED');
 p.release();
 const unlock=acquireLock(p.root);
 try{
 const sinks=credentialSinks(target);
 const host=await verifyTarget(p,target,sinks.map(s=>s.role));
 const state=readState(p.root,target,p.now());
 // Every sink must already exist (sensitive, production only): this tool replaces values, it does not create variables or widen scopes.
 const before:Record<string,EnvMeta[]>={[MAIN_PROJECT]:await p.vercel.metadata(MAIN_PROJECT),[WEBHOOK_PROJECT]:await p.vercel.metadata(WEBHOOK_PROJECT)};
 for(const s of sinks){const m=lookup(before[s.project]!,s.key);if(m.length!==1||m[0]!.type!=='sensitive'||m[0]!.target!=='production')throw fail('PRODUCTION_CUTOVER_CREDENTIALS_SINK_SHAPE');}
 // No push, hook or schedule may start a deployment while the Production configuration is half rewritten (checked on both projects before anything is written).
 for(const project of [MAIN_PROJECT,WEBHOOK_PROJECT])if(!noAutomaticPublication(await p.vercel.publicationPaths(project)))throw fail('PRODUCTION_CUTOVER_CREDENTIALS_AUTOMATIC_PUBLICATION_PATH');
 // From here on the Production variables move toward the NEW database: hold all publication (main stage/promote, webhook candidate) until the switch is verified. The hold survives success and failure.
 placeHold(target,'CREDENTIAL_ISSUANCE',p.now(),p.holdDir??holdDirectory());
 const owner=await p.openOwner(target);
 const issued:string[]=[],skipped:string[]=[];
 try{
  const manager=target+'_role_admin';
  for(const s of sinks){
   const item=state.items[s.id];
   if(item?.status==='SINK_WRITTEN'){
    // Resume only when the sink still carries the exact update this tool made: any other update (a person, another tool) or a missing record means the value is unknown and a fresh secret is issued.
    const now=lookup(await p.vercel.metadata(s.project),s.key);
    if(typeof item.sinkUpdatedAt==='number'&&now.length===1&&now[0]!.type==='sensitive'&&now[0]!.target==='production'&&now[0]!.updatedAt===item.sinkUpdatedAt){skipped.push(s.key);continue;}
    // The recorded write is no longer exactly visible in the metadata: treat as unconfirmed and re-issue.
   }
   if((item?.attempts??0)>=MAX_ATTEMPTS)throw fail('PRODUCTION_CUTOVER_CREDENTIALS_ATTEMPTS_EXHAUSTED');
   const posture=(await owner.query<{rolcanlogin:boolean}>('SELECT rolcanlogin FROM pg_roles WHERE rolname=$1',[s.role])).rows;
   if(posture.length!==1)throw fail('PRODUCTION_CUTOVER_CREDENTIALS_ROLE_MISSING');
   if(posture[0]!.rolcanlogin)throw fail('PRODUCTION_CUTOVER_CREDENTIALS_ROLE_ALREADY_LOGIN');
   const attempts=(item?.attempts??0)+1;
   let password=randomBytes(32).toString('base64url');
   let value='';
   try{
    await owner.query('BEGIN READ WRITE');
    try{
     await owner.query(`SET LOCAL ROLE ${qi(manager)}`);
     await owner.query(`ALTER ROLE ${qi(s.role)} NOLOGIN PASSWORD '${password}' VALID UNTIL 'infinity'`);
     await owner.query('COMMIT');
    }catch{try{await owner.query('ROLLBACK');}catch{/* gone */}throw fail('PRODUCTION_CUTOVER_CREDENTIALS_SQL_FAILED');}
    state.items[s.id]={status:'PASSWORD_SET',attempts,passwordSetAt:p.now().toISOString()};writeState(p.root,state);
    value=s.lane==='receiver'?receiverUri(s.role,password,host,target):password;
    const pre=lookup(await p.vercel.metadata(s.project),s.key);
    if(pre.length!==1||typeof pre[0]!.updatedAt!=='number')throw fail('PRODUCTION_CUTOVER_CREDENTIALS_SINK_SHAPE');
    const receipt=await p.vercel.upsertSensitive(s.project,s.key,value);
    const afterRows=await p.vercel.metadata(s.project);
    if(!sinkWrittenAfter(afterRows,s.key,pre[0]!.updatedAt as number,receipt))throw fail('PRODUCTION_CUTOVER_CREDENTIALS_SINK_READBACK_FAILED');
    const sinkUpdatedAt=lookup(afterRows,s.key)[0]!.updatedAt as number;
    // Stability: nobody else touched the sink between our write and the read-back (a second read must show the very same stamp).
    const again=lookup(await p.vercel.metadata(s.project),s.key);
    if(again.length!==1||again[0]!.updatedAt!==sinkUpdatedAt)throw fail('PRODUCTION_CUTOVER_CREDENTIALS_SINK_READBACK_FAILED');
    state.items[s.id]={status:'SINK_WRITTEN',attempts,sinkUpdatedAt,...(state.items[s.id]!.passwordSetAt?{passwordSetAt:state.items[s.id]!.passwordSetAt as string}:{}),sinkWrittenAt:p.now().toISOString()};writeState(p.root,state);
    issued.push(s.key);
   }finally{password='';value='';}
  }
  // Posture after: every issued role is still NOLOGIN.
  const after=(await owner.query<{rolname:string;rolcanlogin:boolean}>('SELECT rolname,rolcanlogin FROM pg_roles WHERE rolname=ANY($1)',[sinks.map(s=>s.role)])).rows;
  if(after.length!==sinks.length||after.some(r=>r.rolcanlogin))throw fail('PRODUCTION_CUTOVER_CREDENTIALS_LOGIN_STATE');
 }finally{await owner.end().catch(()=>undefined);}
 return {target,issued,skipped,total:sinks.length,rolesStillNologin:true,backupSinksTouched:0,valuesOutput:0};
 }finally{unlock();}
}

// ---------------------------------------------------------------- production adapters (child stdout is captured, never inherited; only fixed codes leave)
const NEON_BIN=join(homedir(),'.npm/_npx/978debf9b3a75271/node_modules/.bin/neon');
const NEON_GET=(target:string)=>[new RegExp(`^/projects/${T.project}$`),new RegExp(`^/projects/${T.project}/branches/${T.branch}$`),
 new RegExp(`^/projects/${T.project}/branches/${T.branch}/(databases/${target}|roles|endpoints)$`)];
export function neonReadPort(target:string,bin:string=NEON_BIN,env:NodeJS.ProcessEnv=process.env):NeonReadPort{
 const allowed=NEON_GET(target);
 return {get:path=>{
  if(typeof path!=='string'||!allowed.some(r=>r.test(path)))return Promise.reject(fail('PRODUCTION_CUTOVER_CREDENTIALS_NEON_PATH_REFUSED'));
  return new Promise((resolve,reject)=>execFile(bin,['api',path],{env,maxBuffer:1<<20,timeout:90_000,encoding:'utf8',windowsHide:true},(error,stdout)=>{
   if(error)return reject(fail('PRODUCTION_CUTOVER_CREDENTIALS_NEON_CALL_FAILED'));
   try{resolve(JSON.parse(stdout));}catch{reject(fail('PRODUCTION_CUTOVER_CREDENTIALS_NEON_RESPONSE_UNPARSEABLE'));}
  }));
 }};
}
/** Reads `GET /v9/projects/{id}` and keeps only whether a Git repository is linked, how many deploy hooks exist and whether an ignored-build command is set. */
export async function vercelPublicationPaths(project:string,exec:(file:string,args:string[])=>Promise<string>=(f,a)=>new Promise((resolve,reject)=>execFile(f,a,{maxBuffer:1<<22,timeout:90_000,encoding:'utf8',windowsHide:true},(e,out)=>e?reject(fail('PRODUCTION_CUTOVER_CREDENTIALS_VERCEL_CALL_FAILED')):resolve(String(out))))):Promise<PublicationPaths>{
 if(project!==MAIN_PROJECT&&project!==WEBHOOK_PROJECT)throw fail('PRODUCTION_CUTOVER_CREDENTIALS_SINK_REFUSED');
 const out=await exec('npx',['vercel','api',`/v9/projects/${project}`,'--raw']);
 let d:Record<string,unknown>;try{d=JSON.parse(out.slice(out.indexOf('{')));}catch{throw fail('PRODUCTION_CUTOVER_CREDENTIALS_VERCEL_CALL_FAILED');}
 const link=d.link as Record<string,unknown>|null|undefined;
 const hooks=link&&Array.isArray(link.deployHooks)?link.deployHooks.length:0;
 return {gitLinked:Boolean(link&&typeof link.type==='string'),deployHooks:hooks,ignoredBuildCommand:typeof d.commandForIgnoringBuildStep==='string'&&d.commandForIgnoringBuildStep.length>0};
}
/** Extracts only `created.updatedAt` (a number) from the upsert response; anything else yields no receipt. */
export function receiptFrom(out:string):UpsertReceipt{
 try{const j=JSON.parse(out.slice(out.indexOf('{'))) as {created?:{updatedAt?:unknown}|Array<{updatedAt?:unknown}>};
  const c=Array.isArray(j.created)?(j.created.length===1?j.created[0]:undefined):j.created;
  return c&&typeof c.updatedAt==='number'?{updatedAt:c.updatedAt}:undefined;}catch{return undefined;}
}
const VERCEL_BIN=join(homedir(),'.npm/_npx/69f9afb961c37556/node_modules/.bin/vercel');
export function vercelWritePort(sinks:Sink[],bin:string=VERCEL_BIN,env:NodeJS.ProcessEnv=process.env):VercelWritePort{
 const keys=new Map(sinks.map(s=>[s.project+'|'+s.key,s]));
 return {
  upsertSensitive:(project,key,value)=>new Promise<UpsertReceipt>((resolve,reject)=>{
   if(!keys.has(project+'|'+key))return reject(fail('PRODUCTION_CUTOVER_CREDENTIALS_SINK_REFUSED'));
   const child=spawn(bin,['api',`/v10/projects/${project}/env?upsert=true`,'-X','POST','--input','-','--scope','zao-food-map'],{env,stdio:['pipe','pipe','pipe'],windowsHide:true});
   // Only the server-stamped updatedAt of the created/updated variable is extracted from the response; the body is otherwise discarded and never forwarded.
   let out='';child.stdout.on('data',d=>{if(out.length<65536)out+=String(d);});child.stderr.on('data',()=>{});
   child.on('error',()=>reject(fail('PRODUCTION_CUTOVER_CREDENTIALS_VERCEL_CALL_FAILED')));
   child.on('close',code=>code===0?resolve(receiptFrom(out)):reject(fail('PRODUCTION_CUTOVER_CREDENTIALS_VERCEL_CALL_FAILED')));
   child.stdin.on('error',()=>{});
   child.stdin.end(JSON.stringify({key,value,type:'sensitive',target:['production']}));
  }),
  metadata:project=>collectVercelMetadata(project),
  publicationPaths:project=>vercelPublicationPaths(project),
 };
}

export function safeCode(e:unknown){const m=String((e as Error)?.message??'');return SAFE.test(m)?m:'PRODUCTION_CUTOVER_CREDENTIALS_FAILED';}
