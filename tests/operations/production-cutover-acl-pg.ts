// Real-PostgreSQL proof that the ACL comparison both ACCEPTS exactly the 23 lines migration 0065 adds and REJECTS excess grants (TD #7231931611 §4).
// Disposable PG18, synthetic only. The source is a 0001–0064 foundation, the target a 0001–0065 foundation with the group role installed.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Pool} from 'pg';
import {startIsolatedPostgres} from '../../scripts/postgres';
import {productionFoundationPlan,runFoundationPlan} from '../../scripts/production-bootstrap';
import {installGroupRoleOnFoundation65} from '../../scripts/production-group-delta';
import {applyForwardMigrations,compareAcl,migration0065ExactLines,migration0066ExactLines,MIGRATION_0065_EXACT_COUNT,MIGRATION_0066_EXACT_COUNT,PLATFORM_EXPLAINED} from '../../scripts/production-cutover';
import {defaultMigrationCommittedAt,PROVIDER_BOUND_0064} from '../../scripts/production-cutover-backup-evidence';

const OWNER='neondb_owner';
let count=0;
async function check(name:string,fn:()=>Promise<void>){await fn();count++;console.log('PASS '+name);}
const pg=await startIsolatedPostgres();const pools:Pool[]=[];
try{
 const sup=pg.pool,pw=randomBytes(12).toString('hex');
 await sup.query('CREATE ROLE synthetic_neon_superuser NOLOGIN CREATEDB CREATEROLE BYPASSRLS');
 await sup.query('GRANT pg_read_all_data,pg_write_all_data TO synthetic_neon_superuser WITH ADMIN OPTION');
 await sup.query(`CREATE ROLE ${OWNER} LOGIN NOSUPERUSER CREATEDB CREATEROLE INHERIT PASSWORD '${pw}'`);
 await sup.query(`GRANT synthetic_neon_superuser TO ${OWNER}`);
 const conn=(db:string)=>{const p=new Pool({host:'127.0.0.1',port:pg.identity.dbPort,user:OWNER,password:pw,database:db,max:2});pools.push(p);return p;};
 for(const d of ['neondb','neondb_v65'])await sup.query(`CREATE DATABASE ${d} OWNER ${OWNER}`);
 const src=conn('neondb'),dst=conn('neondb_v65');
 const sp=await productionFoundationPlan('neondb'),dp=await productionFoundationPlan('neondb_v65');
 await runFoundationPlan(src,{...sp,bootstrap:{...sp.bootstrap,entries:sp.bootstrap.entries.slice(0,64)}});
 await runFoundationPlan(dst,dp);
 const c=await dst.connect();try{await installGroupRoleOnFoundation65(c,'neondb_v65',OWNER);}finally{c.release();}
 // The 0064 group role plan and the group sequence exist on production's source already; the isolated 0064 foundation does not carry them, so they are the only lines excluded here.
 const baseline=(l:string)=>/\|@db@_group\||^relation\|public\.group_number_seq\|/.test(l);
 const exact=migration0065ExactLines(OWNER);
 const cmp=(allow:(l:string)=>boolean=l=>exact.has(l)||PLATFORM_EXPLAINED(l)||baseline(l))=>compareAcl(src,dst,'neondb','neondb_v65',allow,[OWNER]);

 await check('the exact set has 23 lines and equals the real 0064→0065 difference (excluding the 0064 group role plan that production already has)',async()=>{
  assert.equal(exact.size,MIGRATION_0065_EXACT_COUNT);assert.equal(MIGRATION_0065_EXACT_COUNT,23);
  const r=await cmp();
  const diff=r.onlySource.concat(r.onlyTarget).filter(l=>!baseline(l)&&!PLATFORM_EXPLAINED(l));
  assert.deepEqual([...diff].sort(),[...exact].sort());
  assert.equal(r.onlySource.filter(l=>!baseline(l)&&!PLATFORM_EXPLAINED(l)).length,0);
  assert.deepEqual(r.unexpected,[]);
 });

 await check('directional contract: the 23 migration lines are explained only as target-only, the platform lines only as source-only; swapping the databases leaves each of them unexpected',async()=>{
  const dir={source:(l:string)=>PLATFORM_EXPLAINED(l)||baseline(l),target:(l:string)=>exact.has(l)||baseline(l)};
  const fwd=await compareAcl(src,dst,'neondb','neondb_v65',dir,[OWNER]);assert.deepEqual(fwd.unexpected,[]);
  const swapped=await compareAcl(dst,src,'neondb_v65','neondb',dir,[OWNER]);
  for(const l of exact)assert.ok(swapped.unexpected.includes(l),'a 0065 line on the source side must be unexpected: '+l);
  const platformOnSource=fwd.onlySource.filter(PLATFORM_EXPLAINED);
  for(const l of platformOnSource)assert.ok(swapped.unexpected.includes(l),'a platform line on the target side must be unexpected: '+l);
  // a function applies to both directions (legacy callers): the same swap is then fully explained
  assert.deepEqual((await compareAcl(dst,src,'neondb_v65','neondb',l=>exact.has(l)||PLATFORM_EXPLAINED(l)||baseline(l),[OWNER])).unexpected,[]);
 });

 const extra=async(sql:string,undo:string,expectLine:string)=>{
  await dst.query(sql);
  try{const r=await cmp();assert.ok(r.unexpected.includes(expectLine),'unexpected must list '+expectLine+' got '+JSON.stringify(r.unexpected));assert.equal(r.identical,false);}
  finally{await dst.query(undo);}
  assert.deepEqual((await cmp()).unexpected,[]);
 };
 await check('an excess UPDATE for content_read on inventory_holds is rejected',()=>extra('GRANT UPDATE ON inventory_holds TO neondb_v65_content_read','REVOKE UPDATE ON inventory_holds FROM neondb_v65_content_read','relation|public.inventory_holds|@db@_content_read|UPDATE|false'));
 await check('an excess DELETE for guest on ledger_assets is rejected',()=>extra('GRANT DELETE ON ledger_assets TO neondb_v65_guest','REVOKE DELETE ON ledger_assets FROM neondb_v65_guest','relation|public.ledger_assets|@db@_guest|DELETE|false'));
 await check('an excess DELETE for auth on group_orders is rejected',()=>extra('GRANT DELETE ON group_orders TO neondb_v65_auth','REVOKE DELETE ON group_orders FROM neondb_v65_auth','relation|public.group_orders|@db@_auth|DELETE|false'));
 // A table-level REVOKE UPDATE also removes the column-level UPDATE grants 0065 gave to operations, so the undo restores exactly those four.
 await check('an extra privilege on a 0065 object for a 0065 role is rejected (no object or role wildcard)',()=>extra('GRANT UPDATE ON group_part_preparations TO neondb_v65_operations','REVOKE UPDATE ON group_part_preparations FROM neondb_v65_operations; GRANT UPDATE(prepared_at,prepared_by,fit_evidence,version) ON group_part_preparations TO neondb_v65_operations','relation|public.group_part_preparations|@db@_operations|UPDATE|false'));
 await check('a PUBLIC grant on a group table and a grantable privilege are rejected',async()=>{
  await dst.query('GRANT SELECT ON group_orders TO PUBLIC');
  try{assert.ok((await cmp()).unexpected.some(l=>/^relation\|public\.group_orders\|PUBLIC\|SELECT/.test(l)));}finally{await dst.query('REVOKE SELECT ON group_orders FROM PUBLIC');}
  await dst.query('GRANT SELECT ON group_part_preparations TO neondb_v65_operations WITH GRANT OPTION');
  try{assert.ok((await cmp()).unexpected.some(l=>/group_part_preparations\|@db@_operations\|SELECT\|true$/.test(l)));}finally{await dst.query('REVOKE GRANT OPTION FOR SELECT ON group_part_preparations FROM neondb_v65_operations');}
  assert.deepEqual((await cmp()).unexpected,[]);
 });
 await check('a missing 0065 grant is detected by completeness: all 23 explained lines must be present on the target',async()=>{
  const present=async()=>{const have=new Set((await cmp()).onlyTarget);return [...exact].filter(l=>have.has(l)).length;};
  assert.equal(await present(),23);
  await dst.query('REVOKE SELECT ON group_orders FROM neondb_v65_custody_executor');
  try{assert.equal(await present(),22);}finally{await dst.query('GRANT SELECT ON group_orders TO neondb_v65_custody_executor');}
  assert.equal(await present(),23);
 });
 await check('0064 commit time on a real server with track_commit_timestamp=off: the canonical registry row yields the provider-recorded bound (the query must not call pg_xact_commit_timestamp)',async()=>{
  assert.equal((await src.query("SELECT current_setting('track_commit_timestamp') v")).rows[0].v,'off');
  assert.equal((await defaultMigrationCommittedAt(src))?.toISOString(),PROVIDER_BOUND_0064.toISOString());
  await src.query("UPDATE foundation_migrations SET checksum='deadbeef' WHERE id='0064'");
  try{assert.equal(await defaultMigrationCommittedAt(src),null,'a wrong checksum is refused');}finally{
   const sql=(await (await import('node:fs/promises')).readFile((await import('../../packages/db/src/index')).migrationsDirectory+'/'+(await import('../../packages/db/src/index')).migrationPlan.find(m=>m.id==='0064')!.file,'utf8'));
   await src.query("UPDATE foundation_migrations SET checksum=$1 WHERE id='0064'",[(await import('node:crypto')).createHash('sha256').update(sql).digest('hex')]);}
  assert.equal((await defaultMigrationCommittedAt(src))?.toISOString(),PROVIDER_BOUND_0064.toISOString());
 });
 const exact66=migration0066ExactLines(OWNER);
 await check('forward migrations 0066, 0067, 0068 and 0069: the ACL difference is EXACTLY the 2 lines of 0066 (0067, 0068 and 0069 add columns / replace owner functions only: no ACL line); any excess is unexpected',async()=>{
  assert.equal(exact66.size,MIGRATION_0066_EXACT_COUNT);assert.equal(MIGRATION_0066_EXACT_COUNT,2);
  const before=new Set((await cmp()).onlyTarget);
  const r=await applyForwardMigrations(dst,'neondb_v65',OWNER);assert.deepEqual(r.applied,['0066','0067','0068','0069']);
  const allow=(l:string)=>exact.has(l)||exact66.has(l)||PLATFORM_EXPLAINED(l)||baseline(l);
  const after=await cmp(allow);
  const added=after.onlyTarget.filter(l=>!before.has(l));
  assert.deepEqual([...added].sort(),[...exact66].sort(),'0066 adds exactly its two explained lines and 0067/0068/0069 add none');
  assert.deepEqual(after.unexpected,[]);
  assert.ok((await cmp()).unexpected.length===2,'without the 0066 set the same two lines are unexpected');
  for(const [sql,undo,line] of [
   ['GRANT EXECUTE ON FUNCTION wear_validate_group_loan() TO neondb_v65_guest','REVOKE EXECUTE ON FUNCTION wear_validate_group_loan() FROM neondb_v65_guest','function|wear_validate_group_loan()|@db@_guest|EXECUTE|false'],
   ['GRANT EXECUTE ON FUNCTION wear_group_loan_complete() TO PUBLIC','REVOKE EXECUTE ON FUNCTION wear_group_loan_complete() FROM PUBLIC','function|wear_group_loan_complete()|PUBLIC|EXECUTE|false'],
   ['GRANT UPDATE ON wear_loans TO neondb_v65_content_read','REVOKE UPDATE ON wear_loans FROM neondb_v65_content_read','relation|public.wear_loans|@db@_content_read|UPDATE|false']] as const){
   await dst.query(sql);
   try{assert.ok((await cmp(allow)).unexpected.includes(line),'unexpected must list '+line);}finally{await dst.query(undo);}
  }
  assert.deepEqual((await cmp(allow)).unexpected,[]);
 });
 await check('the REAL group verification of the adopted target at the FULL plan (69): accepts the exact target, refuses the 64/65-only contract path, a tampered 0066 checksum and a LOGIN group role',async()=>{
  const {verifyProductionGroup}=await import('../../scripts/production-group-delta');
  const {migrationPlan}=await import('../../packages/db/src/index');
  const c=await dst.connect();
  try{
   const v=await verifyProductionGroup(c,'neondb_v65',OWNER,'TARGET_FULL');
   assert.equal(v.status,'PRODUCTION_GROUP_VERIFIED');assert.equal(v.registry,migrationPlan.length);assert.equal(v.custodyLink,'APPLIED');assert.equal(v.groupRoleLogin,false);
   await assert.rejects(verifyProductionGroup(c,'neondb_v65',OWNER),/PRODUCTION_GROUP_RECONCILIATION_REQUIRED/,'the legacy 64/65 contract does not accept the 66-entry registry');
   const sum=(await c.query("SELECT checksum FROM foundation_migrations WHERE id='0066'")).rows[0].checksum as string;
   await c.query("UPDATE foundation_migrations SET checksum='bad' WHERE id='0066'");
   try{await assert.rejects(verifyProductionGroup(c,'neondb_v65',OWNER,'TARGET_FULL'),/PRODUCTION_GROUP_RECONCILIATION_REQUIRED/);}finally{await c.query("UPDATE foundation_migrations SET checksum=$1 WHERE id='0066'",[sum]);}
   // The group role is part of the canonical POST_SWITCH LOGIN set: the REAL result read from LOGIN-enabled roles is what the release judges (NOLOGIN, as before the switch, is not release-ready).
   const {judgeVerifyGroup}=await import('../../scripts/production-publication-release');
   assert.equal(judgeVerifyGroup(v,migrationPlan.length),false,'pre-switch (NOLOGIN) is not a releasable post state');
   await c.query('ALTER ROLE neondb_v65_group LOGIN');
   try{const post=await verifyProductionGroup(c,'neondb_v65',OWNER,'TARGET_FULL');assert.equal(post.groupRoleLogin,true);assert.equal(judgeVerifyGroup(post,migrationPlan.length),true,'the real post-switch result is accepted by the release judgement');}finally{await c.query('ALTER ROLE neondb_v65_group NOLOGIN');}
  }finally{c.release();}
 });
 console.log(`production-cutover-acl-pg: ${count} checks PASS`);
}finally{await Promise.all(pools.map(p=>p.end()));await pg.stop();}
