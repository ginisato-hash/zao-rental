import {syntheticLegalReady} from '../fixtures/approved-legal';
import {currentRentalTerms} from '../../packages/core/src/content/rental-terms';
import assert from 'node:assert/strict';
import {mock} from 'node:test';
import type {ProductionConfiguration} from '../../packages/auth/src/production-config';
import type {GuestBookingService as GuestService} from '../../packages/core/src/guest/service';
import type {PaymentRequest,PaymentObservation} from '../../packages/contracts/src/rental-flow';
// Only the already-issued identity lookup is a local test double. No test issuer,
// host override or relaxed gate is added to product code. The real issuer's reject
// tests remain independent; actual pinned-host admission requires hosted acceptance.
const identity=Object.freeze({kind:'EXACT_PRODUCTION_IDENTITY' as const});let config:Readonly<ProductionConfiguration>;
const identityModule=await import('../../packages/auth/src/production-identity');
const identityMock=mock.module(new URL('../../packages/auth/src/production-identity.ts',import.meta.url).href,{namedExports:{...identityModule,exactProductionIdentityConfiguration:(value:unknown)=>value===identity?config:identityModule.exactProductionIdentityConfiguration(value as never)}});
const {normalProductionFixture}=await import('../readiness/normal-production-fixture');
const {productionConfiguration}=await import('../../packages/auth/src/production-config');
const {issueCommercialPriceAuthority}=await import('../../packages/core/src/pricing/commercial-price-authority');
const {GuestContexts}=await import('../../packages/core/src/guest/context');
const {GuestBookingService}=await import('../../packages/core/src/guest/service');
const {guestHandler}=await import('../../apps/web/src/lib/guest-http');
const {HoldService}=await import('../../packages/core/src/inventory/hold-service');
const {QuoteService}=await import('../../packages/core/src/pricing/quote-service');
const {RecommendationService}=await import('../../packages/core/src/recommendation/recommendation-service');
const {BookingService}=await import('../../packages/core/src/payment/booking-service');
const {registerWear}=await import('../wear/fixture');
const {LedgerService}=await import('../../packages/core/src/catalog/ledger-service');
const {WearService}=await import('../../packages/core/src/wear/service');
const {ledgerPrincipal}=await import('../../packages/auth/src/staff-auth');
const {verifyLedgerWrite}=await import('../../packages/auth/src/ledger-write-authority');
const {reconcileLedgerProtection}=await import('../../packages/core/src/catalog/reconcile-protection');
const x=await normalProductionFixture();let failed=false,stage='fixture',passed=0;
const check=async(name:string,fn:()=>Promise<void>)=>{stage=name;await fn();passed++;console.log('PASS '+name);};
type Draft=Awaited<ReturnType<GuestService['get']>>;
try{
 const original=productionConfiguration(x.input().configuration);
 config=productionConfiguration({...original,flags:{...original.flags,payment:true},payment:{provider:'SQUARE',environment:'PRODUCTION',merchantId:'SYNTHETIC-PREPARE-MERCHANT',locations:{MOUNTAIN_BASE:'SYNTHETIC-MOUNTAIN',ONSEN_BASE:'SYNTHETIC-ONSEN'}}});
 // The development flow role lacks the commercial book read used by source(); the
 // existing Production operations plan already grants it (terms acceptance: the 0061 customer grant set, re-checked at
 // payment start). Add them only in this owned fixture.
 await x.db.pool.query(`GRANT SELECT ON price_books,rental_terms_acceptances,rental_terms_reconsents TO ${x.flow.flowDb.user}`);
 const authority=issueCommercialPriceAuthority(identity),calls:PaymentRequest[]=[];
 const gateway={kind:'SQUARE_PRODUCTION' as const,async create(r:PaymentRequest):Promise<PaymentObservation>{calls.push(r);return {providerId:'synthetic-'+r.attemptId,referenceId:r.bookingId,idempotencyKey:r.idempotencyKey,merchantId:r.merchantId,locationId:r.locationId,amountJpy:r.amountJpy,currency:'JPY',status:'PENDING',updatedAt:x.now().toISOString(),completedAt:null};},async lookup(){throw Error('UNEXPECTED_PROVIDER_LOOKUP');}};
 const ledger=new LedgerService(x.roles.ledgerPool,ledgerPrincipal(x.principal),(c,s,a)=>verifyLedgerWrite(c,x.roles.authPool,x.signed.identity,s,a),(r,id,v)=>reconcileLedgerProtection(x.roles.transferPool,x.roles.authPool,x.signed.identity,r,id,v));
 const stock=await registerWear(ledger,new WearService(x.flow.flowPool,x.roles.authPool,x.signed.identity));
 const variants=await x.holds.recommendationCatalog(),catalog={revision:'synthetic-prepare',models:[],sizes:variants.filter(v=>['WEAR_JACKET','WEAR_PANTS'].includes(v.family)).map(v=>({key:v.id,label:v.size,variant:v}))};
 const contexts=new GuestContexts(x.guestRole.guestPool),origin='https://synthetic-prepare.invalid';
 const api=guestHandler(contexts,actor=>{const holds=new HoldService(x.roles.holdPool,actor),quotes=new QuoteService(x.roles.pricingPool,actor,undefined,authority),recommendations=new RecommendationService(x.roles.recommendationPool,actor,holds,quotes),booking=new BookingService(x.flow.flowPool,x.guestRole.guestPool,actor,gateway,null,identity);return new GuestBookingService(contexts,actor,recommendations,booking,async()=>catalog,undefined,syntheticLegalReady);},origin);
 let serial=3;
 async function fixture(){
  const c=await api(new Request(origin+'/api/guest/context',{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'}));assert.equal(c.status,201);
  const cookie=c.headers.getSetCookie().map(v=>v.split(';')[0]).join('; ');let d=(await c.json()).draft as Draft;
  const post=(path:string,body:unknown)=>api(new Request(origin+'/api/guest'+path,{method:'POST',headers:{origin,cookie,'content-type':'application/json'},body:JSON.stringify(body)}));
  const day='2035-02-'+String(serial++).padStart(2,'0'),input={pickupStore:'MOUNTAIN_BASE',returnStore:'MOUNTAIN_BASE',period:{startDate:day,endDate:day,slot:'DAY'},members:[{key:'person-1',sport:'WEAR',heightCm:null,footCm:null,adultAtStart:true,tier:'STANDARD',ski:null,poleSize:null,premiumModel:null,jacketSize:stock.selection.jacketVariantId,pantsSize:stock.selection.pantsVariantId,wearSport:'SKI'}]};
  for(const [path,body] of [['/draft',{draftId:d.id,expectedRevision:d.revision,input}],['/preview',null],['/selection',null]] as const){const response=await post(path,body??{draftId:d.id,expectedRevision:d.revision,...(path==='/selection'?{directions:{'person-1':'RECOMMENDED'},wantAdvance:false,couponCode:null,acceptedModelPolicy:true}:{})});assert.equal(response.status,200,JSON.stringify(await response.clone().json()));d=await response.json() as Draft;}
  const body={draftId:d.id,expectedRevision:d.revision,reviewHash:d.reviewHash,locale:'en',contact:{displayName:'SYNTHETIC Prepare',email:'synthetic-prepare@example.invalid',termsAccepted:true,terms:{...currentRentalTerms(),locale:'en'},accommodationName:'SYNTHETIC Zao Onsen Lodge' as unknown}};
  const counts=async()=>(await x.db.pool.query(`SELECT (SELECT count(*)::int FROM inventory_holds WHERE owner_id=g.actor_id) holds,(SELECT count(*)::int FROM price_quotes WHERE actor=g.actor_id) quotes,(SELECT count(*)::int FROM rental_bookings WHERE owner_id=g.actor_id) bookings,(SELECT count(*)::int FROM rental_payment_attempts WHERE actor=g.actor_id) attempts FROM guest_drafts d JOIN guest_contexts g ON g.id=d.context_id WHERE d.id=$1`,[d.id])).rows[0];
  const rows=async()=>(await x.db.pool.query(`SELECT b.id,b.hold_id,b.quote_id,b.state,b.mode,q.expires_at quote_expires,h.expires_at hold_expires,q.snapshot,q.snapshot_sha256 FROM guest_drafts d JOIN rental_bookings b ON b.id=d.booking_id JOIN price_quotes q ON q.id=b.quote_id JOIN inventory_holds h ON h.id=b.hold_id WHERE d.id=$1`,[d.id])).rows[0];
  return {post,body,counts,rows};
 }
 const f=await fixture();
 await check('payment material, stale revision and wrong reviewHash reject before stock mutation',async()=>{
  for(const extra of [{paymentSource:'synthetic-source'},{paid:true},{providerId:'synthetic-id'},{status:'COMPLETED'},{providerObservation:{status:'COMPLETED'}}])assert.equal((await f.post('/prepare-payment',{...f.body,...extra})).status,422);
  for(const [patch,code] of [[{expectedRevision:f.body.expectedRevision-1},'STALE_DRAFT'],[{reviewHash:'wrong'},'PRICE_REVIEW_REQUIRED']] as const){const r=await f.post('/prepare-payment',{...f.body,...patch});assert.equal(r.status,409);assert.equal((await r.json()).error,code);}
  assert.deepEqual(await f.counts(),{holds:0,quotes:0,bookings:0,attempts:0});assert.equal(calls.length,0);
 });
 await check('commercial prepare creates one real PG HOLD/approved quote/DRAFT booking, zero attempts/provider calls',async()=>{
  const r=await f.post('/prepare-payment',f.body);assert.equal(r.status,200,JSON.stringify(await r.clone().json()));const d=await r.json() as Draft;
  assert.equal(d.booking!.state,'DRAFT');assert.equal(d.booking!.mode,'SQUARE_PRODUCTION');assert.equal(d.hold!.state,'ACTIVE');assert.equal(d.quote!.chargeReady,true);assert.equal(d.quote!.snapshot.currency,'JPY');assert.equal((d.quote!.snapshot.commercialApproval as {revision:number}).revision,2);
  assert.deepEqual(await f.counts(),{holds:1,quotes:1,bookings:1,attempts:0});assert.equal(calls.length,0);
  // Terms acceptance is recorded in the booking-creation transaction with the server's time, the exact bundle and locale.
  const t=(await x.db.pool.query(`SELECT a.version,a.sha256,a.locale,abs(extract(epoch FROM a.accepted_at-b.created_at))<5 same_tx,p.policy_version FROM rental_terms_acceptances a JOIN rental_bookings b ON b.id=a.booking_id JOIN booking_cancellation_policies p ON p.booking_id=b.id WHERE b.id=$1`,[d.booking!.id])).rows;
  assert.deepEqual(t,[{version:currentRentalTerms().version,sha256:currentRentalTerms().sha256,locale:'en',same_tx:true,policy_version:'ZAO_CANCELLATION_V1'}]);
  await assert.rejects(x.db.pool.query('UPDATE rental_terms_acceptances SET locale=$1',['ja']));
 });
 await check('missing or outdated terms bundle is refused before any HOLD/booking/attempt',async()=>{
  const g=await fixture();
  for(const [terms,code] of [[undefined,'INVALID_INPUT'],[{...currentRentalTerms(),version:'ZAO_RENTAL_TERMS_V1',locale:'en'},'TERMS_VERSION_MISMATCH'],[{...currentRentalTerms(),sha256:'0'.repeat(64),locale:'en'},'TERMS_VERSION_MISMATCH']] as const){
   const {terms:_,...rest}=g.body.contact;void _;const r=await g.post('/prepare-payment',{...g.body,contact:terms?{...rest,terms}:rest});assert.notEqual(r.status,200);assert.equal((await r.json()).error,code);}
  assert.deepEqual(await g.counts(),{holds:0,quotes:0,bookings:0,attempts:0});assert.equal(calls.length,0);
 });
 await check('accommodation name (TD #7370809999): missing, blank, whitespace, wrong type, control characters and over-long are refused before any HOLD/booking/attempt',async()=>{
  const g=await fixture(),{accommodationName:_,...noPlace}=g.body.contact;void _;
  const cases:[unknown,string][]=[[undefined,'ACCOMMODATION_NAME_REQUIRED'],['','ACCOMMODATION_NAME_REQUIRED'],['   ','ACCOMMODATION_NAME_REQUIRED'],['\u3000','ACCOMMODATION_NAME_REQUIRED'],[null,'ACCOMMODATION_NAME_REQUIRED'],[7,'INVALID_ACCOMMODATION_NAME'],[['Lodge'],'INVALID_ACCOMMODATION_NAME'],['Lodge\nZao','INVALID_ACCOMMODATION_NAME'],['x'.repeat(121),'INVALID_ACCOMMODATION_NAME']];
  for(const [v,code] of cases){const r=await g.post('/prepare-payment',{...g.body,contact:v===undefined?noPlace:{...noPlace,accommodationName:v}});assert.equal(r.status,422,JSON.stringify(v));assert.equal((await r.json()).error,code,JSON.stringify(v));}
  for(const [v,code] of cases.slice(0,3)){const r=await g.post('/checkout',{...g.body,paymentSource:'synthetic-source',contact:v===undefined?noPlace:{...noPlace,accommodationName:v}});assert.equal(r.status,422);assert.equal((await r.json()).error,code);}
  assert.deepEqual(await g.counts(),{holds:0,quotes:0,bookings:0,attempts:0});assert.equal(calls.length,0);
  assert.equal((await x.db.pool.query("SELECT count(*)::int n FROM guest_drafts WHERE selection ? 'contact' AND selection->'contact'->>'displayName'='SYNTHETIC Prepare' AND NOT (selection->'contact' ? 'accommodationName')")).rows[0].n,0,'no draft keeps a contact without the name');
 });
 await check('accommodation name: a long Japanese name / the explicit day trip is stored once on the booking (trimmed), survives reload, and a changed name after the booking refuses',async()=>{
  const long='蔵王温泉 '+'旅館'.repeat(50)+' Zao Lodge 🏔';assert.ok([...long].length<=120);
  const g=await fixture(),r=await g.post('/prepare-payment',{...g.body,contact:{...g.body.contact,accommodationName:'  '+long+'  '}});assert.equal(r.status,200,JSON.stringify(await r.clone().json()));
  const d=await r.json() as Draft;
  const stored=(await x.db.pool.query("SELECT b.contact->>'accommodationName' b,d.selection->'contact'->>'accommodationName' s FROM rental_bookings b JOIN guest_drafts d ON d.booking_id=b.id WHERE b.id=$1",[d.booking!.id])).rows[0];
  assert.deepEqual(stored,{b:long,s:long},'one value on the booking and on the saved draft');
  assert.equal((d.selection as {contact?:{accommodationName?:string}}).contact?.accommodationName,long,'returned to the client (back / reload keep it)');
  const again=await g.post('/prepare-payment',{...g.body,contact:{...g.body.contact,accommodationName:long}});assert.equal(again.status,200,'same value replays');
  const changed=await g.post('/prepare-payment',{...g.body,contact:{...g.body.contact,accommodationName:'宿泊なし（日帰り）'}});assert.equal(changed.status,409);assert.equal((await changed.json()).error,'IDEMPOTENCY_MISMATCH');
  const t=await fixture(),day=await t.post('/prepare-payment',{...t.body,contact:{...t.body.contact,accommodationName:'Not staying overnight (day trip)'}});assert.equal(day.status,200);
  assert.equal((await x.db.pool.query("SELECT contact->>'accommodationName' a FROM rental_bookings WHERE id=$1",[((await day.json()) as Draft).booking!.id])).rows[0].a,'Not staying overnight (day trip)');
 });
 await check('accommodation name: a booking saved before the field existed (legacy contact) continues unchanged — the field is ignored, never added or required',async()=>{
  const g=await fixture(),r=await g.post('/prepare-payment',g.body);assert.equal(r.status,200);const id=((await r.json()) as Draft).booking!.id;
  // emulate a pre-existing booking + draft (created by the previous release): fixture-only, triggers bypassed for this one emulation
  const c=await x.db.pool.connect();try{await c.query('BEGIN');await c.query("SET LOCAL session_replication_role=replica");
   await c.query("UPDATE rental_bookings SET contact=contact-'accommodationName' WHERE id=$1",[id]);await c.query("UPDATE guest_drafts SET selection=jsonb_set(selection,'{contact}',(selection->'contact')-'accommodationName') WHERE booking_id=$1",[id]);await c.query('COMMIT');}finally{c.release();}
  const {accommodationName:_,...legacy}=g.body.contact;void _;
  for(const contact of [legacy,{...legacy,accommodationName:''},{...legacy,accommodationName:'SYNTHETIC Later'}]){const p=await g.post('/prepare-payment',{...g.body,contact});assert.equal(p.status,200,JSON.stringify(await p.clone().json()));}
  const row=(await x.db.pool.query("SELECT contact ? 'accommodationName' b,(SELECT selection->'contact' ? 'accommodationName' FROM guest_drafts WHERE booking_id=$1) s FROM rental_bookings WHERE id=$1",[id])).rows[0];
  assert.deepEqual(row,{b:false,s:false},'the saved legacy contact is kept exactly as it was');
  assert.deepEqual(await g.counts(),{holds:1,quotes:1,bookings:1,attempts:0});
 });
 await check('identical concurrent prepare reuses IDs and TTL; changed contact/locale refuse',async()=>{
  const before=await f.rows();for(const r of await Promise.all([f.post('/prepare-payment',f.body),f.post('/prepare-payment',f.body)]))assert.equal(r.status,200);
  assert.deepEqual(await f.rows(),before);assert.deepEqual(await f.counts(),{holds:1,quotes:1,bookings:1,attempts:0});
  for(const patch of [{locale:'ja'},{contact:{...f.body.contact,displayName:'SYNTHETIC Changed'}}]){const r=await f.post('/prepare-payment',{...f.body,...patch});assert.equal(r.status,409);assert.equal((await r.json()).error,'IDEMPOTENCY_MISMATCH');}assert.equal(calls.length,0);
 });
 await check('checkout still requires source, then reuses preparation and calls gateway exactly once',async()=>{
  const before=await f.rows();assert.equal((await f.post('/checkout',f.body)).status,422);assert.equal((await f.post('/checkout',{...f.body,paymentSource:'CASH'})).status,422);assert.equal(calls.length,0);
  const body={...f.body,paymentSource:'synthetic-source'};for(let n=0;n<2;n++){const r=await f.post('/checkout',body);assert.equal(r.status,200,JSON.stringify(await r.clone().json()));}
  const after=await f.rows();for(const key of ['id','hold_id','quote_id','hold_expires','quote_expires','snapshot_sha256'])assert.deepEqual(after[key],before[key]);
  assert.deepEqual(await f.counts(),{holds:1,quotes:1,bookings:1,attempts:1});assert.equal(calls.length,1);
  const preparedAfterPayment=await f.post('/prepare-payment',f.body);assert.equal(preparedAfterPayment.status,409);assert.equal((await preparedAfterPayment.json()).error,'PAYMENT_RECONCILIATION_REQUIRED');assert.equal(calls.length,1);
 });
 await check('expired prepared quote/HOLD refuse both prepare and checkout without extension/provider call',async()=>{
  const expired=await fixture();assert.equal((await expired.post('/prepare-payment',expired.body)).status,200);const before=await expired.rows();await x.clock(new Date(Math.max(before.hold_expires.getTime(),before.quote_expires.getTime())+1000).toISOString());
  for(const [path,body] of [['/prepare-payment',expired.body],['/checkout',{...expired.body,paymentSource:'synthetic-source'}]] as const){const r=await expired.post(path,body);assert.equal(r.status,409);assert.equal((await r.json()).error,'HOLD_OR_QUOTE_NOT_USABLE');}
  assert.deepEqual(await expired.rows(),before);assert.deepEqual(await expired.counts(),{holds:1,quotes:1,bookings:1,attempts:0});assert.equal(calls.length,1);
 });
 console.log(JSON.stringify({suite:'prepare-payment',passed,localPostgres:true,productionIdentityLookup:'TEST_DOUBLE_ONLY',externalCalls:0}));
}catch(error){failed=true;console.error(JSON.stringify({stage,code:(error as {code?:string}).code??(error as Error).name}));if(error instanceof assert.AssertionError)console.error(error.message);console.error((error as Error).stack?.split('\n').filter(l=>l.includes('/tests/public/prepare-payment')).join('\n'));}
finally{await x.close();identityMock.restore();if(failed)process.exitCode=1;}
