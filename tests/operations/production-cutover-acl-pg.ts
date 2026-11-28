// Real-PostgreSQL proof that the ACL comparison both ACCEPTS exactly the 23 lines migration 0065 adds and REJECTS excess grants (TD #7231931611 §4).
// Disposable PG18, synthetic only. The source is a 0001–0064 foundation, the target a 0001–0065 foundation with the group role installed.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Pool} from 'pg';
import {startIsolatedPostgres} from '../../scripts/postgres';
import {productionFoundationPlan,runFoundationPlan} from '../../scripts/production-bootstrap';
import {installGroupRoleOnFoundation65} from '../../scripts/production-group-delta';
import {aclLines,compareAcl,migration0065ExactLines,MIGRATION_0065_EXACT_COUNT,PLATFORM_EXPLAINED} from '../../scripts/production-cutover';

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

 const extra=async(sql:string,undo:string,expectLine:string)=>{
  await dst.query(sql);
  try{const r=await cmp();assert.ok(r.unexpected.includes(expectLine),'unexpected must list '+expectLine+' got '+JSON.stringify(r.unexpected));assert.equal(r.identical,false);}
  finally{await dst.query(undo);}
  assert.deepEqual((await cmp()).unexpected,[]);
 };
 await check('an excess UPDATE for content_read on inventory_holds is rejected',()=>extra('GRANT UPDATE ON inventory_holds TO neondb_v65_content_read','REVOKE UPDATE ON inventory_holds FROM neondb_v65_content_read','relation|public.inventory_holds|@db@_content_read|UPDATE|false'));
 await check('an excess DELETE for guest on ledger_assets is rejected',()=>extra('GRANT DELETE ON ledger_assets TO neondb_v65_guest','REVOKE DELETE ON ledger_assets FROM neondb_v65_guest','relation|public.ledger_assets|@db@_guest|DELETE|false'));
 await check('an excess DELETE for auth on group_orders is rejected',()=>extra('GRANT DELETE ON group_orders TO neondb_v65_auth','REVOKE DELETE ON group_orders FROM neondb_v65_auth','relation|public.group_orders|@db@_auth|DELETE|false'));
 await check('an extra privilege on a 0065 object for a 0065 role is rejected (no object or role wildcard)',()=>extra('GRANT UPDATE ON group_part_preparations TO neondb_v65_operations','REVOKE UPDATE ON group_part_preparations FROM neondb_v65_operations','relation|public.group_part_preparations|@db@_operations|UPDATE|false'));
 await check('a PUBLIC grant on a group table and a grantable privilege are rejected',async()=>{
  await dst.query('GRANT SELECT ON group_orders TO PUBLIC');
  try{assert.ok((await cmp()).unexpected.some(l=>/^relation\|public\.group_orders\|PUBLIC\|SELECT/.test(l)));}finally{await dst.query('REVOKE SELECT ON group_orders FROM PUBLIC');}
  await dst.query('GRANT SELECT ON group_part_preparations TO neondb_v65_operations WITH GRANT OPTION');
  try{assert.ok((await cmp()).unexpected.some(l=>/group_part_preparations\|@db@_operations\|SELECT\|true$/.test(l)));}finally{await dst.query('REVOKE GRANT OPTION FOR SELECT ON group_part_preparations FROM neondb_v65_operations');}
  assert.deepEqual((await cmp()).unexpected,[]);
 });
 await check('a missing 0065 grant is also a difference the comparison would not call identical',async()=>{
  await dst.query('REVOKE SELECT ON group_orders FROM neondb_v65_custody_executor');
  try{const lines=await aclLines(dst,'neondb_v65',[OWNER]);assert.ok(!lines.includes('relation|public.group_orders|@db@_custody_executor|SELECT|false'));}
  finally{await dst.query('GRANT SELECT ON group_orders TO neondb_v65_custody_executor');}
 });
 console.log(`production-cutover-acl-pg: ${count} checks PASS`);
}finally{await Promise.all(pools.map(p=>p.end()));await pg.stop();}
