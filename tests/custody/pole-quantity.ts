import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {flowFixture} from '../flow/fixture';
import {syntheticPreparation} from './preparation-fixture';
import {CustodyService} from '../../packages/core/src/rental/custody-service';
import {provisionOperationsRole} from '../../scripts/operations-roles';
import {OperationsContext} from '../../packages/core/src/operations/context';
import {OrdersService} from '../../packages/core/src/operations/orders-service';
import {skiSet,skiBoots} from '../inventory/fixture';
import type {HoldConditions} from '../../packages/contracts/src/hold';
import {poleHandoverOf} from '../../packages/contracts/src/preparation';

// Issue #47 (TD #7332229813): a pole is a QUANTITY pool. Its hand-over and return are recorded as quantity events of the promise (no loan row, no individual), the order status reads them, and nothing here moves stock.
// Production composition: the custody routes run through the operations role. Synthetic local PostgreSQL only.
const x=await flowFixture();let ops:Awaited<ReturnType<typeof provisionOperationsRole>>|undefined,stage='setup',count=0,failed=false;
async function check(name:string,fn:()=>Promise<void>){stage=name;await fn();count++;console.log('PASS '+name);}
const bufferOverride={reason:'SYNTHETIC pole quantity test'};
try{
 ops=await provisionOperationsRole(x.db.pool,x.db.identity);
 const svc=new CustodyService(ops.operationsPool,x.roles.authPool,x.signed.identity),orders=new OrdersService(new OperationsContext(ops.operationsPool,x.roles.authPool,x.signed.identity));
 const start=async(c:HoldConditions)=>{const d=await x.draft(undefined,c,bufferOverride);await x.service.startPayment(d.booking.id,randomUUID());return d;};
 const prepare=async(id:string)=>{const v=await svc.checkoutView(id);return svc.prepare(randomUUID(),{bookingId:id,expectedBookingVersion:v.bookingVersion,expectedHoldVersion:v.holdVersion,selections:v.items.map(i=>({requirementKey:i.requirement_key,assetId:i.asset_id,poleId:i.pole_id})),fitEvidence:syntheticPreparation(v)});};
 const statusOf=async(id:string)=>(await orders.list({stores:['MOUNTAIN_BASE'],search:id.slice(0,8)})).rows.find(r=>r.id===id)!.status;
 const q=(s:string,p:unknown[]=[])=>x.db.pool.query(s,p);
 await x.clock('2035-02-03T10:00:00+09:00');

 await check('a ski + boots + pole set: checkout lends the two tracked items and records the pole as a quantity hand-over; the order reads PICKED_UP (not "partly"), then RETURNED after the pole is received',async()=>{
  const c=skiSet('2035-02-03');c.contractVersion='INTEGRATED_V1_4';c.members[0]!.items.find(i=>i.family==='POLE')!.variantIds=[];
  const d=await start(c);const prepared=await prepare(d.booking.id);assert.equal(prepared.preparationValid,true);
  assert.equal(prepared.poleGuide?.persons,1,'the staff screen shows how many people take poles');
  const out=await svc.checkout(randomUUID(),{bookingId:d.booking.id,expectedPreparationVersion:1});
  assert.equal(out.loans.length,2,'ski and boots are lent as individuals; the pole has no loan row');
  const hv=poleHandoverOf(out.preparation!.fit_evidence);assert.deepEqual(hv.map(e=>[e.key,e.state]),[['person-a:POLE','OUT']]);
  await assert.rejects(svc.checkout(randomUUID(),{bookingId:d.booking.id,expectedPreparationVersion:1}),{code:'ALREADY_CHECKED_OUT'});
  assert.equal(await statusOf(d.booking.id),'PICKED_UP','all three requirements are with the customer');
  // return the two tracked items first: the pole is still out, so the order is still partly returned
  for(const l of out.loans){let b=await svc.createBatch(randomUUID(),'MOUNTAIN_BASE');b=await svc.scan(randomUUID(),{batchId:b.id,expectedVersion:b.version,assetId:l.asset_id,poleLoanId:null});await svc.confirm(randomUUID(),{batchId:b.id,expectedVersion:b.version});}
  assert.equal(await statusOf(d.booking.id),'PARTIALLY_RETURNED','the pole quantity is still out');
  const back=await svc.poleReturn(randomUUID(),{bookingId:d.booking.id,partId:null,requirementKey:'person-a:POLE',store:'MOUNTAIN_BASE',expectedVersion:out.preparation!.version});
  assert.equal(back.poleHandover[0]!.state,'RETURNED');assert.equal(back.poleHandover[0]!.returnedStore,'MOUNTAIN_BASE');assert.equal(back.version,out.preparation!.version+1);
  await assert.rejects(svc.poleReturn(randomUUID(),{bookingId:d.booking.id,partId:null,requirementKey:'person-a:POLE',store:'MOUNTAIN_BASE',expectedVersion:back.version}),{code:'ALREADY_RETURNED'});
  assert.notEqual(await statusOf(d.booking.id),'PARTIALLY_RETURNED','nothing is out any more');
  assert.equal((await q("SELECT count(*)::int n FROM rental_loan_items WHERE booking_id=$1 AND family='POLE'",[d.booking.id])).rows[0].n,0,'no pole loan row was ever created');
 });

 await check('a pole-only booking (stock single item): prepared, handed over with the stage move, shows OUT, is not completable as "no pickup", and is returned by one staff action',async()=>{
  const c=skiBoots('2035-02-03');c.members[0]!.items=[{family:'POLE',variantIds:[]}];c.members[0]!.product='SINGLE';
  const d=await start(c);const prepared=await prepare(d.booking.id);assert.equal(prepared.preparationValid,true);assert.equal(prepared.items.length,0,'no tracked item');
  assert.equal(await statusOf(d.booking.id),'RESERVED');
  const out=await svc.checkout(randomUUID(),{bookingId:d.booking.id,expectedPreparationVersion:1});
  assert.equal(out.loans.length,0);assert.equal(poleHandoverOf(out.preparation!.fit_evidence).length,1);
  assert.equal((await q('SELECT allocation_stage FROM inventory_holds WHERE id=(SELECT hold_id FROM rental_bookings WHERE id=$1)',[d.booking.id])).rows[0].allocation_stage,'RENTAL_FIXED');
  assert.equal(await statusOf(d.booking.id),'PICKED_UP','a handed-over pole is picked up');
  await assert.rejects(svc.completeNoPickup(randomUUID(),{bookingId:d.booking.id}),{code:'NO_PICKUP_NOT_ELIGIBLE'});
  await svc.poleReturn(randomUUID(),{bookingId:d.booking.id,partId:null,requirementKey:'person-a:POLE',store:'MOUNTAIN_BASE',expectedVersion:out.preparation!.version});
  assert.equal(await statusOf(d.booking.id),'RETURNED','everything is back');
 });

 await check('the pole return needs the return permission at that station and a real station; a stale version or a foreign key is refused',async()=>{
  const c=skiBoots('2035-02-03');c.members[0]!.items=[{family:'POLE',variantIds:[]}];c.members[0]!.product='SINGLE';
  const d=await start(c);await prepare(d.booking.id);const out=await svc.checkout(randomUUID(),{bookingId:d.booking.id,expectedPreparationVersion:1});
  const base={bookingId:d.booking.id,partId:null,requirementKey:'person-a:POLE',store:'MOUNTAIN_BASE',expectedVersion:out.preparation!.version};
  await assert.rejects(svc.poleReturn(randomUUID(),{...base,expectedVersion:base.expectedVersion+5}),{code:'STALE_VERSION'});
  await assert.rejects(svc.poleReturn(randomUUID(),{...base,requirementKey:'person-z:POLE'}),{code:'NOT_FOUND'});
  const pv=await svc.poleView('booking',d.booking.id,'MOUNTAIN_BASE');assert.deepEqual(pv.poleHandover.map(e=>[e.key,e.state]),[['person-a:POLE','OUT']]);assert.equal(pv.version,base.expectedVersion,'a return station reads the hand-over with only the return permission');
  await assert.rejects(svc.poleReturn(randomUUID(),{...base,store:'NOWHERE'}));
  await assert.rejects(svc.poleReturn(randomUUID(),{...base,partId:randomUUID()}),{code:'INVALID_POLE_RETURN'});
  await assert.rejects(svc.poleReturn(randomUUID(),{...base,requirementKey:'person-a:SKI'}),{code:'INVALID_POLE_RETURN'});
  const key=randomUUID(),r1=await svc.poleReturn(key,base);assert.deepEqual(await svc.poleReturn(key,base),r1,'the same saved request answers the same');
  await assert.rejects(svc.poleReturn(key,{...base,store:'ONSEN_BASE'}),{code:'IDEMPOTENCY_MISMATCH'});
 });
 await check('two terminals returning the same pole at once: exactly one succeeds, the other is refused (row lock), and the record is written once',async()=>{
  const c=skiBoots('2035-02-03');c.members[0]!.items=[{family:'POLE',variantIds:[]}];c.members[0]!.product='SINGLE';
  const d=await start(c);await prepare(d.booking.id);const out=await svc.checkout(randomUUID(),{bookingId:d.booking.id,expectedPreparationVersion:1});
  const base={bookingId:d.booking.id,partId:null,requirementKey:'person-a:POLE',store:'MOUNTAIN_BASE',expectedVersion:out.preparation!.version};
  const r=await Promise.allSettled([svc.poleReturn(randomUUID(),base),svc.poleReturn(randomUUID(),base)]);
  assert.equal(r.filter(x2=>x2.status==='fulfilled').length,1);assert.equal(r.filter(x2=>x2.status==='rejected').length,1);
  const ev=(await q('SELECT fit_evidence FROM rental_preparations WHERE id=$1',[d.booking.id])).rows[0].fit_evidence;assert.equal(poleHandoverOf(ev).filter(e=>e.state==='RETURNED').length,1);
 });
 const LINKED=process.env.ZAO_TEST_CUSTODY_LINK!=='0';
 await check('quantity protection: an unreturned pole keeps the pool occupied after its due time; an early return frees the rest of the contract; a return after the contract changes nothing',async()=>{
  if(!LINKED)return; // the aggregate functions read the group custody tables (0065); the core-only run rewinds 0065
  const adjust=async(from:string,to:string)=>Object.fromEntries((await q('SELECT day::text d,delta FROM pole_pool_adjust($1::date,$2::date,NULL)',[from,to])).rows.map(r=>[r.d,Number(r.delta)]));
  const c=skiBoots('2035-02-03');c.members[0]!.items=[{family:'POLE',variantIds:[]}];c.members[0]!.product='SINGLE';
  const d=await start(c);await prepare(d.booking.id);const out=await svc.checkout(randomUUID(),{bookingId:d.booking.id,expectedPreparationVersion:1});
  assert.deepEqual(await adjust('2035-02-03','2035-02-06'),{},'before the due time the date-derived reservation is all there is');
  await x.clock('2035-02-04T09:00:00+09:00');
  const late=await adjust('2035-02-03','2035-02-06');assert.deepEqual(late,{'2035-02-04':1,'2035-02-05':1,'2035-02-06':1},'out and overdue: one unit per later day');
  await svc.poleReturn(randomUUID(),{bookingId:d.booking.id,partId:null,requirementKey:'person-a:POLE',store:'MOUNTAIN_BASE',expectedVersion:out.preparation!.version});
  assert.deepEqual(await adjust('2035-02-03','2035-02-06'),{},'received: the overdue occupation ends');
 });
 await check('early return in a multi-day contract frees the pole for the days after the return day',async()=>{
  if(!LINKED)return;
  const c=skiBoots('2035-02-10');c.period={startDate:'2035-02-10',endDate:'2035-02-13',slot:'MULTIDAY'} as HoldConditions['period'];c.members[0]!.items=[{family:'POLE',variantIds:[]}];c.members[0]!.product='SINGLE';
  await x.clock('2035-02-09T10:00:00+09:00');const d=await start(c);await x.clock('2035-02-10T10:00:00+09:00');await prepare(d.booking.id);
  const out=await svc.checkout(randomUUID(),{bookingId:d.booking.id,expectedPreparationVersion:1});
  await x.clock('2035-02-11T10:00:00+09:00');
  await svc.poleReturn(randomUUID(),{bookingId:d.booking.id,partId:null,requirementKey:'person-a:POLE',store:'MOUNTAIN_BASE',expectedVersion:out.preparation!.version});
  const adj=Object.fromEntries((await q("SELECT day::text d,delta FROM pole_pool_adjust('2035-02-09','2035-02-15',NULL)")).rows.map(r=>[r.d,Number(r.delta)]));
  assert.deepEqual(adj,{'2035-02-12':-1,'2035-02-13':-1},'returned on the 11th: the 12th and 13th are free again');
 });
 await check('a booking whose pole is still OUT cannot be cancelled online (a pole-only booking, or a set whose other items are back): staff are required; after the return the cancellation is allowed again',async()=>{
  const c=skiBoots('2035-02-12');c.members[0]!.items=[{family:'POLE',variantIds:[]}];c.members[0]!.product='SINGLE';
  await x.clock('2035-02-12T10:00:00+09:00');const d=await start(c);await prepare(d.booking.id);const out=await svc.checkout(randomUUID(),{bookingId:d.booking.id,expectedPreparationVersion:1});
  await assert.rejects(x.service.cancellationPreview(d.booking.id),{code:'FLOW_CONFLICT'},'CANCELLATION_REQUIRES_STAFF surfaces as a conflict');
  await svc.poleReturn(randomUUID(),{bookingId:d.booking.id,partId:null,requirementKey:'person-a:POLE',store:'MOUNTAIN_BASE',expectedVersion:out.preparation!.version});
  const p=await x.service.cancellationPreview(d.booking.id);assert.ok(p.previewHash,'the preview is available once nothing is out');
 });
}catch(e){failed=true;console.error('FAILED at: '+stage);throw e;}finally{await ops?.close();await x.close();}
if(!failed)console.log(`Pole quantity custody: ${count} checks PASS`);
