// Production cutover RUNNER (scripts/production-cutover-run.ts) against disposable PostgreSQL with synthetic data only: all five commands, their guards, the state machine,
// the rollback boundary and secret hygiene. No Production, no Neon, no Vercel, no external party. The library (runCutover/copyData) is proved by production-cutover.ts.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {existsSync,mkdtempSync,readFileSync,renameSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Pool} from 'pg';
import {groupFixture} from '../group/fixture';
import {requestFor} from '../inventory/fixture';
import {trackPoolLifecycle} from '../../scripts/pool-lifecycle';
import {productionFoundationPlan,runFoundationPlan} from '../../scripts/production-bootstrap';
import {copyData,listTables,tableDigests,NOT_COPIED,readWrite,TARGET_ONLY_COLUMNS} from '../../scripts/production-cutover';
import {groupRoleNames} from '../../scripts/production-group-delta';
import {requirePre0065Recovery,requireRetainedSourceCopy} from '../../scripts/production-recovery-evidence-pre0065';
import {rewind0068} from '../fixtures/rewind-0068';
import {rewind0069} from '../fixtures/rewind-0069';
import {rewind0070} from '../fixtures/rewind-0070';
import {rewind0071} from '../fixtures/rewind-0071';
import {LIVE_FORWARD_MIGRATION_IDS} from '../../scripts/production-cutover';
import {applyForwardCommand,applyLiveForwardCommand,bootstrapTarget,copyAndSwitch,loginRoleNames,main,openProductionOwner,preflight,prewindowCheck,recover,recoverLiveForwardEvidence,rollback,verifyTarget,LIVE_FORWARD_EVIDENCE_FILE,LIVE_FORWARD_NOT_RECOVERED,PRODUCTION_SOURCE,PRODUCTION_TARGETS,productionPorts,type RunConfig,type RunPorts} from '../../scripts/production-cutover-run';
import {objectKeyForScheduledAt,type BackupPort,type BackupRun} from '../../scripts/production-cutover-backup-evidence';

const SRC='neondb',DST='neondb_next',OWNER='neondb_owner';
const SOURCE_ONLY={'public.rental_loan_items':['group_part_id','hold_id'],'public.wear_loans':['group_part_id','hold_id']};
// Seeding an older-schema (0064) source from the newer fixture knowingly drops the 0067 columns (they exist only on the target).
const DROP_ONLY={'public.group_quotes':['commission_jpy','billing'],'public.group_orders':['accommodation_name']};
// ... and cannot hold a notice type its older constraint does not know (the invoice notice of 0067).
const SKIP_ROWS={'public.group_notification_outbox':"event_type='GROUP_INVOICE_ISSUED'"};
let stage='setup',count=0;const closers:Array<()=>Promise<void>>=[];
async function check(name:string,fn:()=>Promise<void>){stage=name;await fn();count++;console.log('PASS '+name);}
const code=(re:RegExp)=>(e:unknown)=>{assert.match(String((e as Error).message),re);return true;};
const root=mkdtempSync(join(tmpdir(),'zao-cutover-run-')),emptyRoot=mkdtempSync(join(tmpdir(),'zao-cutover-run-empty-'));
const x=await groupFixture(20);
try{
 const superPassword=(x.db.pool.options as {password:string}).password,ownerPassword=randomBytes(18).toString('hex'),port=x.db.identity.dbPort;
 const connect=(user:string,password:string,database:string)=>{const p=new Pool({host:'127.0.0.1',port,user,password,database,max:4});p.on('error',()=>undefined);closers.push(trackPoolLifecycle(p));return p;};
 const superuser=connect(x.db.identity.user,superPassword,x.db.identity.database);
 await superuser.query('CREATE ROLE synthetic_neon_superuser NOLOGIN CREATEDB CREATEROLE BYPASSRLS');
 await superuser.query('GRANT pg_read_all_data,pg_write_all_data TO synthetic_neon_superuser WITH ADMIN OPTION');
 await superuser.query(`CREATE ROLE ${OWNER} LOGIN NOSUPERUSER CREATEDB CREATEROLE INHERIT PASSWORD '${ownerPassword}'`);
 await superuser.query(`GRANT synthetic_neon_superuser TO ${OWNER}`);
 await superuser.query(`CREATE DATABASE ${SRC} OWNER ${OWNER}`);
 const srcOwner=connect(OWNER,ownerPassword,SRC);

 // ---- synthetic Production-shaped source: registry 0001–0064 with bookings, a payment and groups at several stages
 stage='source fixture';
 const confirmed=await x.draft(undefined,requestFor('2035-03-03'),{reason:'SYNTHETIC cutover-run fixture'});await x.service.startPayment(confirmed.booking.id,randomUUID());
 const token=await x.entrance();
 await x.start(token,'SYNTHETIC draft group');await x.held(token,2,'SYNTHETIC held group');
 const heldB=await x.held(token,3,'SYNTHETIC confirmed group');
 await x.svc.confirm(x.admin,heldB.groupId,{requestKey:randomUUID(),expectedRevision:heldB.revision,fitAcknowledgedMemberIds:[]});
 const srcPlan=await productionFoundationPlan(SRC);
 await runFoundationPlan(srcOwner,{...srcPlan,bootstrap:{...srcPlan.bootstrap,entries:srcPlan.bootstrap.entries.slice(0,64)}});
 {const c=await srcOwner.connect();try{await c.query('BEGIN');await copyData(x.db.pool,c,{ignoreSourceOnly:SOURCE_ONLY,dropSourceOnly:DROP_ONLY,skipRows:SKIP_ROWS});await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
 const manager=srcPlan.roles.managerRole,operations=groupRoleNames(SRC).operations;
 {const c=await srcOwner.connect();try{await c.query(`SET ROLE ${manager}`);await c.query(`ALTER ROLE ${operations} LOGIN PASSWORD '${ownerPassword}'`);await c.query('RESET ROLE');}finally{c.release();}}
 const tables=(await listTables(srcOwner)).filter(t=>!(NOT_COPIED as readonly string[]).includes(t));
 const sourceBefore=await tableDigests(srcOwner,tables);
 const appPool=()=>{const p=new Pool({host:'127.0.0.1',port,user:operations,password:ownerPassword,database:SRC,max:1});p.on('error',()=>undefined);return p;};

 // The synthetic source never ran the 0059–0063 delta installers nor installed the group role, which Production's source did: those differences are explained here, nothing else.
 const FIXTURE_ONLY_GRANTS=(l:string)=>l.includes('@db@_group')||/\|public\.(staff_order_drafts|rental_terms_|customer_|coupon_|store_sales_|staff_notification)|^function\|(coupon_|customer_|staff_|store_sales_)|^relation\|public\.(rental_terms_acceptances|group_number_seq)\|neondb_owner/.test(l);
 const config=(over:Partial<RunConfig>={}):RunConfig=>({source:SRC,target:DST,owner:OWNER,allowedTargets:[DST],root,fenceWaitMs:800,activate:false,requirePrewindow:false,requireBindings:false,...over});
 let opened=0,released=0;
 const ports=(over:Partial<RunConfig>={},rootOverride?:string):RunPorts=>({config:config({...over,...(rootOverride?{root:rootOverride}:{})}),release:()=>{released++;return 'a'.repeat(40);},now:()=>new Date(),aclAllowed:FIXTURE_ONLY_GRANTS,aclPlatformExpected:false,
  openOwner:async database=>{opened++;const pool=new Pool({host:'127.0.0.1',port,user:OWNER,password:ownerPassword,database,max:4});pool.on('error',()=>undefined);return{pool,close:async()=>{await pool.end().catch(()=>undefined);}};}});
 const state=()=>JSON.parse(readFileSync(join(root,'.local/evidence/production-cutover/state.json'),'utf8')) as {phase:string;activation?:string;sourceLoginRoles:string[];dormantAdminRole?:string;switchManifest?:{targetRuntimeRoles:string[];database:string}};
 const roleLogin=async(role:string)=>(await superuser.query('SELECT rolcanlogin FROM pg_roles WHERE rolname=$1',[role])).rows[0]?.rolcanlogin as boolean|undefined;
 const dbSetting=async(db:string)=>((await superuser.query('SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_database d ON d.oid=s.setdatabase WHERE d.datname=$1 AND s.setrole=0',[db])).rows[0]?.setconfig??[]) as string[];

 await check('fixed targets: the Production constants name exactly the source and two replaceable targets, and the target is never the source',async()=>{
  assert.equal(PRODUCTION_SOURCE,'neondb');assert.deepEqual([...PRODUCTION_TARGETS],['neondb_v65','neondb_v65b']);
  const p=productionPorts('/nonexistent');assert.equal(p.config.target,PRODUCTION_TARGETS[0]);assert.ok(!PRODUCTION_TARGETS.includes(PRODUCTION_SOURCE as never));
 });

 await check('guards: wrong target, target equal to the source, unknown command and extra argument are refused before any database connection',async()=>{
  const before=opened;
  await assert.rejects(preflight(ports({target:'neondb_other'})),code(/PRODUCTION_CUTOVER_TARGET_REFUSED/));
  await assert.rejects(preflight(ports({target:SRC,allowedTargets:[SRC]})),code(/PRODUCTION_CUTOVER_TARGET_REFUSED/));
  await assert.rejects(preflight(ports({target:'zr_0123456789ab',allowedTargets:['zr_0123456789ab']})),code(/PRODUCTION_TARGET_INVALID/));
  await assert.rejects(main(['nope'],ports()),code(/PRODUCTION_CUTOVER_ARGUMENTS_REJECTED/));
  await assert.rejects(main(['preflight','--target','x'],ports()),code(/PRODUCTION_CUTOVER_ARGUMENTS_REJECTED/));
  assert.equal(opened,before,'no connection was opened');
  await assert.rejects(bootstrapTarget(ports()),code(/PRODUCTION_PRE0065_RECOVERY_REQUIRED|PRODUCTION_INSTALL_PRE0065_RECOVERY_REQUIRED/),'no recovery evidence yet');
  await assert.rejects(copyAndSwitch(ports()),code(/PRODUCTION_INSTALL_PRE0065_RECOVERY_REQUIRED/));
  assert.equal(opened,before);
 });

 await check('preflight is READ ONLY: it measures the source, never touches it, records a retained-source recovery base and refuses nothing it can measure',async()=>{
  const logins=await roleLogin(operations);
  const app=appPool();await app.query('SELECT 1');
  let rec:Awaited<ReturnType<typeof preflight>>|undefined;
  try{
   const r=await preflight(ports());rec=r;
   assert.equal(r.status,'CUTOVER_PREFLIGHT_OK');assert.equal(r.registry,64);assert.equal(r.ownerCreatedb,true);assert.equal(r.canSetManager,true);assert.equal(r.ownerCanTerminateRuntimeSessions,false);
   assert.equal(r.targetExists,false);assert.equal(r.runtimeLoginRoles,1);assert.ok(r.runtimeSessions>=1);assert.ok(r.rows>0&&r.tables>0);
   assert.deepEqual(r.inFlight,{reconciliationLeases:0,bookingDeliveries:0,staffDeliveries:0,groupDeliveries:0,executorTransientRows:0});
   assert.match(r.note,/Owner must stop the application first/);
  }finally{await app.end().catch(()=>undefined);}
  assert.equal(await roleLogin(operations),logins,'runtime role LOGIN untouched');
  assert.equal((await dbSetting(SRC)).includes('default_transaction_read_only=on'),false,'source not fenced');
  assert.deepEqual(await tableDigests(srcOwner,tables),sourceBefore,'source rows untouched');
  assert.equal(requireRetainedSourceCopy(root).kind,'RETAINED_SOURCE_COPY');assert.equal(requireRetainedSourceCopy(root).independent,false);
  assert.throws(()=>requirePre0065Recovery(root),/PRE0065_RECOVERY_REQUIRED/,'the retained source copy is NOT an independent backup/restore evidence and never passes as one');
  assert.equal(rec!.recovery,'RETAINED_SOURCE_COPY');assert.equal(rec!.independentBackupEvidence,'ABSENT');
  assert.equal(state().phase,'PREFLIGHT_OK');assert.equal(statSync(join(root,'.local/evidence/production-cutover/state.json')).mode&0o777,0o600);
  const text=readFileSync(join(root,'.local/evidence/production-cutover/state.json'),'utf8')+readFileSync(join(root,'.local/evidence/production-cutover/retained-source-copy.json'),'utf8');
  assert.ok(!text.includes(ownerPassword)&&!/postgres(ql)?:\/\//.test(text),'no secret or URI in any evidence file');
 });

 await check('bootstrap-target: creates the NEW database, builds 0001–0065 with the proven bootstrap, installs the group role and 0059–0063 grants, keeps it read-only; a re-run is refused',async()=>{
  const r=await bootstrapTarget(ports());
  assert.equal(r.status,'CUTOVER_TARGET_BOOTSTRAPPED');assert.equal(r.registry,65);assert.equal(r.readOnlyUntilVerified,true);
  assert.equal(state().phase,'TARGET_BOOTSTRAPPED');
  assert.ok((await dbSetting(DST)).includes('default_transaction_read_only=on'));
  assert.equal(await roleLogin(DST+'_group'),false);assert.equal(await roleLogin(DST+'_operations'),false,'target runtime roles stay NOLOGIN');
  {const boot=(await superuser.query("SELECT rolname,rolcanlogin,rolinherit,rolcreaterole FROM pg_roles WHERE rolname LIKE 'zao\\_boot\\_%'")).rows;
   assert.equal(boot.length,1,'exactly one creator role is retained: the dormant migration administrator');assert.equal(boot[0].rolcanlogin,false);assert.equal(boot[0].rolinherit,false);assert.equal(boot[0].rolcreaterole,true);
   assert.equal(r.migrationAdmin,'DORMANT_NOLOGIN_RETAINED');assert.equal(state().dormantAdminRole,boot[0].rolname);}
  await assert.rejects(bootstrapTarget(ports()),code(/PRODUCTION_CUTOVER_PREFLIGHT_REQUIRED/),'second bootstrap refused');
  const s=await srcOwner.query('SELECT count(*)::int n FROM public.foundation_migrations');assert.equal(s.rows[0].n,64,'source registry untouched');
  // the owner-only forward migrations (0066 to 0071) bring the bootstrapped target to the full plan; idempotent, never touches the source
  assert.equal((await connect(OWNER,ownerPassword,DST).query('SELECT count(*)::int n FROM public.foundation_migrations')).rows[0].n,65);
  const f=await applyForwardCommand(ports());assert.equal(f.status,'CUTOVER_TARGET_FORWARD_APPLIED');assert.deepEqual(f.applied,['0066','0067','0068','0069','0070','0071']);assert.equal(f.registry,71);assert.equal(f.executorOwnedChanged,0);
  const f2=await applyForwardCommand(ports());assert.deepEqual(f2.applied,[]);assert.equal((await srcOwner.query('SELECT count(*)::int n FROM public.foundation_migrations')).rows[0].n,64);
  assert.equal(state().phase,'TARGET_BOOTSTRAPPED');
 });

 await check('verify-target before the window: structure proof only (the source is still writable), rows not yet compared',async()=>{
  const r=await verifyTarget(ports());
  assert.equal(r.status,'CUTOVER_TARGET_STRUCTURE_ONLY_PASS','a structural pass is never reported as a full pass');assert.equal(r.fullMatch,false);assert.equal(r.mode,'STRUCTURAL_ONLY_TARGET_IN_USE');
  assert.equal(r.migrationAdminDormant,true);assert.equal(r.strayCreatorRoles,0);assert.equal(r.acl.unexpectedDifferences,0);
  assert.equal(r.rowsIdenticalToSource,null);assert.equal(r.custodyLinkNative,true);assert.equal(r.executorMembers,0);assert.equal(r.fkOrphans,0);assert.equal(r.triggersNotEnabled,0);assert.equal(r.executorOwnedDefiners,3);
 });

 await check('a running application session that cannot be terminated aborts the window: rolled back, source unfenced, target untouched, phase unchanged',async()=>{
  const app=appPool();await app.query('SELECT 1');
  try{
   await assert.rejects(copyAndSwitch(ports()),(e:{message:string;rolledBack?:boolean;stage?:string})=>{assert.match(e.message,/PRODUCTION_CUTOVER_CUTOVER_FENCE_SESSIONS_REMAIN|PRODUCTION_CUTOVER_FENCE_SESSIONS_REMAIN/);assert.equal(e.rolledBack,true);assert.equal(e.stage,'fence');return true;});
  }finally{await app.end().catch(()=>undefined);}
  assert.equal(await roleLogin(operations),true,'runtime role LOGIN restored');
  assert.equal((await dbSetting(SRC)).includes('default_transaction_read_only=on'),false);
  assert.equal(Number((await superuser.query('SELECT count(*)::int n FROM public.group_orders')).rows[0].n)>=0,true);
  assert.equal(Number((await (await connect(OWNER,ownerPassword,DST)).query('SELECT count(*)::int n FROM public.group_orders')).rows[0].n),0,'target untouched');
  assert.equal(state().phase,'TARGET_BOOTSTRAPPED');
 });

 // ASSUMPTION (unproven on real Neon): the owner may terminate runtime-role sessions. Granted locally to prove the termination path.
 await superuser.query(`GRANT pg_signal_backend TO ${OWNER}`);

 let switchRoles:string[]=[];
 await check('copy-and-switch: fence, copy, reconcile, enable writes — and STOP with the application still unable to reach the target; the Owner switch is not performed',async()=>{
  const app=appPool();await app.query('SELECT 1');
  let r:Awaited<ReturnType<typeof copyAndSwitch>>;
  try{r=await copyAndSwitch(ports());}finally{await app.end().catch(()=>undefined);}
  assert.equal(r.status,'CUTOVER_COPIED_AWAITING_OWNER');assert.equal(r.chainValid,true);assert.equal(r.sourceFenced,true);assert.equal(r.targetRuntimeLogin,false,'activate:false stops with the target roles still NOLOGIN');assert.equal(r.activationBoundary,'RECORDED_FORWARD_FIX_ONLY');assert.equal(state().activation,'STARTED');
  assert.deepEqual(r.steps,['preflight','fence','copy','reconcile','enable-writes','switch','post-switch']);
  assert.ok(r.rows>0);assert.equal(state().phase,'COPIED_AWAITING_OWNER');
  assert.equal(await roleLogin(operations),false,'source runtime role fenced');assert.ok((await dbSetting(SRC)).includes('default_transaction_read_only=on'));
  assert.equal((await dbSetting(DST)).includes('default_transaction_read_only=on'),false,'target writable once verified');
  switchRoles=r.switchManifest.targetRuntimeRoles;
  assert.ok(switchRoles.length>=17&&switchRoles.every(n=>n.startsWith(DST+'_')&&!n.endsWith('_backup')),'target role names carry the new prefix and exclude the backup role');
  assert.equal(r.switchManifest.database,DST);assert.equal(r.switchManifest.rolePrefixFrom,SRC+'_');assert.equal(r.switchManifest.rolePrefixTo,DST+'_');
  for(const role of switchRoles)assert.equal(await roleLogin(role),false,role+' NOLOGIN');
  const text=JSON.stringify(r);assert.ok(!text.includes(ownerPassword)&&!/synthetic|@/.test(text.replace(/synthetic_neon_superuser/g,'')),'report carries no secret or row content');
  await assert.rejects(copyAndSwitch(ports()),code(/PRODUCTION_CUTOVER_PHASE_REFUSED_COPIED_AWAITING_OWNER/),'a finished window is never re-run');
  await assert.rejects(preflight(ports()),code(/PRODUCTION_CUTOVER_PHASE_REFUSED_COPIED_AWAITING_OWNER/));
  await assert.rejects(bootstrapTarget(ports()),code(/PRODUCTION_CUTOVER_PREFLIGHT_REQUIRED/));
 });

 await check('verify-target after the window: full row identity with the fenced source, structure unchanged, sequences and foreign keys proven',async()=>{
  const r=await verifyTarget(ports());
  assert.equal(r.status,'CUTOVER_TARGET_FULLY_VERIFIED');assert.equal(r.fullMatch,true);assert.equal(r.mode,'FULL_PRE_SWITCH');assert.equal(r.rowsIdenticalToSource,true);assert.equal(r.schemaUnchanged,true);assert.equal(r.sourceRuntimeLoginRoles,0);assert.deepEqual(r.runtimeLoginRoles,[]);
  const t=await tableDigests(await connect(OWNER,ownerPassword,DST),tables,TARGET_ONLY_COLUMNS);
  for(const name of tables)assert.deepEqual(t[name],sourceBefore[name],name);
 });

 await check('after the activation boundary rollback is refused EVEN THOUGH the application never used the target and the data equal the source (the boundary, not the data, decides)',async()=>{
  await assert.rejects(rollback(ports()),code(/PRODUCTION_CUTOVER_ROLLBACK_REFUSED_ACTIVATION_STARTED/));
  assert.equal(await roleLogin(operations),false,'the source stays fenced');assert.ok((await dbSetting(SRC)).includes('default_transaction_read_only=on'));
  assert.equal((await dbSetting(DST)).includes('default_transaction_read_only=on'),false);assert.equal(state().phase,'COPIED_AWAITING_OWNER');
  assert.deepEqual(await tableDigests(srcOwner,tables),sourceBefore,'the source is exactly what it was');
 });

 await check('once any target runtime role can log in, rollback is refused (forward fix only: never two writers) and verify-target falls back to the structural proof',async()=>{
  await superuser.query(`ALTER ROLE ${DST}_operations LOGIN`);
  await assert.rejects(rollback(ports()),code(/PRODUCTION_CUTOVER_ROLLBACK_REFUSED_ACTIVATION_STARTED/));
  assert.equal(await roleLogin(operations),false,'source stays fenced');assert.equal(state().phase,'COPIED_AWAITING_OWNER');
  const v=await verifyTarget(ports());assert.equal(v.status,'CUTOVER_TARGET_STRUCTURE_ONLY_PASS');assert.equal(v.mode,'STRUCTURAL_ONLY_TARGET_IN_USE');assert.equal(v.rowsIdenticalToSource,null);assert.deepEqual(v.runtimeLoginRoles,[DST+'_operations']);
  await superuser.query(`ALTER ROLE ${DST}_operations NOLOGIN`);
 });

 await check('apply-live-forward: on the target already in use, the allow-listed 0068 to 0071 (owner-only function replacements / additions, one nullable column) are applied in one transaction, idempotently, with schema/registry/ACL intact',async()=>{
  assert.deepEqual([...LIVE_FORWARD_MIGRATION_IDS],['0068','0069','0070','0071']);
  const owner=await connect(OWNER,ownerPassword,DST);
  const fn=async()=>String((await owner.query("SELECT pg_get_functiondef('public.group_consistency'::regproc) d")).rows[0].d);
  const regN=async()=>Number((await owner.query('SELECT count(*)::int n FROM public.foundation_migrations')).rows[0].n);
  assert.ok((await fn()).includes('provisional_capacity_claims'),'the target carries the 0068 body');
  await rewind0068(owner);                                   // emulate the live Production target: registry 0001–0067, 0066 body
  assert.equal(await regN(),67);assert.ok(!(await fn()).includes('provisional_capacity_claims'));
  const aclBefore=(await owner.query("SELECT count(*)::int n FROM information_schema.routine_privileges WHERE routine_name='group_consistency'")).rows[0].n;
  const r=await applyLiveForwardCommand(ports());
  assert.equal(r.status,'CUTOVER_TARGET_LIVE_FORWARD_APPLIED');assert.deepEqual(r.applied,['0068','0069','0070','0071']);assert.equal(r.registry,71);assert.equal(r.dataChanged,false);assert.equal(r.rolesChanged,false);
  assert.equal(await regN(),71);assert.ok((await fn()).includes('provisional_capacity_claims'));
  assert.equal((await owner.query("SELECT count(*)::int n FROM information_schema.routine_privileges WHERE routine_name='group_consistency'")).rows[0].n,aclBefore,'no privilege line moves');
  const again=await applyLiveForwardCommand(ports());assert.deepEqual(again.applied,[]);assert.equal(again.registry,71);
  // the production target today is registry 70 (0070 applied): only 0071 is missing (one nullable column group_orders.accommodation_name); it applies alone, with existing rows kept NULL
  const col=async()=>(await owner.query("SELECT is_nullable n,column_default d FROM information_schema.columns WHERE table_schema='public' AND table_name='group_orders' AND column_name='accommodation_name'")).rows[0] as {n:string;d:string|null}|undefined;
  const relacl=async()=>String((await owner.query("SELECT coalesce(relacl::text,'') a FROM pg_class WHERE oid='public.group_orders'::regclass")).rows[0].a);
  assert.deepEqual(await col(),{n:'YES',d:null},'the target carries the 0071 column: nullable, no default');
  const acl71=await relacl();
  await rewind0071(owner);assert.equal(await regN(),70);assert.equal(await col(),undefined);
  const r71=await applyLiveForwardCommand(ports());assert.deepEqual(r71.applied,['0071']);assert.equal(r71.registry,71);assert.equal(r71.dataChanged,false);assert.equal(r71.rolesChanged,false);
  assert.deepEqual(await col(),{n:'YES',d:null});assert.equal(await relacl(),acl71,'0071 moves no privilege (table-level grants cover the new column)');
  // a live target at registry 69 gets 0070 and 0071 together
  const has=async()=>Number((await owner.query("SELECT count(*)::int n FROM pg_proc WHERE proname IN ('pole_pool_adjust','pole_group_out','pole_booking_out')")).rows[0].n);
  assert.equal(await has(),3,'the target carries the 0070 functions');
  await rewind0070(owner);assert.equal(await regN(),69);assert.equal(await has(),0);assert.equal(await col(),undefined);
  const r70=await applyLiveForwardCommand(ports());assert.deepEqual(r70.applied,['0070','0071']);assert.equal(r70.registry,71);assert.equal(r70.dataChanged,false);assert.equal(r70.rolesChanged,false);assert.equal(await has(),3);
  // a live target that is still at 0068 gets 0069, 0070 and 0071 together
  await rewind0070(owner);await rewind0069(owner);assert.equal(await regN(),68);
  const r6970=await applyLiveForwardCommand(ports());assert.deepEqual(r6970.applied,['0069','0070','0071']);assert.equal(r6970.registry,71);assert.equal(await has(),3);
  const v=await verifyTarget(ports());assert.ok(['CUTOVER_TARGET_FULLY_VERIFIED','CUTOVER_TARGET_STRUCTURE_ONLY_PASS'].includes(v.status),'verify-target stays green after the live forward migration');assert.equal(v.schemaUnchanged,true);
  await owner.end();
 });

 // ---- a NEW operator machine without the cutover state (Issue #47, TD #7406630610): the live-forward evidence is re-measured from the databases, never copied or hand-written
 {
  const dir=join(root,'.local/evidence/production-cutover'),statePath=join(dir,'state.json'),evPath=join(dir,LIVE_FORWARD_EVIDENCE_FILE),stateKept=join(root,'state.json.kept');
  const owner=connect(OWNER,ownerPassword,DST);
  const sha=(n:string)=>n.repeat(64).slice(0,64);
  // a fresh scheduled backup that started after the activation boundary; its object reads back with the logged ciphertext hash
  const backup=(over:Partial<BackupRun>={},readback:(k:string)=>Promise<string|null>=async()=>sha('c')):BackupPort=>{
   const done=Date.now()-200,started=done-300,generatedAt=new Date(started-1000).toISOString();
   const run:BackupRun={id:4242,createdAt:new Date(started).toISOString(),headSha:'b'.repeat(40),event:'schedule',stepConclusion:'success',stepStartedAt:new Date(started).toISOString(),stepCompletedAt:new Date(done).toISOString(),jobId:7,
    result:{key:objectKeyForScheduledAt(generatedAt)!,sha256:sha('a'),ciphertextSha256:sha('c'),bytes:1024,generatedAt},...over};
   return{runs:async()=>[run],migrationCommittedAt:async()=>new Date('2026-01-01T00:00:00.000Z'),objectSha256:readback};
  };
  const live=(over:Partial<RunConfig>={},port:BackupPort|null=backup()):RunPorts=>({...ports(over),...(port?{backup:port}:{})});
  const comment=async(db:string)=>(await superuser.query("SELECT shobj_description(oid,'pg_database') c FROM pg_database WHERE datname=$1",[db])).rows[0].c as string|null;
  const setComment=async(db:string,v:string|null)=>superuser.query(v===null?`COMMENT ON DATABASE ${db} IS NULL`:`COMMENT ON DATABASE ${db} IS '${v.replace(/'/g,"''")}'`);
  const regN=async()=>Number((await owner.query('SELECT count(*)::int n FROM public.foundation_migrations')).rows[0].n);
  const col=async()=>Number((await owner.query("SELECT count(*)::int n FROM information_schema.columns WHERE table_name='group_orders' AND column_name='accommodation_name'")).rows[0].n);
  const evidence=()=>JSON.parse(readFileSync(evPath,'utf8')) as {targetRegistry:number;targetSchemaStateSha256:string;activationMarker:string;recordedAt:string;updatedAt:string;notRecovered:string[]};
  const refused=async(p:Promise<unknown>,re:RegExp,label:string)=>{await assert.rejects(p,code(re),label);assert.equal(existsSync(evPath),false,label+': nothing recorded');};
  const marker=(await comment(DST))!.slice('zao-cutover-activation:'.length);assert.match(marker,/^STARTED:/);
  const liveLogins=[...loginRoleNames(DST),DST+'_backup'];

  await check('recover-live-forward-evidence keeps an existing cutover state as it is (nothing written, nothing re-measured)',async()=>{
   const r=await recoverLiveForwardEvidence(live());assert.equal(r.status,'CUTOVER_LIVE_FORWARD_STATE_PRESENT');assert.equal(r.written,false);assert.equal(existsSync(evPath),false);
  });

  // the machine change: no state.json here; the target is the live database (credentialed runtime roles + backup can log in), registry 0001–0070 as in Production today
  renameSync(statePath,stateKept);
  for(const r of liveLogins)await superuser.query(`ALTER ROLE ${r} LOGIN`);
  await rewind0071(owner);assert.equal(await regN(),70);

  await check('without a state, apply-live-forward and verify-target still refuse until the evidence is recorded (a missing file alone never admits anything)',async()=>{
   await assert.rejects(applyLiveForwardCommand(live()),code(/PRODUCTION_CUTOVER_PHASE_REFUSED_NONE/));
   await assert.rejects(verifyTarget(live()),code(/PRODUCTION_CUTOVER_PHASE_REFUSED_NONE/));
  });

  await check('recovery refuses every fact that does not hold: marker absent/invalid/future, source marker, source writable or LOGIN, target LOGIN set, registry checksum, privileges, lock, recovery point',async()=>{
   await refused(recoverLiveForwardEvidence(live({},null)),/PRODUCTION_CUTOVER_RECOVERY_POINT_PORT_MISSING/,'no backup port');
   await setComment(DST,null);await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_ACTIVATION_NOT_RECORDED/,'marker absent');
   await setComment(DST,'zao-cutover-activation:STARTED:yesterday');await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_ACTIVATION_MARKER_INVALID/,'marker corrupt');
   await setComment(DST,'zao-cutover-activation:STARTED:2099-01-01T00:00:00.000Z');await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_ACTIVATION_MARKER_INVALID/,'marker in the future');
   await setComment(DST,'zao-cutover-activation:'+marker);
   await setComment(SRC,'zao-cutover-activation:'+marker);await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_SOURCE_ACTIVATION_MARKER_PRESENT/,'source marker');await setComment(SRC,null);
   await superuser.query(`ALTER DATABASE ${SRC} SET default_transaction_read_only=off`);await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_SOURCE_NOT_READ_ONLY/,'source writable');await superuser.query(`ALTER DATABASE ${SRC} SET default_transaction_read_only=on`);
   await superuser.query(`ALTER ROLE ${operations} LOGIN`);await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_SOURCE_RUNTIME_LOGIN/,'source runtime LOGIN');await superuser.query(`ALTER ROLE ${operations} NOLOGIN`);
   await superuser.query(`ALTER ROLE ${SRC}_backup LOGIN`);await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_SOURCE_BACKUP_LOGIN/,'the source backup role can still log in');await superuser.query(`ALTER ROLE ${SRC}_backup NOLOGIN`);
   await superuser.query(`ALTER ROLE ${DST}_operations NOLOGIN`);await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_TARGET_LOGIN_SET_UNEXPECTED/,'a runtime role missing');await superuser.query(`ALTER ROLE ${DST}_operations LOGIN`);
   await superuser.query(`ALTER ROLE ${DST}_pay_diagnostic LOGIN`);await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_TARGET_LOGIN_SET_UNEXPECTED/,'diagnostic can log in');await superuser.query(`ALTER ROLE ${DST}_pay_diagnostic NOLOGIN`);
   await superuser.query(`ALTER DATABASE ${DST} SET default_transaction_read_only=on`);await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_TARGET_READ_ONLY/,'target read-only');await superuser.query(`ALTER DATABASE ${DST} RESET default_transaction_read_only`);
   {const t=connect(x.db.identity.user,superPassword,DST);const old=(await t.query("SELECT checksum FROM public.foundation_migrations WHERE id='0050'")).rows[0].checksum as string;
    await t.query("UPDATE public.foundation_migrations SET checksum=$1 WHERE id='0050'",[sha('d')]);await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_REGISTRY_UNEXPECTED_70_71/,'registry checksum drift');
    await t.query("UPDATE public.foundation_migrations SET checksum=$1 WHERE id='0050'",[old]);
    await t.query('GRANT SELECT ON public.group_orders TO PUBLIC');await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_ACL_UNEXPECTED/,'unexplained privilege');await t.query('REVOKE SELECT ON public.group_orders FROM PUBLIC');}
   {const holder=await owner.connect();try{await holder.query('SELECT pg_advisory_lock(71820402)');await refused(recoverLiveForwardEvidence(live()),/PRODUCTION_CUTOVER_LOCKED_DB/,'another operator holds the lock');}finally{await holder.query('SELECT pg_advisory_unlock(71820402)');holder.release();}}
   await refused(recoverLiveForwardEvidence(live({},backup({stepConclusion:'failure'}))),/PRODUCTION_CUTOVER_RECOVERY_POINT_NO_SUCCESSFUL_RUN/,'no successful backup');
   await refused(recoverLiveForwardEvidence(live({},backup({stepCompletedAt:new Date(Date.now()-3*3600_000).toISOString(),stepStartedAt:new Date(Date.now()-3*3600_000-300).toISOString()}))),/PRODUCTION_CUTOVER_RECOVERY_POINT_BACKUP_RUN_NOT_FRESH/,'stale backup');
   await refused(recoverLiveForwardEvidence(live({},backup({},async()=>sha('e')))),/PRODUCTION_CUTOVER_RECOVERY_POINT_HASH_MISMATCH/,'object hash mismatch');
   await refused(recoverLiveForwardEvidence(live({},backup({},async()=>null))),/PRODUCTION_CUTOVER_RECOVERY_POINT_READBACK_UNAVAILABLE/,'object cannot be read');
   {const at=Date.parse(marker.slice('STARTED:'.length)),started=at-60_000,done=Date.now()-100;   // started before the boundary: it cannot hold the live target
    await refused(recoverLiveForwardEvidence(live({},backup({stepStartedAt:new Date(started).toISOString(),stepCompletedAt:new Date(done).toISOString(),result:{key:objectKeyForScheduledAt(new Date(started-1000).toISOString())!,sha256:sha('a'),ciphertextSha256:sha('c'),bytes:1024,generatedAt:new Date(started-1000).toISOString()}}))),/PRODUCTION_CUTOVER_RECOVERY_POINT_PREDATES_ACTIVATION/,'pre-activation backup');}
   assert.equal(await regN(),70,'nothing applied by any refusal');
  });

  await check('recovery records the measured facts only: own versioned file (0600, atomic), nothing invented, no secret; a second run re-measures and keeps it unchanged',async()=>{
   const r=await recoverLiveForwardEvidence(live()) as {status:string;written:boolean;targetRegistry:number;targetLoginRoles:number;notRecovered:string[];doesNotProve:string[]};
   assert.equal(r.status,'CUTOVER_LIVE_FORWARD_EVIDENCE_RECORDED');assert.equal(r.written,true);assert.equal(r.targetRegistry,70);assert.equal(r.targetLoginRoles,liveLogins.length);
   assert.deepEqual(r.notRecovered,[...LIVE_FORWARD_NOT_RECOVERED]);assert.ok(r.doesNotProve.some(d=>/service connections/.test(d)));
   assert.equal(statSync(evPath).mode&0o777,0o600);assert.equal(existsSync(statePath),false,'never a cutover state');assert.equal(existsSync(evPath+'.tmp'),false);
   const e=evidence(),text=readFileSync(evPath,'utf8');
   assert.equal(e.targetRegistry,70);assert.equal(e.activationMarker,marker);assert.deepEqual(e.notRecovered,[...LIVE_FORWARD_NOT_RECOVERED]);
   {const keys=Object.keys(JSON.parse(text));for(const k of ['phase','activation','sourceFence','sourceDigestSha256','sourceRows','prewindow','switchManifest','audit','writes'])assert.ok(!keys.includes(k),'no cutover history is invented: '+k);
    assert.ok(!text.includes('ACTIVATED'),'never an ACTIVATED claim');}
   assert.ok(!text.includes(ownerPassword)&&!/postgres(ql)?:\/\//.test(text));
   const again=await recoverLiveForwardEvidence(live());assert.equal(again.status,'CUTOVER_LIVE_FORWARD_EVIDENCE_PRESENT_VERIFIED');assert.equal(again.written,false);assert.equal(readFileSync(evPath,'utf8'),text,'kept, never overwritten');
  });

  await check('the live-forward evidence is never permission to unfence, re-switch, roll back, copy, rebuild or re-run the window: every other command is refused before any connection',async()=>{
   const before=opened;
   for(const run of [()=>preflight(live()),()=>bootstrapTarget(live()),()=>applyForwardCommand(live()),()=>prewindowCheck(live()),()=>copyAndSwitch(live()),()=>rollback(live()),()=>recover(live()),
    ()=>main(['preflight'],live()),()=>main(['rollback'],live()),()=>main(['copy-and-switch'],live()),()=>main(['install-target-grants'],live())])await assert.rejects(run(),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_ONLY_REFUSED/));
   assert.equal(opened,before,'no database connection opened');
   assert.ok((await dbSetting(SRC)).includes('default_transaction_read_only=on'));assert.equal(await roleLogin(operations),false,'the source stays fenced');
  });

  await check('a malformed, other-target or contradicting evidence is refused (fail closed), and a schema change after the record stops the apply',async()=>{
   const good=readFileSync(evPath,'utf8');
   writeFileSync(evPath,'{"version":"x"}',{mode:0o600});await assert.rejects(applyLiveForwardCommand(live()),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_EVIDENCE_INVALID/));
   writeFileSync(evPath,JSON.stringify({...JSON.parse(good),activationAt:'extra'}),{mode:0o600});await assert.rejects(applyLiveForwardCommand(live()),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_EVIDENCE_INVALID/),'unknown key');
   writeFileSync(evPath,good,{mode:0o600});
   await assert.rejects(applyLiveForwardCommand(live({target:'neondb_v65b',allowedTargets:['neondb_v65b']})),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_EVIDENCE_INVALID/),'another target');
   writeFileSync(evPath,JSON.stringify({...JSON.parse(good),activationMarker:'STARTED:2026-01-01T00:00:00.000Z'}),{mode:0o600});
   await assert.rejects(applyLiveForwardCommand(live()),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_EVIDENCE_CONTRADICTED/));
   writeFileSync(evPath,good,{mode:0o600});
   await owner.query('CREATE TABLE public.zz_drift(id int)');
   try{await assert.rejects(applyLiveForwardCommand(live()),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_SCHEMA_CHANGED/));}finally{await owner.query('DROP TABLE public.zz_drift');}
   assert.equal(await regN(),70);assert.equal(readFileSync(evPath,'utf8'),good);
   // a cutover state next to the evidence is a contradiction: refused, never resolved in favour of either
   writeFileSync(statePath,readFileSync(stateKept));
   try{for(const run of [()=>applyLiveForwardCommand(live()),()=>verifyTarget(live()),()=>recoverLiveForwardEvidence(live())])await assert.rejects(run(),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_STATE_CONFLICT/));}
   finally{rmSync(statePath);}
   // a symlink is never evidence, and a dangling one still keeps every other command refused
   renameSync(evPath,evPath+'.real');symlinkSync(join(root,'nowhere.json'),evPath);
   try{await assert.rejects(applyLiveForwardCommand(live()),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_EVIDENCE_INVALID/));await assert.rejects(preflight(live()),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_ONLY_REFUSED/));}
   finally{rmSync(evPath);renameSync(evPath+'.real',evPath);}
  });

  await check('a failing 0071 DDL (lock timeout beside a running session) rolls back atomically: registry 70, no column, evidence unchanged',async()=>{
   const good=readFileSync(evPath,'utf8'),blocker=await owner.connect();
   try{await blocker.query('BEGIN');await blocker.query('LOCK TABLE public.group_orders IN ACCESS SHARE MODE');
    await assert.rejects(applyLiveForwardCommand(live()),(e:Error)=>/lock timeout|canceling statement/i.test(e.message));}
   finally{await blocker.query('ROLLBACK');blocker.release();}
   assert.equal(await regN(),70);assert.equal(await col(),0);assert.equal(readFileSync(evPath,'utf8'),good);
  });

  await check('apply-live-forward admitted by the evidence applies 0071 alone, proves the full structure, records the new digest; verify-target passes as LIVE_FORWARD_ONLY',async()=>{
   const r=await applyLiveForwardCommand(live());
   assert.equal(r.status,'CUTOVER_TARGET_LIVE_FORWARD_APPLIED');assert.deepEqual(r.applied,['0071']);assert.equal(r.registry,71);assert.equal((r as {admittedBy?:string}).admittedBy,'LIVE_FORWARD_EVIDENCE');
   assert.equal(await regN(),71);assert.equal(await col(),1);
   const e=evidence();assert.equal(e.targetRegistry,71);assert.ok(Date.parse(e.updatedAt)>=Date.parse(e.recordedAt));
   const v=await verifyTarget(live());assert.equal(v.phase,'LIVE_FORWARD_ONLY');assert.equal(v.schemaUnchanged,true);assert.equal(v.acl.unexpectedDifferences,0);
   assert.ok(['CUTOVER_TARGET_STRUCTURE_ONLY_PASS'].includes(v.status),'the target is in use: a structural pass, never a full pass');
  });

  await check('a forward registry is accepted only as the exact result recorded before COMMIT: a lost post-COMMIT write resumes, any other move since the record is refused',async()=>{
   const e=evidence() as ReturnType<typeof evidence>&{pending:unknown};assert.equal(e.pending,null,'no apply in flight after a completed run');
   const before={...e,targetRegistry:70,targetSchemaStateSha256:sha('f')};
   // 70 -> 71 with no record of this runner's COMMIT (raw SQL, or 0071 plus drift): refused, the digest is never blessed
   writeFileSync(evPath,JSON.stringify({...before,pending:null}),{mode:0o600});await assert.rejects(applyLiveForwardCommand(live()),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_EVIDENCE_CONTRADICTED/));
   await assert.rejects(recoverLiveForwardEvidence(live()),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_EVIDENCE_CONTRADICTED/),'recover never reports such a target as verified');
   writeFileSync(evPath,JSON.stringify({...before,pending:{registry:71,schemaStateSha256:sha('9')}}),{mode:0o600});await assert.rejects(applyLiveForwardCommand(live()),code(/PRODUCTION_CUTOVER_LIVE_FORWARD_EVIDENCE_CONTRADICTED/),'live digest differs from the pre-COMMIT record');
   // the write after COMMIT never happened, but the pre-COMMIT record matches the live digest: resumed, nothing applied
   writeFileSync(evPath,JSON.stringify({...before,pending:{registry:71,schemaStateSha256:e.targetSchemaStateSha256}}),{mode:0o600});
   const r=await applyLiveForwardCommand(live());assert.deepEqual(r.applied,[]);assert.equal(r.registry,71);
   const after=evidence() as ReturnType<typeof evidence>&{pending:unknown};assert.equal(after.targetRegistry,71);assert.equal(after.targetSchemaStateSha256,e.targetSchemaStateSha256);assert.equal(after.pending,null);
   const again=await applyLiveForwardCommand(live());assert.deepEqual(again.applied,[]);assert.equal(await regN(),71);
  });

  // back to the original machine's view for the remaining checks
  rmSync(evPath);renameSync(stateKept,statePath);
  for(const r of liveLogins)await superuser.query(`ALTER ROLE ${r} NOLOGIN`);
  await owner.end();
 }

 await check('the source database is never dropped, truncated or re-registered by any command (identity, registry and every row digest unchanged)',async()=>{
  assert.equal(Number((await superuser.query('SELECT count(*)::int n FROM pg_database WHERE datname=$1',[SRC])).rows[0].n),1);
  assert.equal(Number((await srcOwner.query('SELECT count(*)::int n FROM public.foundation_migrations')).rows[0].n),64);
  assert.deepEqual(await tableDigests(srcOwner,tables),sourceBefore);
  assert.ok(released>=8,'every command admitted the accepted main release first');
 });

 await check('the Production owner session refuses ambiguity, a wrong database and a URI of another host before any connection; secrets never appear in the refusal',async()=>{
  const neon=(endpoints:unknown,uri?:string)=>({get:async(path:string)=>path.endsWith('/endpoints')?{endpoints}:{uri},post:async()=>({})});
  await assert.rejects(openProductionOwner(neon([]),'neondb'),code(/PRODUCTION_CUTOVER_ENDPOINT_AMBIGUOUS/));
  await assert.rejects(openProductionOwner(neon([{type:'read_write',branch_id:'br-long-king-azkou4fy',host:'a.example.com'},{type:'read_write',branch_id:'br-long-king-azkou4fy',host:'b.example.com'}]),'neondb'),code(/PRODUCTION_CUTOVER_ENDPOINT_AMBIGUOUS/));
  await assert.rejects(openProductionOwner(neon([{type:'read_write',branch_id:'br-long-king-azkou4fy',host:'evil.example.com'}],['postgresql:','//u:',ownerPassword,'@evil.example.com/neondb'].join('')),'neondb'),(e:Error)=>{assert.ok(!e.message.includes(ownerPassword));return true;});
 });

 console.log(JSON.stringify({status:'PASS',cases:count,source:SRC,target:DST,productionDdl:0,externalContact:0,
  notRun:['real Neon pg_signal_backend for the owner','real data volume/timing','Vercel secret switch and redeploy','target runtime-role LOGIN/password issuance (Owner)','Neon connection_uri for a database created by SQL']}));
}catch(e){console.error(JSON.stringify({status:'FAIL',stage,code:(e as {code?:string}).code??(e as Error).name,detail:(e as Error).message.slice(0,1200)}));process.exitCode=1;}
finally{for(const close of closers)await close().catch(()=>undefined);await x.close().catch(()=>undefined);rmSync(root,{recursive:true,force:true});rmSync(emptyRoot,{recursive:true,force:true});void existsSync;void readWrite;}
