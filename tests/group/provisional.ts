import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {groupFixture} from './fixture';
import {skiSet,variants} from '../inventory/fixture';
import {CustodyService} from '../../packages/core/src/rental/custody-service';
import {provisionCustodyRole} from '../../scripts/custody-roles';

// Production shape (Issue #47, TD #7279893258): ALL stock is provisional capacity buckets (migration 0041), there is NO concrete asset/pole, so a group reserves provisional_capacity_claims only.
// Isolated real PostgreSQL, synthetic data only.
const mk100=(l:string)=>({label:l,profile:{heightCm:170,footCm:25.5,synthetic:true},selection:{product:'SKI_SET',age:'ADULT',tier:'REGULAR',items:[{family:'SKI',variantIds:[variants.ski]},{family:'SKI_BOOT',variantIds:[variants.boot]},{family:'POLE',variantIds:[]}]}}) as never;
let stage='setup',count=0;const x=await groupFixture(1,false);const q=(s:string,p:unknown[]=[])=>x.db.pool.query(s,p);
async function check(name:string,f:()=>Promise<void>){stage=name;await f();count++;console.log('PASS '+name);}
const rejects=(p:Promise<unknown>,code:string)=>assert.rejects(p,(e:unknown)=>(e as {code?:string}).code===code||(console.error('expected',code,'got',(e as Error).message),false));
const kinds=async(groupId:string)=>{const r=(await q(`SELECT (SELECT count(*) FROM inventory_claims c JOIN group_order_parts p ON p.hold_id=c.hold_id WHERE p.group_id=$1 AND c.active)::int concrete,
  (SELECT count(*) FROM provisional_capacity_claims c JOIN group_order_parts p ON p.hold_id=c.hold_id WHERE p.group_id=$1 AND c.state='ACTIVE')::int provisional,
  (SELECT count(*) FROM inventory_holds h JOIN group_order_parts p ON p.hold_id=h.id WHERE p.group_id=$1 AND h.state='ACTIVE')::int holds`,[groupId])).rows[0];return r as {concrete:number;provisional:number;holds:number};};
const BUCKETS=[...Array.from({length:9},(_,i)=>({family:'SKI',age:'ADULT',size:`${140+i*5} cm`})),...Array.from({length:12},(_,i)=>({family:'SKI_BOOT',age:'ADULT',size:`${24+i*0.5} cm`})),...Array.from({length:7},(_,i)=>({family:'POLE',age:'ADULT',size:`${100+i*5} cm`}))];
x.useMember(l=>({label:l,profile:{heightCm:170,footCm:25.5,synthetic:true},selection:{product:'SKI_SET',age:'ADULT',tier:'REGULAR',items:[{family:'SKI',variantIds:[variants.ski]},{family:'SKI_BOOT',variantIds:[variants.boot]},{family:'POLE',variantIds:[]}]}}));
try{
 const token=await x.entrance();
 // no concrete stock at all: retire the fixture assets and zero the poles; capacity comes ONLY from buckets
 const c=await x.db.pool.connect();
 try{await c.query('BEGIN');await c.query("SELECT set_config('zao.actor',$1,true),set_config('zao.reason','SYNTHETIC provisional-only stock',true)",[x.actor]);
  await c.query("UPDATE ledger_assets SET status='RETIRED',version=version+1 WHERE status='AVAILABLE'");
  await c.query('SELECT provisional_capacity_register_source($1,$2,$3::jsonb)',['f'.repeat(64),'SYNTHETIC provisional-only stock.xlsx',JSON.stringify(BUCKETS.map(b=>({family:b.family,age:b.age,source_size:b.size,booking_size:b.size,size_mapping_status:'MAPPED',quantity:300,provenance:'SYNTHETIC aggregate'})))]);
  await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 assert.equal(Number((await q("SELECT count(*) n FROM ledger_assets WHERE status='AVAILABLE'")).rows[0].n),0);

 await check('provisional-only stock: submit holds every member (REVIEW_HELD), protected by provisional claims only',async()=>{
  const g=await x.held(token,3,'SYNTHETIC provisional hold');
  const k=await kinds(g.groupId);assert.equal(k.concrete,0);assert.ok(k.provisional>0,'provisional claims written');assert.equal(k.holds,1);
  assert.equal((await q('SELECT status FROM group_orders WHERE id=$1',[g.groupId])).rows[0].status,'REVIEW_HELD');
 });
 await check('provisional-only stock: confirm succeeds and the protection stays',async()=>{
  const g=await x.held(token,2,'SYNTHETIC provisional confirm');
  const r=await x.svc.confirm(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:g.revision});
  const k=await kinds(g.groupId);assert.equal(k.concrete,0);assert.ok(k.provisional>0);assert.equal((await q('SELECT status FROM group_orders WHERE id=$1',[g.groupId])).rows[0].status,'CONFIRMED');assert.ok(r.totalJpy>0);
 });
 await check('provisional-only stock: a confirmed group part reaches the custody view; with no registered physical unit there is nothing to lend (same boundary as an ordinary booking), and nothing breaks',async()=>{
  const role=await provisionCustodyRole(x.db.pool,x.db.identity);
  try{
   const svc=new CustodyService(role.custodyPool,x.roles.authPool,x.signed.identity);
   const g=await x.held(token,2,'SYNTHETIC custody view');await x.svc.confirm(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:g.revision});
   const p=(await q('SELECT id FROM group_order_parts WHERE group_id=$1 AND part_no=1 AND active',[g.groupId])).rows[0];
   const v=await svc.groupCheckoutView(p.id);
   assert.equal(v.items.length,0,'no physical unit is assigned to a provisional-only part');
   assert.equal(v.groupStatus,'CONFIRMED');
   const k=await kinds(g.groupId);assert.equal(k.concrete,0);assert.ok(k.provisional>0,'the capacity stays protected');
   await x.svc.cancelConfirmed(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:(await q('SELECT revision FROM group_orders WHERE id=$1',[g.groupId])).rows[0].revision,reason:'SYNTHETIC cancel after view'});
   assert.deepEqual(await kinds(g.groupId),{concrete:0,provisional:0,holds:0});
  }finally{await role.close();}
 });
 await check('provisional-only stock: release leaves no active claim and frees the capacity',async()=>{
  const g=await x.held(token,2,'SYNTHETIC provisional release');
  const r=await x.svc.release(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:g.revision,reason:'SYNTHETIC release'});
  const k=await kinds(g.groupId);assert.deepEqual(k,{concrete:0,provisional:0,holds:0});assert.equal(r.status,'RELEASED');
 });
 await check('provisional-only stock: formal cancellation of a confirmed group frees everything',async()=>{
  const g=await x.held(token,2,'SYNTHETIC provisional cancel');
  const done=await x.svc.confirm(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:g.revision});
  await x.svc.cancelConfirmed(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:done.revision,reason:'SYNTHETIC formal cancel'});
  assert.deepEqual(await kinds(g.groupId),{concrete:0,provisional:0,holds:0});
 });
 await check('provisional-only stock: 100 members are held atomically (several parts), then released',async()=>{
  const a=await x.start(token,'SYNTHETIC 100');const m=await x.svc.saveMembers(a.owner,a.groupId,a.revision,Array.from({length:100},(_,i)=>mk100('m'+(i+1))));
  const qt=await x.svc.quote(a.owner,a.groupId,m.revision);await x.svc.consent(a.owner,a.groupId,{quoteId:qt.quoteId,digest:qt.digest,termsVersion:'SYNTHETIC-T1',termsSha256:'a'.repeat(64),explanationConfirmed:true} as never);
  const s=await x.svc.submit(a.owner,a.groupId,{requestKey:randomUUID(),expectedRevision:qt.revision,quoteId:qt.quoteId});
  assert.equal(s.members,100);const k=await kinds(a.groupId);assert.equal(k.concrete,0);assert.ok(k.provisional>0&&k.holds>=1);
  await x.svc.release(x.admin,a.groupId,{requestKey:randomUUID(),expectedRevision:s.revision,reason:'SYNTHETIC release 100'});assert.deepEqual(await kinds(a.groupId),{concrete:0,provisional:0,holds:0});
 });
 await check('provisional-only stock: group claims and an ordinary booking draw on the same buckets; releasing the group frees only its own claims',async()=>{
  const count=async()=>Number((await q("SELECT count(*) n FROM provisional_capacity_claims WHERE state='ACTIVE'")).rows[0].n);
  const before=await count();
  const g=await x.held(token,2,'SYNTHETIC shared capacity');const withGroup=await count();assert.ok(withGroup>before,'group claims are written to the shared buckets');
  const oc=skiSet('2035-02-10');oc.contractVersion='INTEGRATED_V1_4';for(const it of oc.members[0]!.items)if(it.family==='POLE')it.variantIds=[];const ordinary=await x.holds.command('create',randomUUID(),oc,undefined,undefined);assert.ok(ordinary);
  const withBoth=await count();assert.ok(withBoth>withGroup,'the ordinary booking is counted in the same buckets');
  await x.svc.release(x.admin,g.groupId,{requestKey:randomUUID(),expectedRevision:g.revision,reason:'SYNTHETIC release shared'});
  assert.equal(await count(),withBoth-(withGroup-before),'releasing the group frees exactly its claims, the ordinary booking keeps its own');
 });
 void rejects;
}catch(e){console.error('FAILED at: '+stage);throw e;}finally{await x.close();}
console.log(`group-provisional: ${count} checks PASS`);
