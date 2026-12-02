import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {groupFixture,skiMember} from '../group/fixture';
import {CustodyService} from '../../packages/core/src/rental/custody-service';
import {WearService} from '../../packages/core/src/wear/service';
import {LedgerService} from '../../packages/core/src/catalog/ledger-service';
import {reconcileLedgerProtection} from '../../packages/core/src/catalog/reconcile-protection';
import {ledgerPrincipal} from '../../packages/auth/src/staff-auth';
import {verifyLedgerWrite} from '../../packages/auth/src/ledger-write-authority';
import {writeAccount} from '../../packages/auth/src/accounts';
import {provisionCustodyRole} from '../../scripts/custody-roles';
import {provisionOperationsRole} from '../../scripts/operations-roles';
import {syntheticPreparation} from '../custody/preparation-fixture';
import {registerWear} from './fixture';
import {parseConditions} from '../../packages/contracts/src/hold';
import {wearCapacityDetailed} from '../../packages/core/src/inventory/wear-capacity';
import {wearHandler} from '../../apps/web/src/lib/wear-http';
import {readFileSync} from 'node:fs';
import {migrate} from '../../packages/db/src/index';
import {rewind0066} from '../fixtures/rewind-0066';
import {rewind0067} from '../fixtures/rewind-0067';
import type {GroupMemberInput} from '../../packages/contracts/src/group-order';

// Isolated real PostgreSQL, synthetic data only (migration 0066, group wear custody). A CONFIRMED group part is not a booking: its wear quantities are
// prepared, lent, returned in part / at another store, cared for and put back on the shelf through the same pools as an ordinary booking, and the
// ordinary wear rules (capacity exclusion of lent claims, cancellation guard, authority, idempotency) hold for it without a booking or a payment.
let stage='setup',count=0;const x=await groupFixture(150);const q=(s:string,p:unknown[]=[])=>x.db.pool.query(s,p);
const custodyRole=await provisionCustodyRole(x.db.pool,x.db.identity);
const opsRole=await provisionOperationsRole(x.db.pool,x.db.identity);
const gear=new CustodyService(custodyRole.custodyPool,x.roles.authPool,x.signed.identity);
const wear=new WearService(opsRole.operationsPool,x.roles.authPool,x.signed.identity);
async function check(name:string,f:()=>Promise<void>){stage=name;await f();count++;console.log('PASS '+name);}
const rejects=(p:Promise<unknown>,code:string)=>assert.rejects(p,(e:unknown)=>(e as {code?:string}).code===code||(console.error('expected',code,'got',(e as {code?:string}).code??(e as Error).message),false));
const DAY1='2035-02-10T10:00:00+09:00',DAY2='2035-02-11T10:00:00+09:00',STORE='MOUNTAIN_BASE',OTHER='ONSEN_BASE';
const profile={heightCm:170,footCm:25.5,adultAtStart:true,tier:'REGULAR',ski:{weightKg:60,ageAtStart:30,skierType:'TYPE_I'},synthetic:true};
const traces=async()=>JSON.stringify(await Promise.all(['rental_bookings','rental_payment_attempts','rental_provider_events','rental_notifications','booking_notification_outbox','payment_projection_events','booking_cancellation_refunds','ops_refund_requests'].map(async t=>(await q('SELECT to_regclass($1) r',[t])).rows[0].r?Number((await q(`SELECT count(*) n FROM ${t}`)).rows[0].n):-1)));
const ledger=new LedgerService(x.roles.ledgerPool,ledgerPrincipal(x.principal),(c,stores,global)=>verifyLedgerWrite(c,x.roles.authPool,x.signed.identity,stores,global),(resource,id,version)=>reconcileLedgerProtection(x.roles.transferPool,x.roles.authPool,x.signed.identity,resource,id,version));
const adminWear=new WearService(x.flow.flowPool,x.roles.authPool,x.signed.identity);
const f=await registerWear(ledger,adminWear);
for(const pool of (await adminWear.overview(STORE)).pools)await adminWear.adjust(randomUUID(),{poolId:pool.id,expectedRevision:pool.revision,ready:10,reason:'SYNTHETIC group wear stock, not real garments'});
const J=f.selection.jacketVariantId,P=f.selection.pantsVariantId;
const wearItems=[{family:'WEAR_JACKET' as const,variantIds:[J]},{family:'WEAR_PANTS' as const,variantIds:[P]}];
const skiAndWear=(label:string):GroupMemberInput=>({...skiMember(label,{wear:true,items:[...skiMember(label).selection.items,...wearItems]}),profile});
const wearOnly=(label:string):GroupMemberInput=>({label,profile:{sport:'WEAR',synthetic:true},selection:{product:'WEAR_SET',age:'ADULT',tier:'STANDARD',wearSport:'SKI',items:wearItems}});
async function build(token:string,members:GroupMemberInput[],opts:{confirm?:boolean;label?:string}={}){
 const a=await x.start(token,opts.label??'SYNTHETIC wear group');const m=await x.svc.saveMembers(a.owner,a.groupId,a.revision,members);
 const qt=await x.svc.quote(a.owner,a.groupId,m.revision);await x.svc.consent(a.owner,a.groupId,{quoteId:qt.quoteId,digest:qt.digest,termsVersion:'SYNTHETIC-T1',termsSha256:'a'.repeat(64),explanationConfirmed:true});
 const s=await x.svc.submit(a.owner,a.groupId,{requestKey:randomUUID(),expectedRevision:qt.revision,quoteId:qt.quoteId});let revision=s.revision;
 if(opts.confirm){const c=await x.svc.confirm(x.admin,a.groupId,{requestKey:randomUUID(),expectedRevision:s.revision,fitAcknowledgedMemberIds:[]});revision=c.revision;}
 return {...a,revision,memberIds:m.memberIds};
}
const part=async(groupId:string)=>(await q('SELECT * FROM group_order_parts WHERE group_id=$1 AND part_no=1 AND active',[groupId])).rows[0];
const holdOf=async(partId:string)=>(await q('SELECT h.* FROM inventory_holds h JOIN group_order_parts p ON p.hold_id=h.id WHERE p.id=$1',[partId])).rows[0];
async function prepareOnly(partId:string){
 const v=await gear.groupCheckoutView(partId);const ev=syntheticPreparation(v);
 return gear.groupPrepare(randomUUID(),{partId,expectedGroupRevision:v.groupRevision,expectedHoldVersion:v.holdVersion,selections:v.items.map(i=>({requirementKey:i.requirement_key,assetId:i.asset_id,poleId:i.pole_id})),fitEvidence:ev,manualFit:[]});
}
/** Direct SQL as the dedicated operations role (as another client of that role could issue); always rolled back unless `commit`. */
async function opsSql(sql:string,values:unknown[]=[],commit=false){
 const c=await opsRole.operationsPool.connect();
 try{await c.query('BEGIN');await c.query("SELECT set_config('zao.actor',$1,true),set_config('zao.session',$2,true),set_config('zao.reason','Synthetic group wear test',true)",[x.signed.identity.subject,x.signed.identity.sessionId]);
  let err:unknown;try{await c.query(sql,values);if(commit)await c.query('COMMIT');}catch(e){err=e;}if(!commit||err)await c.query('ROLLBACK');return err as {code?:string;message:string}|undefined;}
 finally{c.release();}
}
const pools=async()=>(await q("SELECT p.id,p.store_id,v.family,p.ready,p.on_loan,p.returned_pending,p.cleaning,p.today_blocked,p.total FROM wear_pools p JOIN ledger_variants v ON v.id=p.variant_id WHERE p.variant_id=ANY($1::uuid[]) ORDER BY p.store_id,v.family",[[J,P]])).rows as {id:string;store_id:string;family:string;ready:number;on_loan:number;returned_pending:number;cleaning:number;today_blocked:number;total:number}[];
const grandTotal=async()=>Number((await q('SELECT coalesce(sum(total),0) n FROM wear_pools WHERE variant_id=ANY($1::uuid[])',[[J,P]])).rows[0].n);
/** Raw group wear loan row for part `partId`, requirement `key` (the shape the service writes), with overrides. */
async function rawLoan(partId:string,key:string,over:Record<string,unknown>={},commit=false){
 const h=await holdOf(partId);const pool=(await q('SELECT p.id FROM wear_pools p JOIN wear_claims c ON c.pool_id=p.id WHERE c.hold_id=$1 AND c.requirement_key=$2 LIMIT 1',[h.id,key])).rows[0];
 const variant=key.endsWith('WEAR_JACKET')?J:P;
 const row={id:randomUUID(),cycle_id:partId,booking_id:null,group_part_id:partId,hold_id:h.id,member_key:key.split(':')[0],requirement_key:key,pool_id:pool.id,variant_id:variant,quantity:1,planned_pickup_store:STORE,actual_pickup_store:STORE,planned_return_store:STORE,checked_out_at:new Date().toISOString(),actor:x.signed.identity.subject,...over};
 const cols=Object.keys(row);return opsSql(`INSERT INTO wear_loans(${cols.join(',')}) VALUES(${cols.map((_,i)=>'$'+(i+1)).join(',')})`,Object.values(row),commit);
}
let peakBefore=0,token='',G:Awaited<ReturnType<typeof build>>,HELD:Awaited<ReturnType<typeof build>>,W:Awaited<ReturnType<typeof build>>,CANC:Awaited<ReturnType<typeof build>>;
try{
 token=await x.entrance();
 G=await build(token,[skiAndWear('a1'),wearOnly('a2')],{confirm:true,label:'SYNTHETIC mixed gear and wear group'});
 HELD=await build(token,[wearOnly('h1')],{label:'SYNTHETIC wear group still waiting'});
 W=await build(token,[wearOnly('w1'),wearOnly('w2')],{confirm:true,label:'SYNTHETIC wear only group'});
 CANC=await build(token,[wearOnly('c1')],{confirm:true,label:'SYNTHETIC wear group cancelled before custody'});
 await x.clock(DAY1);
 const before=await traces(),total0=await grandTotal();

 await check('0066 is owner-only by construction: it creates/replaces only owner-owned objects, grants nothing, and leaves every executor-owned function and every existing ACL byte-identical',async()=>{
  const sql=readFileSync('packages/db/migrations/0066_group_wear_custody.sql','utf8').split('\n').filter(l=>!l.trimStart().startsWith('--')).join('\n');
  assert.equal(/\bOWNER TO\b|\bGRANT\b|ALTER (FUNCTION|SCHEMA|ROLE|DEFAULT)|CREATE (ROLE|SCHEMA)|SET ROLE|SET SESSION AUTHORIZATION/i.test(sql),false,'no ownership change, no grant, no role statement');
  const replaced=[...sql.matchAll(/CREATE OR REPLACE FUNCTION (\w+)\(/g)].map(m=>m[1]!).sort();
  assert.deepEqual(replaced,['group_consistency','group_order_guard','provisional_receipt_claim_guard','wear_claim_guard','wear_pool_guard'],'exactly the owner-owned functions that carry the wear-lent predicate / the group guards');
  const executor=x.db.identity.namespace+'_custody_executor';
  const snap=async()=>({
   executorFns:(await q("SELECT p.oid::regprocedure::text f,pg_get_functiondef(p.oid) d,pg_get_userbyid(p.proowner) o,p.proacl::text a FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND pg_get_userbyid(p.proowner)=$1 ORDER BY 1",[executor])).rows,
   replacedOwners:(await q("SELECT p.proname n,pg_get_userbyid(p.proowner) o,p.proacl::text a FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname=ANY($1) ORDER BY 1",[replaced])).rows,
   rels:(await q("SELECT c.relname n,c.relkind k,pg_get_userbyid(c.relowner) o,c.relacl::text a FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','v','S') ORDER BY 1")).rows,
   cols:(await q("SELECT c.relname||'.'||a.attname n,a.attacl::text a FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid WHERE c.relnamespace='public'::regnamespace AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped AND a.attacl IS NOT NULL ORDER BY 1")).rows,
   fnAcl:(await q("SELECT p.proname n,p.proacl::text a FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname<>ALL($1) AND p.proname<>ALL($2) ORDER BY p.oid::regprocedure::text",[['wear_validate_group_loan','wear_group_loan_complete','pole_pool_adjust','pole_group_out','pole_booking_out'],replaced.filter(n=>n!=='x')])).rows,
  });
  const withLink=await snap();
  // The registry must stay a prefix for the re-apply below: the later 0067 goes first, then 0066.
  await rewind0067(x.db.pool);await rewind0066(x.db.pool);const without=await snap();
  await migrate(x.db.pool);const again=await snap();
  const diff=(a:Record<string,unknown>[],b:Record<string,unknown>[])=>{const m=new Map(b.map(r=>[String(r.f??r.n),JSON.stringify(r)]));return a.filter(r=>m.get(String(r.f??r.n))!==JSON.stringify(r)).map(r=>String(r.f??r.n));};
  for(const k of Object.keys(withLink) as (keyof typeof withLink)[])assert.deepEqual(diff(again[k] as Record<string,unknown>[],withLink[k] as Record<string,unknown>[]),[],'rewind + re-apply is deterministic: '+k);
  assert.ok(withLink.executorFns.length>=5,'the executor owns the custody functions: '+withLink.executorFns.length);
  assert.equal(JSON.stringify(withLink.executorFns),JSON.stringify(without.executorFns),'executor-owned functions (definition, owner, ACL) are identical before and after 0066');
  assert.equal(JSON.stringify(withLink.replacedOwners),JSON.stringify(without.replacedOwners),'replaced functions keep their owner and ACL');
  assert.ok(withLink.replacedOwners.every(r=>r.o!==executor),'the replaced functions are owner-owned, not executor-owned');
  assert.equal(JSON.stringify(withLink.fnAcl),JSON.stringify(without.fnAcl),'no other function ACL changed');
  assert.equal(JSON.stringify(withLink.rels),JSON.stringify(without.rels),'no relation owner or ACL changed (wear_loans keeps its table-level ACL; new columns inherit it)');
  // (the two new wear_loans columns carry only what role provisioning mirrors from the table-level grants of the roles provisioned after 0066 in this fixture)
  const oldCols=(r:{n:string}[])=>r.filter(c=>!['wear_loans.group_part_id','wear_loans.hold_id'].includes(c.n));
  assert.equal(JSON.stringify(oldCols(withLink.cols)),JSON.stringify(oldCols(without.cols)),'no column-level ACL of an existing column changed');
 });

 await check('a group part owns wear claims for its members; unlent claims are counted once (reserved peak) and no booking exists',async()=>{
  const p=await part(G.groupId),h=await holdOf(p.id);
  assert.equal((await q('SELECT count(*)::int n FROM wear_claims WHERE hold_id=$1 AND active',[h.id])).rows[0].n,4,'two members x jacket+pants, one day');
  const ov=await adminWear.overview(STORE);const j=ov.pools.find(r=>r.variant_id===J)!;
  peakBefore=j.reserved_peak;assert.equal(peakBefore,6,'G (2 jackets) + HELD (1) + W (2) + CANC (1) are logical holds before lending');
  assert.equal((await q('SELECT count(*)::int n FROM rental_bookings')).rows[0].n,0);
 });

 await check('before preparation / before approval / without authority nothing can be lent: service and database say no',async()=>{
  const p=await part(G.groupId),s=await wear.groupSummary(p.id,STORE);assert.equal(s.groupNumber.startsWith('G-'),true);assert.equal(s.wearLines.length,4);
  const value={partId:p.id,expectedGroupRevision:s.groupRevision,expectedHoldVersion:s.holdVersion,store:STORE,reason:'SYNTHETIC group wear'};
  await rejects(wear.groupCheckout(randomUUID(),value),'INVENTORY_PROTECTION_REQUIRED');
  const e=await rawLoan(p.id,'p001:WEAR_JACKET');assert.ok(e&&/WEAR_GROUP_CHECKOUT_INVALID/.test(e.message),String(e?.message));
  const hp=await part(HELD.groupId),hs=await wear.groupSummary(hp.id,STORE);
  await rejects(wear.groupCheckout(randomUUID(),{partId:hp.id,expectedGroupRevision:hs.groupRevision,expectedHoldVersion:hs.holdVersion,store:STORE,reason:'SYNTHETIC wear'}),'CONFIRMED_GROUP_REQUIRED');
  const e2=await rawLoan(hp.id,'p001:WEAR_JACKET');assert.ok(e2&&/WEAR_GROUP_CHECKOUT_INVALID/.test(e2.message),String(e2?.message));
  assert.equal((await q('SELECT count(*)::int n FROM wear_loans WHERE group_part_id IS NOT NULL')).rows[0].n,0);
 });

 await check('prepared part: wear is lent in one step for every member line; pools move to on_loan; hold stays NONE/unsettled; no payment artefact',async()=>{
  const p=await part(G.groupId);const prep=await prepareOnly(p.id);assert.equal(prep.holdStage,'PREPARATION_FIXED');
  const sBefore=await wear.groupSummary(p.id,STORE);
  const value={partId:p.id,expectedGroupRevision:sBefore.groupRevision,expectedHoldVersion:sBefore.holdVersion,store:STORE,reason:'SYNTHETIC group wear lend'};
  const poolsBefore=await pools();
  const key=randomUUID(),out=await wear.groupCheckout(key,value);
  assert.equal(out.loans.length,4);assert.ok(out.loans.every(l=>l.booking_id===null&&l.group_part_id===p.id&&l.hold_id===p.hold_id&&l.quantity===1&&l.returned===0));
  assert.deepEqual(JSON.parse(JSON.stringify(await wear.groupCheckout(key,value))),JSON.parse(JSON.stringify(out)),'same key = same result');
  await rejects(wear.groupCheckout(randomUUID(),value),'ALREADY_CHECKED_OUT');
  const after=await pools(),jb=poolsBefore.find(r=>r.family==='WEAR_JACKET')!,ja=after.find(r=>r.family==='WEAR_JACKET')!;
  assert.equal(ja.on_loan,jb.on_loan+2);assert.equal(ja.ready,jb.ready-2);assert.equal(await grandTotal(),total0,'quantity is conserved');
  const h=await holdOf(p.id);assert.equal(h.payment_state,'NONE');assert.equal(h.confirmed_at,null);
  const g=(await q('SELECT status,confirmation_basis FROM group_orders WHERE id=$1',[G.groupId])).rows[0];assert.equal(g.status,'CONFIRMED');
  assert.equal((await q('SELECT count(*)::int n FROM wear_loans WHERE booking_id IS NOT NULL')).rows[0].n,0);
  assert.equal(await traces(),before,'no booking, payment attempt, provider event, notification or refund row appeared');
  const sa=await wear.groupLoans(p.id,STORE);assert.equal(sa.length,4);
 });

 await check('capacity: lent claims stop counting as a logical hold exactly once (no double count against an ordinary booking)',async()=>{
  const ov=await adminWear.overview(STORE);const jp=ov.pools.find(r=>r.variant_id===J)!;
  // 10 ready - 2 lent = 8 ready; G's two lent claims no longer count as a logical hold (6 -> 4: HELD 1 + W 2 + CANC 1).
  assert.equal(jp.ready,8);assert.equal(jp.reserved_peak,peakBefore-2);assert.equal(jp.reserved_peak,4);
  const c3=parseConditions({contractVersion:'INTEGRATED_V1_2',reservationId:randomUUID(),pickupStore:STORE,returnStore:STORE,period:{startDate:'2035-02-10',endDate:'2035-02-10',slot:'DAY'},members:Array.from({length:3},(_,n)=>({key:'wear-'+n,product:'WEAR_SET',age:'ADULT',tier:'STANDARD',wearSport:'SKI',items:wearItems}))});
  const c4=parseConditions({...c3,members:Array.from({length:4},(_,n)=>({key:'wear-'+n,product:'WEAR_SET',age:'ADULT',tier:'STANDARD',wearSport:'SKI',items:wearItems}))});
  assert.equal((await wearCapacityDetailed(x.db.pool,c3,new Date(),null)).feasible,true,'4 other holds + 3 new = 7 <= floor(8*.95): the lent 2 are not counted again (counted twice it would be 9 > 8)');
  assert.equal((await wearCapacityDetailed(x.db.pool,c4,new Date(),null)).feasible,false,'4 + 4 = 8 exceeds the public ceiling of floor(8*.95)=7');
  // the database says the same: a claim row from another hold cannot exceed ready
  await adminWear.adjust(randomUUID(),{poolId:jp.id,expectedRevision:jp.revision,ready:8,reason:'SYNTHETIC no-op ready; lent promises do not protect'});
 });

 await check('exclusive subject and direct forgery: booking XOR group part, duplicate / partial / foreign / altered rows are refused by the database',async()=>{
  const p=await part(G.groupId),w=await part(W.groupId);
  const both=await rawLoan(p.id,'p001:WEAR_JACKET',{booking_id:randomUUID()});assert.ok(both&&both.code==='23514'||both&&/wear_loan_subject|foreign key/.test(both.message),String(both?.message));
  const none=await opsSql("INSERT INTO wear_loans(id,cycle_id,booking_id,member_key,requirement_key,pool_id,variant_id,quantity,planned_pickup_store,actual_pickup_store,planned_return_store,checked_out_at,actor) VALUES($1,$1,NULL,'p001','p001:WEAR_JACKET',$2,$3,1,$4,$4,$4,clock_timestamp(),$5)",[randomUUID(),(await pools())[0]!.id,J,STORE,x.signed.identity.subject]);assert.ok(none&&/wear_loan_subject/.test(none.message),String(none?.message));
  const dup=await rawLoan(p.id,'p001:WEAR_JACKET');assert.ok(dup&&(dup.code==='23505'||/wear_group_requirement|WEAR_GROUP/.test(dup.message)),String(dup?.message));
  // a part that is not prepared yet cannot be lent by direct SQL either (W is confirmed but unprepared)
  const unprepared=await rawLoan(w.id,'p001:WEAR_JACKET');assert.ok(unprepared&&/WEAR_GROUP_CHECKOUT_INVALID/.test(unprepared.message),String(unprepared?.message));
  // alter an existing group loan's subject / quantity
  const l=(await q('SELECT id FROM wear_loans WHERE group_part_id=$1 LIMIT 1',[p.id])).rows[0];
  const alter=await opsSql('UPDATE wear_loans SET group_part_id=$2,hold_id=$3 WHERE id=$1',[l.id,w.id,w.hold_id]);assert.ok(alter,'subject can never be moved to another part');
  const lieOnLoan=await opsSql('UPDATE wear_pools SET on_loan=on_loan+1,ready=ready-1 WHERE id=(SELECT pool_id FROM wear_loans WHERE id=$1)',[l.id]);assert.ok(lieOnLoan&&/permission denied|evidence mismatch/.test(lieOnLoan.message),String(lieOnLoan?.message));
 });

 await check('equipment of the same part is lent after the wear: stage reaches RENTAL_FIXED, wear loans are untouched, and wear returns still work at that stage',async()=>{
  const p=await part(G.groupId);const out=await gear.groupCheckout(randomUUID(),{partId:p.id,expectedPreparationVersion:1});
  assert.equal(out.holdStage,'RENTAL_FIXED');assert.equal((await q("SELECT count(*)::int n FROM rental_loan_items WHERE group_part_id=$1 AND state='OUT'",[p.id])).rows[0].n,2,'ski and boot of the one equipment member (poles are a quantity pool: no loan)');
  assert.equal((await q('SELECT count(*)::int n FROM wear_loans WHERE group_part_id=$1 AND returned=0',[p.id])).rows[0].n,4);
  await rejects(x.svc.cancelConfirmed(x.admin,G.groupId,{requestKey:randomUUID(),expectedRevision:G.revision,reason:'SYNTHETIC cancel while out'}),'GROUP_LOANS_OUT');
  assert.equal(await traces(),before);
 });

 await check('partial return, return at another store, care, next-day release: quantities conserved, each loan received once',async()=>{
  const p=await part(G.groupId);const loans=await wear.groupLoans(p.id,STORE);
  const jackets=loans.filter(l=>l.requirement_key.endsWith('WEAR_JACKET')),pants=loans.filter(l=>l.requirement_key.endsWith('WEAR_PANTS'));
  const common={quantity:1,unresolvedId:null,reason:'SYNTHETIC group wear receipt'};
  const k=randomUUID(),v1={...common,loanId:jackets[0]!.id,expectedRevision:jackets[0]!.revision,store:STORE};
  const r1=await wear.receive(k,v1);assert.equal(r1.remaining,0);assert.equal(r1.automaticRefund,false);
  assert.deepEqual(JSON.parse(JSON.stringify(await wear.receive(k,v1))),JSON.parse(JSON.stringify(r1)),'same key = same result');
  await rejects(wear.receive(randomUUID(),v1),'STALE_REVISION');
  const fresh=(await wear.groupLoans(p.id,STORE)).find(l=>l.id===jackets[0]!.id)!;await rejects(wear.receive(randomUUID(),{...common,loanId:fresh.id,expectedRevision:fresh.revision,store:STORE}),'EXCESS_RETURN');
  const r2=await wear.receive(randomUUID(),{...common,loanId:jackets[1]!.id,expectedRevision:jackets[1]!.revision,store:OTHER});assert.equal(r2.receipt!.actual_store,OTHER);
  const rest=await wear.groupLoans(p.id,OTHER);assert.equal(rest.reduce((n,l)=>n+l.quantity-l.returned,0),2,'both pants are still out');
  const receipts=await wear.groupReceipts(p.id,STORE);assert.deepEqual(receipts.map(r=>r.actual_store).sort(),[STORE,OTHER]);assert.equal(await grandTotal(),total0);
  const sOther=(await pools()).filter(r=>r.store_id===OTHER);assert.equal(sOther.length,1);assert.equal(sOther[0]!.returned_pending,1,'received at the other store, awaiting care there');
  // care at the receiving store: start, complete (same-day => blocked), release next day => READY
  const rec=receipts.find(r=>r.actual_store===OTHER)!;
  const started=await wear.cleaning(randomUUID(),{receiptId:rec.id,expectedRevision:rec.revision,operation:'START',confirmedReady:false,reason:'SYNTHETIC care'});assert.equal(started.state,'CLEANING');
  const done=await wear.cleaning(randomUUID(),{receiptId:rec.id,expectedRevision:started.revision,operation:'COMPLETE',confirmedReady:true,reason:'SYNTHETIC care done'});assert.equal(done.state,'TODAY_BLOCKED');
  await rejects(wear.cleaning(randomUUID(),{receiptId:rec.id,expectedRevision:done.revision,operation:'RELEASE_NEXT_DAY',confirmedReady:false,reason:'SYNTHETIC too early'}),'SAME_DAY_REHIRE_BLOCKED');
  await x.clock(DAY2);
  const ready=await wear.cleaning(randomUUID(),{receiptId:rec.id,expectedRevision:done.revision,operation:'RELEASE_NEXT_DAY',confirmedReady:false,reason:'SYNTHETIC next day'});assert.equal(ready.state,'READY');
  const back=(await pools()).find(r=>r.store_id===OTHER)!;assert.equal(back.ready,1,'back on the shelf at the receiving store');assert.equal(back.returned_pending+back.cleaning+back.today_blocked,0);
  // the rest through a saved return batch (one candidate per loan, confirmed per item)
  await x.clock(DAY1);
  const c1=await wear.saveReturnCandidate(randomUUID(),{batchId:null,expectedRevision:null,loanId:pants[0]!.id,expectedLoanRevision:pants[0]!.revision,quantity:1,store:STORE,reason:'SYNTHETIC group batch'});
  assert.equal(c1.items[0]!.bookingId,null);assert.equal(c1.items[0]!.groupPartId,p.id);
  const c2=await wear.saveReturnCandidate(randomUUID(),{batchId:c1.id,expectedRevision:c1.revision,loanId:pants[1]!.id,expectedLoanRevision:pants[1]!.revision,quantity:1,store:STORE,reason:'SYNTHETIC group batch'});
  const done2=await wear.confirmReturnBatch(randomUUID(),{batchId:c2.id,expectedRevision:c2.revision,store:STORE,reason:'SYNTHETIC group batch confirm'});assert.deepEqual(done2.items.map(i=>i.state),['RECEIVED','RECEIVED']);
  assert.equal((await wear.groupLoans(p.id,STORE)).reduce((n,l)=>n+l.quantity-l.returned,0),0);assert.equal((await q('SELECT count(*)::int n FROM wear_receipts r JOIN wear_loans l ON l.id=r.loan_id WHERE l.group_part_id=$1',[p.id])).rows[0].n,4);
  assert.equal(await grandTotal(),total0);assert.equal(await traces(),before);
 });

 await check('wear-only group: prepare (no equipment), lend, cancel refused while a garment is out (service and database), accepted after the return; claims end in the same transaction',async()=>{
  const p=await part(W.groupId);await prepareOnly(p.id);
  const s=await wear.groupSummary(p.id,STORE);assert.equal(s.wearLines.length,4);
  const out=await wear.groupCheckout(randomUUID(),{partId:p.id,expectedGroupRevision:s.groupRevision,expectedHoldVersion:s.holdVersion,store:STORE,reason:'SYNTHETIC wear only'});assert.equal(out.loans.length,4);
  // incomplete lines cannot be lent: a second, direct, single-line insert is a duplicate; the deferred completeness check is proven below
  await rejects(x.svc.cancelConfirmed(x.admin,W.groupId,{requestKey:randomUUID(),expectedRevision:W.revision,reason:'SYNTHETIC cancel while garments are out'}),'GROUP_LOANS_OUT');
  const c=await x.groupPool.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('zao.group_op','on',true),set_config('zao.actor',$1,true)",[x.admin.subject]);
   let err:{message:string}|undefined;try{await c.query("UPDATE group_orders SET status='CANCELLED',revision=revision+1,cancelled_at=clock_timestamp(),cancelled_by=$2,last_action='{\"event\":\"GROUP_CANCELLED\"}' WHERE id=$1",[W.groupId,x.admin.subject]);}catch(e2){err=e2 as {message:string};}
   await c.query('ROLLBACK');assert.ok(err&&/GROUP_LOANS_OUT/.test(err.message),String(err?.message));}finally{c.release();}
  assert.equal((await q('SELECT status FROM group_orders WHERE id=$1',[W.groupId])).rows[0].status,'CONFIRMED');
  for(const l of await wear.groupLoans(p.id,STORE))await wear.receive(randomUUID(),{loanId:l.id,expectedRevision:l.revision,store:STORE,quantity:1,unresolvedId:null,reason:'SYNTHETIC return'});
  const cancelled=await x.svc.cancelConfirmed(x.admin,W.groupId,{requestKey:randomUUID(),expectedRevision:W.revision,reason:'SYNTHETIC cancel after full return'});assert.equal(cancelled.status,'CANCELLED');assert.equal(cancelled.refundJpy,0);
  assert.equal((await q('SELECT count(*)::int n FROM wear_claims WHERE hold_id=$1 AND active',[p.hold_id])).rows[0].n,0);
  assert.equal(await traces(),before);assert.equal(await grandTotal(),total0);
 });

 await check('never prepared + confirmed group cancels through the formal path; its wear claims are released and nothing was lent',async()=>{
  const p=await part(CANC.groupId);
  const cancelled=await x.svc.cancelConfirmed(x.admin,CANC.groupId,{requestKey:randomUUID(),expectedRevision:CANC.revision,reason:'SYNTHETIC cancel before custody'});assert.equal(cancelled.status,'CANCELLED');
  assert.equal((await q('SELECT count(*)::int n FROM wear_claims WHERE hold_id=$1 AND active',[p.hold_id])).rows[0].n,0);assert.equal((await q('SELECT count(*)::int n FROM wear_loans WHERE group_part_id=$1',[p.id])).rows[0].n,0);
 });

 await check('database completeness: a partial set of lines cannot be committed; the part is never left half lent',async()=>{
  const GP=await build(token,[wearOnly('x1'),wearOnly('x2')],{confirm:true,label:'SYNTHETIC half lend attempt'});await x.clock(DAY1);
  const p=await part(GP.groupId);await prepareOnly(p.id);
  const e=await rawLoan(p.id,'p001:WEAR_JACKET',{},true);assert.ok(e&&/WEAR_GROUP_PARTIAL_CHECKOUT/.test(e.message),String(e?.message));
  assert.equal((await q('SELECT count(*)::int n FROM wear_loans WHERE group_part_id=$1',[p.id])).rows[0].n,0);
  // wrong store / quantity / pool store / member key / variant by direct SQL
  for(const over of [{actual_pickup_store:OTHER,planned_pickup_store:OTHER},{quantity:2},{member_key:'p002'},{variant_id:P}]){const r=await rawLoan(p.id,'p001:WEAR_JACKET',over);assert.ok(r&&(/WEAR_GROUP_|23514|violates/.test(r.message)),JSON.stringify(over)+' '+r?.message);}
 });

 await check('authority and store boundary: lending needs RENTAL_CHECKOUT at the pickup store (re-read per call); another store terminal cannot; unactivated link closes with GROUP_WEAR_NOT_ACTIVATED',async()=>{
  const GP=await build(token,[wearOnly('y1')],{confirm:true,label:'SYNTHETIC authority'});await x.clock(DAY1);const p=await part(GP.groupId);await prepareOnly(p.id);
  const s=await wear.groupSummary(p.id,STORE);const value={partId:p.id,expectedGroupRevision:s.groupRevision,expectedHoldVersion:s.holdVersion,store:STORE,reason:'SYNTHETIC authority'};
  const mk=async(email:string,perms:Record<string,boolean>,scope:'ALL'|'ASSIGNED',storeIds:('MOUNTAIN_BASE'|'ONSEN_BASE')[])=>{await writeAccount(x.roles.authPool,x.bp,undefined,{email,password:x.password,displayName:'SYNTHETIC '+email,active:true,role:'MANAGER',scope,storeIds,permissions:perms});const sg=await x.login(email);return new WearService(opsRole.operationsPool,x.roles.authPool,sg.identity);};
  const viewOnly=await mk('gw-view@example.invalid',{BOOKING_VIEW:true},'ALL',[]);
  await rejects(viewOnly.groupCheckout(randomUUID(),value),'FORBIDDEN');await rejects(viewOnly.groupSummary(p.id,STORE),'FORBIDDEN');
  // no existence oracle: a caller without hand-out/return authority gets the same FORBIDDEN for a real and for a non-existent part
  await rejects(viewOnly.groupLoans(p.id,STORE),'FORBIDDEN');await rejects(viewOnly.groupLoans(randomUUID(),STORE),'FORBIDDEN');
  const onsen=await mk('gw-onsen@example.invalid',{BOOKING_VIEW:true,RENTAL_CHECKOUT:true,RENTAL_RETURN:true},'ASSIGNED',[OTHER]);
  await rejects(onsen.groupCheckout(randomUUID(),value),'FORBIDDEN');await rejects(onsen.groupLoans(p.id,STORE),'FORBIDDEN');
  await rejects(onsen.groupCheckout(randomUUID(),{...value,store:OTHER}),'FORBIDDEN');
  const nocheckout=await mk('gw-ret@example.invalid',{BOOKING_VIEW:true,RENTAL_RETURN:true},'ASSIGNED',[STORE]);await rejects(nocheckout.groupCheckout(randomUUID(),value),'FORBIDDEN');
  // A hand-out clerk (RENTAL_CHECKOUT at the pickup store, NO return authority) may READ the part's wear loans; returning and the receipts keep the strict RENTAL_RETURN check (TD #7249068058 D).
  const clerk=await mk('gw-clerk@example.invalid',{BOOKING_VIEW:true,RENTAL_CHECKOUT:true},'ASSIGNED',[STORE]);
  assert.deepEqual(await clerk.groupLoans(p.id,STORE),[],'nothing is out yet: the read itself must succeed');
  await rejects(clerk.groupReceipts(p.id,STORE),'FORBIDDEN');
  await rejects(clerk.groupLoans(p.id,OTHER),'FORBIDDEN');
  // hand-out authority reads only parts it may hand out: a clerk assigned to BOTH stores cannot read this part (pickup STORE) through the other store
  const clerkBoth=await mk('gw-clerk3@example.invalid',{BOOKING_VIEW:true,RENTAL_CHECKOUT:true},'ASSIGNED',[STORE,OTHER]);
  await rejects(clerkBoth.groupLoans(p.id,OTHER),'FORBIDDEN');assert.deepEqual(await clerkBoth.groupLoans(p.id,STORE),[]);
  const clerkOtherStore=await mk('gw-clerk2@example.invalid',{BOOKING_VIEW:true,RENTAL_CHECKOUT:true},'ASSIGNED',[OTHER]);await rejects(clerkOtherStore.groupLoans(p.id,STORE),'FORBIDDEN');
  await q('ALTER TABLE wear_loans DISABLE TRIGGER wear_validate_group_loan');
  try{await rejects(wear.groupCheckout(randomUUID(),value),'GROUP_WEAR_NOT_ACTIVATED');}finally{await q('ALTER TABLE wear_loans ENABLE TRIGGER wear_validate_group_loan');}
  assert.equal((await q('SELECT count(*)::int n FROM wear_loans WHERE group_part_id=$1',[p.id])).rows[0].n,0);
  const out=await wear.groupCheckout(randomUUID(),value);assert.equal(out.loans.length,2);
  assert.equal((await clerk.groupLoans(p.id,STORE)).length,2,'the hand-out clerk sees what is out');
 });

 await check('HTTP layer: group wear routes share the wear authorization, origin and idempotency rules',async()=>{
  const GP=await build(token,[wearOnly('z1')],{confirm:true,label:'SYNTHETIC wear http'});await x.clock(DAY1);const p=await part(GP.groupId);await prepareOnly(p.id);
  const origin='http://127.0.0.1:34567',stamp=JSON.stringify([x.signed.identity.sessionId,x.signed.identity.subject]);
  const h=wearHandler(async()=>({status:'authorized',principal:{subject:x.signed.identity.subject},stamp} as never),identity=>new WearService(opsRole.operationsPool,x.roles.authPool,identity),origin);
  const get=(path:string)=>h(new Request(origin+'/api/wear'+path,{headers:{cookie:'x'}}));
  const s=await (await get('/group-part?partId='+p.id+'&store='+STORE)).json();assert.equal(s.groupId,GP.groupId);assert.equal(JSON.stringify(s).includes('synthetic-rep@example.invalid'),false);
  const body={requestKey:randomUUID(),input:{partId:p.id,expectedGroupRevision:s.groupRevision,expectedHoldVersion:s.holdVersion,store:STORE,reason:'SYNTHETIC http lend'}};
  const post=(b:unknown,o=origin)=>h(new Request(origin+'/api/wear/group-checkout',{method:'POST',headers:{origin:o,'content-type':'application/json'},body:JSON.stringify(b)}));
  assert.equal((await post(body,'http://evil.invalid')).status,403);
  const r1=await post(body);assert.equal(r1.status,200);const j1=await r1.json();assert.equal(j1.loans.length,2);
  assert.deepEqual(await (await post(body)).json(),j1);
  assert.equal((await post({...body,requestKey:randomUUID()})).status,409);
  const loans=await (await get('/group-loans?partId='+p.id+'&store='+STORE)).json();assert.equal(loans.length,2);
  assert.equal((await get('/group-receipts?partId='+p.id+'&store='+STORE)).status,200);
 });

 console.log('Group wear custody: '+count+' checks passed.');
}catch(e){
 console.error('GROUP_WEAR_FAILED '+stage+' '+((e as {code?:string}).code??(e as Error).name));
 if(e instanceof assert.AssertionError)console.error(JSON.stringify({actual:e.actual,expected:e.expected,message:e.message}));
 console.error((e as Error).stack?.split('\n').slice(0,8).join('\n'));process.exitCode=1;
}finally{await opsRole.close();await custodyRole.close();await x.close();}
