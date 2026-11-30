import {recordSyntheticBookingProfile} from '../custody/preparation-fixture';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {randomUUID,randomBytes} from 'node:crypto';
import {chromium,expect as playwrightExpect,type BrowserContext} from '@playwright/test';
import {startDevelopmentApp} from '../../scripts/development-app';
import {provisionFlowRole} from '../../scripts/flow-roles';
import {bootstrapDevelopmentAdmin} from '../../scripts/bootstrap-staff';
import {loadStaff} from '../../packages/auth/src/staff-auth';
import {writeAccount} from '../../packages/auth/src/accounts';
import {seedRecommendation,lengthVariants} from '../recommendation/fixture';
import {requestFor,variants} from '../inventory/fixture';
import {HoldService} from '../../packages/core/src/inventory/hold-service';
import {QuoteService} from '../../packages/core/src/pricing/quote-service';
import {BookingService} from '../../packages/core/src/payment/booking-service';
import {FakeGateway,simulation} from '../flow/fixture';
// The app under test is `next dev`: the first compile of a page on a loaded runner can exceed Playwright's 5 s assertion default (action timeouts are already long).
const expect=playwrightExpect.configure({timeout:60000});
let app:Awaited<ReturnType<typeof startDevelopmentApp>>|undefined,flow:Awaited<ReturnType<typeof provisionFlowRole>>|undefined,failed=false,stage='startup',count=0;
const browser=await chromium.launch(),password=randomBytes(24).toString('base64url');
async function check(name:string,fn:()=>Promise<void>){stage=name;await fn();count++;console.log('PASS '+name);}
const HEADERS={'cache-control':'private, no-store','vary':'Cookie'};
try{
 app=await startDevelopmentApp({built:true,operations:true});const {origin,db,roles}=app;await seedRecommendation(db.pool);
 // Each local booking variant needs two physical units for one public slot.
 const seed=await db.pool.connect();try{await seed.query('BEGIN');await seed.query("SELECT set_config('zao.actor','synthetic-staff-home',true),set_config('zao.reason','SYNTHETIC home booking fixture',true)");
  await seed.query(`INSERT INTO ledger_assets(id,variant_id,family,initial_store_id,store_id,status,bsl_status,bsl_evidence,notes,source_kind,source_document,source_locator)
   SELECT gen_random_uuid(),id,family,'MOUNTAIN_BASE','MOUNTAIN_BASE','AVAILABLE','NOT_APPLICABLE','','SYNTHETIC staff home','SYNTHETIC','tests/staff/home-ui.ts','public-home-'||id FROM ledger_variants WHERE id=ANY($1::uuid[])`,[[variants.ski,variants.skiAlt,lengthVariants.ski135]]);await seed.query('COMMIT');
 }catch(e){await seed.query('ROLLBACK');throw e;}finally{seed.release();}
 // UX-5D: Staff Home's business date now comes from the Manifest server's own
 // inventory_clock(), never the browser clock. A fully synthetic business date (divorced
 // from the real wall-clock date) both keeps this suite independent of when it happens to
 // run and, crucially, is the proof itself: if the page ever showed the real current year
 // instead of this fixed 2035 date, that would mean the client silently fell back to
 // browser time.
 const businessDate='2035-06-16';
 const now=new Date(businessDate+'T10:00:00+09:00');
 await db.pool.query(`CREATE OR REPLACE FUNCTION inventory_clock() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$SELECT '${now.toISOString()}'::timestamptz$$`);
 const root=await bootstrapDevelopmentAdmin(db.pool,{email:'ux5d-root@example.invalid',displayName:'SYNTHETIC Admin',password}),admin=(await loadStaff(db.pool,root))!;
 const base={active:true,role:'ADMIN' as const,password};
 const full=(await writeAccount(roles.authPool,admin,undefined,{...base,email:'ux5d-full@example.invalid',displayName:'SYNTHETIC Full Staff',scope:'ALL',storeIds:[],permissions:{HOLD_VIEW:true,HOLD_EDIT:true,QUOTE_VIEW:true,QUOTE_CREATE:true,PRICE_EDIT:true,BOOKING_VIEW:true,BOOKING_CREATE:true,RENTAL_CHECKOUT:true,RENTAL_RETURN:true,OPERATIONS_VIEW:true,OPERATIONS_ACKNOWLEDGE:true,INVENTORY_VIEW:true,TRANSFER_VIEW:true}})).id!;
 // VIEWER carries a baseline INVENTORY_VIEW grant for every staff member (staff_role_permissions);
 // explicitly revoke it here so this account is genuinely narrow (BOOKING_VIEW only), the same
 // way an operator would configure a booking-only role in the real staff-management screen.
 await writeAccount(roles.authPool,admin,undefined,{...base,email:'ux5d-narrow@example.invalid',displayName:'SYNTHETIC Narrow Staff',role:'VIEWER',scope:'ASSIGNED',storeIds:['MOUNTAIN_BASE'],permissions:{BOOKING_VIEW:true,INVENTORY_VIEW:false}});
 // UX5R-04: a valid permission composition where RENTAL_CHECKOUT/RENTAL_RETURN are granted but
 // BOOKING_VIEW is explicitly denied. /staff/rentals and the custody HTTP handler both require
 // BOOKING_VIEW first, so this account cannot actually use pickup or return.
 await writeAccount(roles.authPool,admin,undefined,{...base,email:'ux5d-inverse@example.invalid',displayName:'SYNTHETIC Inverse Staff',role:'STAFF',scope:'ASSIGNED',storeIds:['MOUNTAIN_BASE'],permissions:{BOOKING_VIEW:false,RENTAL_CHECKOUT:true,RENTAL_RETURN:true}});
 // UX-5D: checkout-only composition, to prove the operational Manifest section is offered
 // independently of RENTAL_RETURN and never shows a return-domain action class to it.
 await writeAccount(roles.authPool,admin,undefined,{...base,email:'ux5d-checkout@example.invalid',displayName:'SYNTHETIC Checkout Staff',role:'STAFF',scope:'ASSIGNED',storeIds:['MOUNTAIN_BASE'],permissions:{BOOKING_VIEW:true,RENTAL_CHECKOUT:true}});
 // UX-5D: scoped only to ONSEN_BASE (never MOUNTAIN_BASE, where every booking below is
 // planned) — the one principal composition that can ever observe a CUSTODY_ONLY row instead
 // of a BOOKING_SCOPED one.
 await writeAccount(roles.authPool,admin,undefined,{...base,email:'ux5d-onsen@example.invalid',displayName:'SYNTHETIC Onsen Return Staff',role:'STAFF',scope:'ASSIGNED',storeIds:['ONSEN_BASE'],permissions:{BOOKING_VIEW:true,RENTAL_RETURN:true}});
 for(let i=0;i<150;i++){try{if((await fetch(origin+'/api/health')).ok)break;}catch{}if(i===149)throw Error('LOCAL_START_TIMEOUT');await new Promise(r=>setTimeout(r,100));}
 async function context(){const c=await browser.newContext({baseURL:origin,viewport:{width:390,height:844}});c.setDefaultTimeout(15000);return c;}
 async function login(c:BrowserContext,email:string){const p=await c.newPage();await p.goto('/staff/login');await p.getByLabel('メールアドレス',{exact:true}).fill(email);await p.getByLabel('パスワード',{exact:true}).fill(password);await p.getByRole('button',{name:'ログイン',exact:true}).click();await p.waitForURL(u=>u.pathname.startsWith('/staff')&&!u.pathname.startsWith('/staff/login'),{timeout:60000});return p;}
 const owner=await context(),narrow=await context(),inverse=await context(),checkoutOnly=await context(),onsen=await context();
 const page=await login(owner,'ux5d-full@example.invalid'),narrowPage=await login(narrow,'ux5d-narrow@example.invalid'),inversePage=await login(inverse,'ux5d-inverse@example.invalid'),checkoutPage=await login(checkoutOnly,'ux5d-checkout@example.invalid'),onsenPage=await login(onsen,'ux5d-onsen@example.invalid');
 // Every request issued while a page is actually showing Staff Home (pathname exactly /staff,
 // never a subroute like /staff/rentals which has its own legitimate custody workspace calls),
 // across every logged-in page, for the whole run: the final check below asserts the two retired
 // summary endpoints never appear here even once.
 const requestedPaths:string[]=[];
 for(const p of [page,narrowPage,inversePage,checkoutPage,onsenPage])p.on('request',r=>{try{const u=new URL(r.url());if(u.origin!==origin)return;if(new URL(r.frame().url()).pathname!=='/staff/today')return;requestedPaths.push(u.pathname);}catch{/* ignore non-URL requests */}});
 const principal=(await loadStaff(db.pool,full))!,sessionId=(await db.pool.query('SELECT id FROM auth_session WHERE "userId"=$1 ORDER BY "createdAt" DESC LIMIT 1',[full])).rows[0].id as string;
 const holds=new HoldService(roles.holdPool,principal,()=>now),quotes=new QuoteService(roles.pricingPool,principal,()=>now);
 const year=now.getUTCFullYear();
 await quotes.initializePrivate(randomUUID(),(year-3)+'-01-01',(year+3)+'-12-31');
 flow=await provisionFlowRole(db.pool,db.identity);
 const fake=new FakeGateway(()=>now),bookings=new BookingService(flow.flowPool,roles.authPool,{subject:full,sessionId},fake,simulation);
 async function makeBooking(status:'COMPLETED'|'PENDING',variantId:string,displayName:string,date=businessDate){
  const conditions=requestFor(date,[variantId]),held=await holds.command('create',randomUUID(),conditions),q=(await quotes.create(randomUUID(),{conditions,holdId:held.holdId,couponCode:null,wantAdvance:false})).quote;
  const booking=await bookings.create(randomUUID(),q.id,{displayName,email:'synthetic-ux5d-guest@example.invalid',termsAccepted:true});
  await recordSyntheticBookingProfile(db.pool,booking.id);fake.status=status;await bookings.startPayment(booking.id,randomUUID());return booking.id;
 }
 const confirmedId=await makeBooking('COMPLETED',variants.ski,'SYNTHETIC UX5D Confirmed');await makeBooking('PENDING',variants.skiAlt,'SYNTHETIC UX5D Pending');
 assert.equal((await db.pool.query('SELECT state FROM rental_bookings WHERE id=$1',[confirmedId])).rows[0].state,'CONFIRMED_DEV');
 const dailyBusiness=()=>page.getByRole('region',{name:'本日の業務'});
 const todayBooking=()=>page.getByRole('region',{name:'本日の予約'});
 // Store / business date is the first block on Staff Home (final UI closure), above search and Manifest.
 const storeContext=()=>page.getByRole('region',{name:'店舗・営業日'});

 await check('operational Staff Home replaces the one-link page; the Manifest server date (a synthetic year, never the real current year) controls the displayed business date; narrow (BOOKING_VIEW-only) permission keeps Today read-only and hides every capability-gated section/link',async()=>{
  await page.goto('/staff/today');await expect(page.getByRole('heading',{name:'当日作業・準備'})).toBeVisible();
  await expect(page.getByRole('region',{name:'予約QR・検索'})).toBeVisible();
  await expect(todayBooking()).toBeVisible();
  // Proves the client never derives "today" from the browser: this exact string can only
  // appear if the page used the Manifest response's own server-authoritative `date`.
  await expect(todayBooking()).toContainText(businessDate);
  await expect(dailyBusiness()).toBeVisible();
  await expect(page.getByRole('region',{name:'運用の注意事項'})).toBeVisible();
  // The former 'other functions' link list moved to the working screens: Orders → related work, Inventory → ledger/stock.
  await page.goto('/staff/orders');const related=page.getByRole('navigation',{name:'関連する業務'});
  for(const name of ['見積','仮押さえ','サイズ推薦','変更・返金依頼'])await expect(related.getByRole('link',{name,exact:true})).toBeVisible();
  await page.goto('/staff/inventory');for(const name of ['台帳の登録・編集','棚卸・CSV','移送','ウェア'])await expect(page.getByRole('main').getByRole('link',{name,exact:true}).first()).toBeVisible();
  await page.goto('/staff/today');
  await narrowPage.goto('/staff/today');
  await expect(narrowPage.getByRole('region',{name:'本日の予約'})).toBeVisible();
  // UX5R-01/UX-5D: a BOOKING_VIEW-only account cannot actually use pickup, so the search/QR
  // entry point and the operational Manifest section (and every Today card's action) must
  // not be offered to it at all — even though the account still needs a Manifest call
  // internally just to learn the server's business date.
  for(const label of ['予約QR・検索','本日の業務','運用の注意事項'])await expect(narrowPage.getByRole('region',{name:label})).toHaveCount(0);
  await expect(narrowPage.locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'}).getByRole('button')).toHaveCount(0);
  // UX5R-03: secondary links must match the destination route's own permission gate, not
  // "every authorized user".
  // Each link matches its destination's own permission gate: a BOOKING_VIEW-only account sees changes/refunds but no
  // quotes/holds/recommendations, and no Inventory in the sidebar.
  await narrowPage.goto('/staff/orders');const narrowRelated=narrowPage.getByRole('navigation',{name:'関連する業務'});
  for(const name of ['見積','仮押さえ','サイズ推薦'])await expect(narrowRelated.getByRole('link',{name,exact:true})).toHaveCount(0);
  await expect(narrowRelated.getByRole('link',{name:'変更・返金依頼',exact:true})).toBeVisible();
  await expect(narrowPage.getByRole('complementary').getByRole('link',{name:'在庫',exact:true})).toHaveCount(0);
  await narrowPage.goto('/staff/today');
 });

 await check('R66 新着予約: a future confirmed booking (not today\'s rental) appears newest-first with ref/name/state/dates/stores/total/received time, a link to notification status and no customer email; payment-pending reads as attention',async()=>{
  const futureDate='2035-12-20',futureId=await makeBooking('COMPLETED',variants.ski,'SYNTHETIC R66 Future',futureDate);
  assert.equal((await db.pool.query('SELECT state FROM rental_bookings WHERE id=$1',[futureId])).rows[0].state,'CONFIRMED_DEV');
  for(const p of [page,narrowPage]){
   await p.goto('/staff/today');const recent=p.getByRole('region',{name:'新着予約'});await expect(recent).toBeVisible();
   const first=recent.locator('.staff-card').first();await expect(first).toContainText('SYNTHETIC R66 Future');
   for(const text of ['#'+futureId.slice(0,8).toUpperCase(),'確定済み',futureDate,'Mountain Station','受付','確定 '])await expect(first).toContainText(text);
   await expect(p.getByRole('region',{name:'本日の予約'}).locator('.staff-card',{hasText:'SYNTHETIC R66 Future'})).toHaveCount(0);
   const pending=recent.locator('.staff-card',{hasText:'SYNTHETIC UX5D Pending'});await expect(pending).toContainText('決済照合待ち');await expect(pending).toContainText('要対応');
   await expect(recent.getByRole('link',{name:'予約確認メールの送信状況を見る'})).toHaveAttribute('href','/admin/notifications');
   await expect(recent).not.toContainText('@');
  }
  // BOOKING_VIEW-only: still no pickup action from 新着予約.
  await expect(narrowPage.getByRole('region',{name:'新着予約'}).getByRole('button',{name:'予約の状態を確認'})).toHaveCount(0);
  await mkdir('.local/screenshots',{recursive:true});
  for(const width of [390,1440]){await page.setViewportSize({width,height:1000});await page.goto('/staff/today');await page.getByRole('region',{name:'新着予約'}).screenshot({path:`.local/screenshots/r66-staff-recent-${width}.png`});}
  await page.setViewportSize({width:390,height:844});
 });

 await check('UX5R-04: RENTAL_CHECKOUT/RENTAL_RETURN without BOOKING_VIEW must not surface pickup/return/search surfaces the destination route would deny',async()=>{
  await inversePage.goto('/staff/today');await expect(inversePage.getByRole('heading',{name:'当日作業・準備'})).toBeVisible();
  for(const label of ['予約QR・検索','本日の予約','本日の業務'])await expect(inversePage.getByRole('region',{name:label})).toHaveCount(0);
 });

 await check('checkout-only composition sees the operational Manifest section but never a return-domain action class',async()=>{
  await checkoutPage.goto('/staff/today');
  const section=checkoutPage.getByRole('region',{name:'本日の業務'});await expect(section).toBeVisible();
  const card=section.locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'});await expect(card).toBeVisible();
  for(const forbidden of ['返却受付','検品待ち','ウェア整備中'])await expect(card).not.toContainText(forbidden);
 });

 await check('Today booking card action is gated by RENTAL_CHECKOUT, not by the booking state (UX5R-01), the operational Manifest card label matches the server nextAction mapping, and opens the real booking preselected into the pickup workflow',async()=>{
  await page.goto('/staff/today');
  const confirmedCard=todayBooking().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'});await expect(confirmedCard).toBeVisible();
  await expect(confirmedCard).toContainText('確定済み');
  // The action is offered for a still-PAYMENT_PENDING booking too: the capability check
  // controls the action, never a client-side allowlist of booking states.
  const pendingCard=todayBooking().locator('.staff-card',{hasText:'SYNTHETIC UX5D Pending'});await expect(pendingCard).toContainText('決済照合待ち');
  await expect(pendingCard.getByRole('button',{name:'貸出・受付で状態を確認'})).toBeVisible();
  // Not yet prepared: the 本日の業務 row must read as server nextAction=PREPARE_EQUIPMENT ->
  // the presentational label 準備 (UX-5D action mapping), not a client-derived guess — the
  // booking is only prepared+checked out in the next check below.
  const manifestCard=dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'});
  await expect(manifestCard).toContainText('準備');
  await manifestCard.getByRole('button',{name:'準備へ進む'}).click();
  await page.waitForURL(new RegExp('/staff/rentals\\?booking='+confirmedId));
  await expect(page.getByRole('region',{name:'貸出用品'})).toContainText(confirmedId);
 });

 await check('booking search accepts the reservation QR payload text and lands preselected in the pickup workflow',async()=>{
  await page.goto('/staff/today');
  await page.getByLabel('予約番号または予約QR').fill('zao-rental:reservation:'+confirmedId);
  await page.getByRole('button',{name:'この予約を開く',exact:true}).click();
  await page.waitForURL(new RegExp('/staff/rentals\\?booking='+confirmedId));
  await expect(page.getByRole('region',{name:'貸出用品'})).toContainText(confirmedId);
  await page.getByLabel('刻印・実測したソール長（mm）').fill('314');
  for(const label of ['持込ブーツの現物とソール長を確認した','ブーツとビンディングの適合を確認した','ビンディング調整・現物検査済み','割当用品・サイズ・モデルを現物と照合した'])await page.getByLabel(label).check();
  await page.getByRole('button',{name:'準備完了にする'}).click();
  await page.getByRole('button',{name:'道具の貸出を記録'}).click();
  await expect(page.getByRole('region',{name:'貸出用品'})).toContainText('貸出中');
 });

 let assetId='';
 await check('the operational Manifest reflects the real open batch, then real received/inspection-pending state — replacing the retired /api/custody/returns summary',async()=>{
  assetId=(await db.pool.query('SELECT asset_id FROM rental_loan_items WHERE booking_id=$1',[confirmedId])).rows[0].asset_id;
  const created=await page.request.post('/api/custody/batch',{headers:{origin},data:{requestKey:randomUUID(),input:{store:'MOUNTAIN_BASE'}}});assert.equal(created.status(),200);
  const batch=await created.json();
  const scanned=await page.request.post('/api/custody/scan',{headers:{origin},data:{requestKey:randomUUID(),input:{batchId:batch.id,expectedVersion:batch.version,assetId,poleLoanId:null}}});assert.equal(scanned.status(),200);
  await page.goto('/staff/today');
  // Single-day DAY-slot booking: due_at is the same JST calendar date as pickup
  // (normalizePeriod, packages/contracts/src/hold.ts), so the item is simultaneously "due
  // today" the moment it's checked out -> RECEIVE_RETURN (返却受付), never OUT_WAIT_RETURN
  // (Implementation Clarification 1 — the whole due-calendar-day reads RECEIVE_RETURN
  // regardless of the exact due timestamp).
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'})).toContainText('返却受付');
  const confirmed=await page.request.post('/api/custody/confirm',{headers:{origin},data:{requestKey:randomUUID(),input:{batchId:batch.id,expectedVersion:(await scanned.json()).version}}});assert.equal(confirmed.status(),200);
  await page.goto('/staff/today');
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'})).toContainText('検品待ち');
 });

 await check('a generic exception attached to the booking surfaces as attention metadata but never changes the displayed action (UX5B-D04/UX-5D)',async()=>{
  const before=dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'});
  await expect(before).toContainText('検品待ち');await expect(before).not.toContainText('要注意');
  await db.pool.query("INSERT INTO ops_exceptions(event_type,source_type,source_id,source_version,correlation_id,booking_id,store_id,severity,occurred_at) VALUES('NOTIFICATION_FAILED','NOTIFICATION',$1::uuid,md5('ux5d-generic-exception'),$1::uuid,$2,'MOUNTAIN_BASE','WARN',inventory_clock())",[randomUUID(),confirmedId]);
  await page.goto('/staff/today');
  const after=dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'});
  await expect(after).toContainText('検品待ち');await expect(after).toContainText('要注意');
  assert.equal((await narrow.request.get('/api/operations/exceptions?store=MOUNTAIN_BASE&ageHours=0&status=UNACKNOWLEDGED')).status(),403);
 });

 await check('switching the active store discards the previous store\'s task cards immediately, never leaving them visible even transiently',async()=>{
  // Must run before the CUSTODY_ONLY check below, which is the only step in this suite that
  // ever puts a real task at ONSEN_BASE — until then it is genuinely empty for every account.
  await page.goto('/staff/today');
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'})).toBeVisible();
  await storeContext().getByLabel('対象店舗').selectOption('ONSEN_BASE');
  // No equipment stock exists at ONSEN_BASE in this fixture, so a genuine empty page (not a
  // leftover MOUNTAIN_BASE card) is the only correct outcome here.
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'})).toHaveCount(0);
  await expect(dailyBusiness()).toContainText('現在対応が必要な項目はありません');
  await storeContext().getByLabel('対象店舗').selectOption('MOUNTAIN_BASE');
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'})).toBeVisible();
 });

 await check("CUSTODY_ONLY: a receiving-store-only principal sees the actual-store task with server taskAction only, never the booking's name/id/price/period/state",async()=>{
  // A distinct SKI asset from the ones already checked out/received above.
  const crossStoreConditions=requestFor(businessDate,[lengthVariants.ski135]);
  const held=await holds.command('create',randomUUID(),crossStoreConditions),q=(await quotes.create(randomUUID(),{conditions:crossStoreConditions,holdId:held.holdId,couponCode:null,wantAdvance:false})).quote;
  const crossStoreId=(await bookings.create(randomUUID(),q.id,{displayName:'SYNTHETIC UX5D Cross Store Secret',email:'synthetic-ux5d-guest@example.invalid',termsAccepted:true})).id;
  await recordSyntheticBookingProfile(db.pool,crossStoreId);fake.status='COMPLETED';await bookings.startPayment(crossStoreId,randomUUID());
  // Owner (ALL scope) runs the normal pickup workflow, planned entirely at MOUNTAIN_BASE.
  await page.goto('/staff/rentals?booking='+crossStoreId);
  await expect(page.getByRole('region',{name:'貸出用品'})).toContainText(crossStoreId);
  await page.getByLabel('刻印・実測したソール長（mm）').fill('314');
  for(const label of ['持込ブーツの現物とソール長を確認した','ブーツとビンディングの適合を確認した','ビンディング調整・現物検査済み','割当用品・サイズ・モデルを現物と照合した'])await page.getByLabel(label).check();
  await page.getByRole('button',{name:'準備完了にする'}).click();
  await page.getByRole('button',{name:'道具の貸出を記録'}).click();
  await expect(page.getByRole('region',{name:'貸出用品'})).toContainText('貸出中');
  const crossAssetId=(await db.pool.query('SELECT asset_id FROM rental_loan_items WHERE booking_id=$1',[crossStoreId])).rows[0].asset_id;
  // Received at ONSEN_BASE — a different store than either planned pickup or return store.
  const created=await page.request.post('/api/custody/batch',{headers:{origin},data:{requestKey:randomUUID(),input:{store:'ONSEN_BASE'}}});assert.equal(created.status(),200);
  const batch=await created.json();
  const scanned=await page.request.post('/api/custody/scan',{headers:{origin},data:{requestKey:randomUUID(),input:{batchId:batch.id,expectedVersion:batch.version,assetId:crossAssetId,poleLoanId:null}}});assert.equal(scanned.status(),200);
  const confirmed=await page.request.post('/api/custody/confirm',{headers:{origin},data:{requestKey:randomUUID(),input:{batchId:batch.id,expectedVersion:(await scanned.json()).version}}});assert.equal(confirmed.status(),200);
  await onsenPage.goto('/staff/today');
  // Families are shown by name (final UI closure: no raw enum), so the SKI task card is found by its label.
  const custodyCard=onsenPage.getByRole('region',{name:'本日の業務'}).locator('.staff-card',{hasText:/^スキー(?!ブーツ)/});
  await expect(custodyCard).toBeVisible();
  await expect(custodyCard).toContainText('Mountain Station');await expect(custodyCard).toContainText('Central Station');for(const raw of ['MOUNTAIN_BASE','ONSEN_BASE'])await expect(custodyCard).not.toContainText(raw);
  // Not yet inspected: server taskAction=INSPECT -> the 検品 display mapping, read from the
  // server value only, never inferred from inspectionPending/state on the client.
  await expect(custodyCard).toContainText('検品');
  for(const forbidden of ['SYNTHETIC UX5D Cross Store Secret',crossStoreId,'確定済み','決済照合待ち','決済要確認','利用完了',businessDate])await expect(custodyCard).not.toContainText(forbidden);
 });

 await check('an unrecognized future nextAction enum value fails safe to 詳細確認 on the client, never inferred from other fields',async()=>{
  const fakeBookingId=randomUUID();
  await page.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();
   const url=new URL(route.request().url());
   await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:url.searchParams.get('store'),date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:50,nextCursor:null,hasMore:false,rows:[{rowKind:'BOOKING_SCOPED',key:'B:'+fakeBookingId,bookingId:fakeBookingId,displayName:'SYNTHETIC UX5D Unknown Action',period:{startDate:businessDate,endDate:businessDate,slot:'DAY'},pickupStore:'MOUNTAIN_BASE',returnStore:'MOUNTAIN_BASE',bookingState:'CONFIRMED_DEV',equipmentCount:1,nextAction:'FUTURE_ACTION_NOT_YET_INVENTED'}]})});
  });
  await page.goto('/staff/today');
  const card=dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Unknown Action'});
  await expect(card).toContainText('詳細確認');
  await page.unroute('**/api/operations/manifest*');
 });

 await check('load-more pagination never duplicates a row across pages',async()=>{
  let calls=0;
  const rowA={rowKind:'BOOKING_SCOPED',key:'B:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',bookingId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',displayName:'SYNTHETIC UX5D Page Row A',period:{startDate:businessDate,endDate:businessDate,slot:'DAY'},pickupStore:'MOUNTAIN_BASE',returnStore:'MOUNTAIN_BASE',bookingState:'CONFIRMED_DEV',equipmentCount:1,nextAction:'NO_ACTION'};
  const rowB={...rowA,key:'B:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',bookingId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',displayName:'SYNTHETIC UX5D Page Row B'};
  await page.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();
   const url=new URL(route.request().url()),cursor=url.searchParams.get('cursor');calls++;
   const body=cursor
    ?{store:url.searchParams.get('store'),date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:1,nextCursor:null,hasMore:false,rows:[rowA,rowB]}
    :{store:url.searchParams.get('store'),date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:1,nextCursor:'ux5d-fake-cursor',hasMore:true,rows:[rowA]};
   await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify(body)});
  });
  await page.goto('/staff/today');
  const section=dailyBusiness();
  await expect(section.locator('.staff-card',{hasText:'Page Row A'})).toHaveCount(1);
  await section.getByRole('button',{name:'さらに読み込む'}).click();
  await expect(section.locator('.staff-card',{hasText:'Page Row B'})).toHaveCount(1);
  // The mocked second page intentionally repeats row A's key — the client must dedupe by key.
  await expect(section.locator('.staff-card',{hasText:'Page Row A'})).toHaveCount(1);
  assert.ok(calls>=2,'expected an initial load and at least one load-more call');
  await page.unroute('**/api/operations/manifest*');
 });

 await check('UX5D-R01: an in-flight Manifest request for the old store never becomes visible after switching stores; the new store\'s request is always issued and its response becomes visible without a manual refresh',async()=>{
  let releaseA:(()=>void)|undefined;
  const gateA=new Promise<void>(resolve=>{releaseA=resolve;});
  let bRequested=false;
  await page.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();
   const url=new URL(route.request().url());
   if(url.searchParams.get('store')==='MOUNTAIN_BASE'){
    await gateA; // held until explicitly released below, simulating a slow/delayed response
    await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:'MOUNTAIN_BASE',date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:50,nextCursor:null,hasMore:false,rows:[{rowKind:'BOOKING_SCOPED',key:'B:'+randomUUID(),bookingId:randomUUID(),displayName:'SYNTHETIC UX5D Race MOUNTAIN',period:{startDate:businessDate,endDate:businessDate,slot:'DAY'},pickupStore:'MOUNTAIN_BASE',returnStore:'MOUNTAIN_BASE',bookingState:'CONFIRMED_DEV',equipmentCount:1,nextAction:'NO_ACTION'}]})});
   }else{
    bRequested=true;
    await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:'ONSEN_BASE',date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:50,nextCursor:null,hasMore:false,rows:[{rowKind:'BOOKING_SCOPED',key:'B:'+randomUUID(),bookingId:randomUUID(),displayName:'SYNTHETIC UX5D Race ONSEN',period:{startDate:businessDate,endDate:businessDate,slot:'DAY'},pickupStore:'ONSEN_BASE',returnStore:'ONSEN_BASE',bookingState:'CONFIRMED_DEV',equipmentCount:1,nextAction:'NO_ACTION'}]})});
   }
  });
  await page.goto('/staff/today'); // fires the initial MOUNTAIN_BASE request, which is held
  // A <select> is never disabled by manifestBusy, unlike the Refresh/load-more buttons — this
  // is what lets the switch actually fire a new request while the old one is still pending.
  await storeContext().getByLabel('対象店舗').selectOption('ONSEN_BASE');
  await expect.poll(()=>bRequested).toBe(true);
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Race ONSEN'})).toBeVisible();
  releaseA!();
  await page.waitForTimeout(300); // give the released, now-stale MOUNTAIN_BASE response a chance to (mis)apply
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Race MOUNTAIN'})).toHaveCount(0);
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Race ONSEN'})).toBeVisible();
  await page.unroute('**/api/operations/manifest*');
 });

 await check('UX5D-R01: a load-more request for the old store settling late never corrupts the new store\'s state',async()=>{
  let releaseMore:(()=>void)|undefined;
  const gateMore=new Promise<void>(resolve=>{releaseMore=resolve;});
  let onsenRequested=false;
  await page.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();
   const url=new URL(route.request().url()),store=url.searchParams.get('store'),cursor=url.searchParams.get('cursor');
   if(store==='MOUNTAIN_BASE'&&!cursor){
    await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:'MOUNTAIN_BASE',date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:1,nextCursor:'ux5d-race-cursor',hasMore:true,rows:[{rowKind:'BOOKING_SCOPED',key:'B:'+randomUUID(),bookingId:randomUUID(),displayName:'SYNTHETIC UX5D Race Page1',period:{startDate:businessDate,endDate:businessDate,slot:'DAY'},pickupStore:'MOUNTAIN_BASE',returnStore:'MOUNTAIN_BASE',bookingState:'CONFIRMED_DEV',equipmentCount:1,nextAction:'NO_ACTION'}]})});
   }else if(store==='MOUNTAIN_BASE'&&cursor==='ux5d-race-cursor'){
    await gateMore; // this load-more page is held
    await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:'MOUNTAIN_BASE',date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:1,nextCursor:null,hasMore:false,rows:[{rowKind:'BOOKING_SCOPED',key:'B:'+randomUUID(),bookingId:randomUUID(),displayName:'SYNTHETIC UX5D Race Page2 Late',period:{startDate:businessDate,endDate:businessDate,slot:'DAY'},pickupStore:'MOUNTAIN_BASE',returnStore:'MOUNTAIN_BASE',bookingState:'CONFIRMED_DEV',equipmentCount:1,nextAction:'NO_ACTION'}]})});
   }else{
    onsenRequested=true;
    await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:'ONSEN_BASE',date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:1,nextCursor:null,hasMore:false,rows:[{rowKind:'BOOKING_SCOPED',key:'B:'+randomUUID(),bookingId:randomUUID(),displayName:'SYNTHETIC UX5D Race ONSEN Fresh',period:{startDate:businessDate,endDate:businessDate,slot:'DAY'},pickupStore:'ONSEN_BASE',returnStore:'ONSEN_BASE',bookingState:'CONFIRMED_DEV',equipmentCount:1,nextAction:'NO_ACTION'}]})});
   }
  });
  await page.goto('/staff/today');
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Race Page1'})).toBeVisible();
  await dailyBusiness().getByRole('button',{name:'さらに読み込む'}).click(); // the first page already settled, so this button is enabled; the load-more it triggers is what gets held
  await storeContext().getByLabel('対象店舗').selectOption('ONSEN_BASE'); // switch stores while that load-more is still stuck
  await expect.poll(()=>onsenRequested).toBe(true);
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Race ONSEN Fresh'})).toBeVisible();
  releaseMore!();
  await page.waitForTimeout(300);
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Race Page2 Late'})).toHaveCount(0);
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Race Page1'})).toHaveCount(0);
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Race ONSEN Fresh'})).toBeVisible();
  await page.unroute('**/api/operations/manifest*');
 });

 await check('UX5D-R02: a stale response carrying a different date never changes the displayed business date',async()=>{
  let releaseOld:(()=>void)|undefined;
  const gateOld=new Promise<void>(resolve=>{releaseOld=resolve;});
  const staleDate='2035-01-01';
  let onsenRequested=false;
  await page.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();
   const url=new URL(route.request().url());
   if(url.searchParams.get('store')==='MOUNTAIN_BASE'){
    await gateOld; // held; carries a date that must never reach the screen
    await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:'MOUNTAIN_BASE',date:staleDate,section:'all',generatedAt:now.toISOString(),pageSize:50,nextCursor:null,hasMore:false,rows:[]})});
   }else{
    onsenRequested=true;
    await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:'ONSEN_BASE',date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:50,nextCursor:null,hasMore:false,rows:[]})});
   }
  });
  await page.goto('/staff/today'); // fires the initial MOUNTAIN_BASE request, held with a stale date
  await storeContext().getByLabel('対象店舗').selectOption('ONSEN_BASE');
  await expect.poll(()=>onsenRequested).toBe(true);
  await expect(todayBooking()).toContainText(businessDate);
  releaseOld!();
  await page.waitForTimeout(300);
  await expect(todayBooking()).toContainText(businessDate);
  await expect(todayBooking()).not.toContainText(staleDate);
  await page.unroute('**/api/operations/manifest*');
 });

 await check('UX5D-R03: the BOOKING_VIEW-only Today Refresh also restarts the authoritative Manifest date read, not only /api/bookings',async()=>{
  let calls=0;
  const laterDate='2035-07-01';
  await narrowPage.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();
   calls++;
   const d=calls===1?businessDate:laterDate;
   await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:'MOUNTAIN_BASE',date:d,section:'all',generatedAt:now.toISOString(),pageSize:50,nextCursor:null,hasMore:false,rows:[]})});
  });
  await narrowPage.goto('/staff/today');
  await expect(narrowPage.getByRole('region',{name:'本日の予約'})).toContainText(businessDate);
  await expect(narrowPage.getByRole('region',{name:'本日の業務'})).toHaveCount(0);
  await narrowPage.getByRole('button',{name:'更新',exact:true}).click(); // the only Refresh a BOOKING_VIEW-only principal ever sees
  await expect(narrowPage.getByRole('region',{name:'本日の予約'})).toContainText(laterDate);
  await expect(narrowPage.getByRole('region',{name:'本日の業務'})).toHaveCount(0); // still never exposed to this composition
  await narrowPage.unroute('**/api/operations/manifest*');
 });

 await check('UX5E-01: a BOOKING_VIEW-only principal whose very first Manifest read fails (503) is never trapped on 業務日付を確認しています…; the visible Refresh recovers it without exposing 本日の業務',async()=>{
  let calls=0;
  await narrowPage.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();
   calls++;
   if(calls===1){await route.fulfill({status:503,contentType:'application/json',headers:HEADERS,body:JSON.stringify({error:'OPERATIONS_UNCONNECTED'})});return;}
   await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:'MOUNTAIN_BASE',date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:50,nextCursor:null,hasMore:false,rows:[]})});
  });
  await narrowPage.goto('/staff/today');
  const today=narrowPage.getByRole('region',{name:'本日の予約'});
  // Either the pre-response "checking" text or the settled error message is acceptable here --
  // what matters is the status line is never blank and never claims a successful empty day.
  await expect(today.getByRole('status')).not.toHaveText('');
  await expect(today).not.toContainText('予約はありません');
  // The bug this guards: the Refresh button must never be gated behind a successful date read,
  // or a BOOKING_VIEW-only principal (no 本日の業務 section, so no other retry control exists
  // anywhere on the page) would be stuck here permanently after any non-401/403 failure.
  const refresh=today.getByRole('button',{name:'更新',exact:true});
  await expect(refresh).toBeVisible();
  await expect(refresh).toBeEnabled();
  await expect(narrowPage.getByRole('region',{name:'本日の業務'})).toHaveCount(0);
  await refresh.click();
  await expect(today).toContainText(businessDate);
  await expect(narrowPage.getByRole('region',{name:'本日の業務'})).toHaveCount(0);
  await narrowPage.unroute('**/api/operations/manifest*');
 });

 await check('UX5E-02: Manifest 409/503/network-failure on 本日の業務 never fabricate a successful empty day, surface an error, and preserve the last confirmed rows across a failed same-context refresh',async()=>{
  await page.goto('/staff/today');
  await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'})).toBeVisible(); // the real, already-confirmed row from earlier in this suite
  for(const mode of ['409','503','network'] as const){
   await page.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();
    if(mode==='network'){await route.abort('failed');return;}
    await route.fulfill({status:Number(mode),contentType:'application/json',headers:HEADERS,body:JSON.stringify({error:mode==='409'?'SESSION_STALE':'OPERATIONS_UNCONNECTED'})});
   });
   await dailyBusiness().getByRole('button',{name:'更新',exact:true}).click();
   await expect(dailyBusiness().getByRole('status')).not.toHaveText('');
   // The previously confirmed row must still be visible -- a failed refresh must never wipe
   // real, already-confirmed state, and must never render the empty-day message either.
   await expect(dailyBusiness().locator('.staff-card',{hasText:'SYNTHETIC UX5D Confirmed'})).toBeVisible();
   await expect(dailyBusiness()).not.toContainText('現在対応が必要な項目はありません');
   await page.unroute('**/api/operations/manifest*');
  }
 });

 await check('UX5E-03: Manifest 401/403 ends the Staff Home session view the same as any other endpoint, rather than being swallowed as a generic Manifest error message',async()=>{
  await page.goto('/staff/today');
  await expect(page.getByRole('heading',{name:'当日作業・準備'})).toBeVisible();
  await page.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();await route.fulfill({status:403,contentType:'application/json',headers:HEADERS,body:JSON.stringify({error:'FORBIDDEN'})});});
  await dailyBusiness().getByRole('button',{name:'更新',exact:true}).click();
  await expect(page.getByRole('heading',{name:'セッションを確認してください'})).toBeVisible();
  await page.unroute('**/api/operations/manifest*');
  await page.goto('/staff/today'); // restore a normal session view for whatever runs next
  await expect(page.getByRole('heading',{name:'当日作業・準備'})).toBeVisible();
 });

 await check('Manifest loading, empty and error states are visually distinct and never shown as each other',async()=>{
  await mkdir('.local/screenshots',{recursive:true});await page.setViewportSize({width:390,height:900});await page.goto('/staff/today');
  await expect(dailyBusiness().locator('.staff-card').first()).toBeVisible();
  let release!:()=>void;const held=new Promise<void>(r=>{release=r;});
  await page.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();await held;await route.fulfill({status:200,contentType:'application/json',headers:HEADERS,body:JSON.stringify({store:'MOUNTAIN_BASE',date:businessDate,section:'all',generatedAt:now.toISOString(),pageSize:50,nextCursor:null,hasMore:false,rows:[]})});});
  await dailyBusiness().getByRole('button',{name:'更新',exact:true}).click();
  await expect(dailyBusiness().getByRole('status')).toContainText('読み込んでいます');await expect(dailyBusiness()).not.toContainText('現在対応が必要な項目はありません');
  await dailyBusiness().screenshot({path:'.local/screenshots/staff-manifest-loading-390.png'});
  release();await expect(dailyBusiness()).toContainText('現在対応が必要な項目はありません');await expect(dailyBusiness().getByRole('status')).toHaveText('');
  await dailyBusiness().screenshot({path:'.local/screenshots/staff-manifest-empty-390.png'});
  await page.unroute('**/api/operations/manifest*');
  await page.route('**/api/operations/manifest*',async route=>{if(new URL(route.request().url()).searchParams.get('section')==='preparation')return route.continue();await route.fulfill({status:503,contentType:'application/json',headers:HEADERS,body:JSON.stringify({error:'OPERATIONS_UNCONNECTED'})});});
  await dailyBusiness().getByRole('button',{name:'更新',exact:true}).click();
  await expect(dailyBusiness().getByRole('status')).toContainText('読み込めませんでした');await expect(dailyBusiness()).not.toContainText('OPERATIONS_UNCONNECTED');
  await expect(dailyBusiness().getByRole('button',{name:'もう一度読み込む',exact:true})).toBeVisible();await expect(dailyBusiness()).not.toContainText('現在対応が必要な項目はありません');
  await dailyBusiness().screenshot({path:'.local/screenshots/staff-manifest-error-390.png'});
  await page.unroute('**/api/operations/manifest*');
  await dailyBusiness().getByRole('button',{name:'もう一度読み込む',exact:true}).click();await expect(dailyBusiness().locator('.staff-card').first()).toBeVisible();
 });
 await check('Staff Home is usable at 390 and 1440 with no horizontal overflow',async()=>{
  await mkdir('.local/screenshots',{recursive:true});
  for(const width of [390,1440]){
   await page.setViewportSize({width,height:1000});await page.goto('/staff/today');
   await page.getByRole('button',{name:'更新',exact:true}).first().click();
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),'width '+width);
   await page.screenshot({path:`.local/screenshots/staff-home-${width}.png`,fullPage:true});
  }
  await onsenPage.goto('/staff/today'); // onsenPage's context is already 390x844, set at creation
  assert.ok(await onsenPage.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),'CUSTODY_ONLY 390');
  await onsenPage.screenshot({path:'.local/screenshots/staff-home-custody-only-390.png',fullPage:true});
  await page.goto('/staff/rentals?booking='+confirmedId);await expect(page.getByRole('region',{name:'貸出用品'})).toContainText(confirmedId);
  await page.screenshot({path:'.local/screenshots/staff-rentals-preselected-390.png',fullPage:true});
 });

 await check('the retired /api/operations/exceptions and /api/custody/returns summary requests are never issued by Staff Home',async()=>{
  for(const forbidden of ['/api/operations/exceptions','/api/custody/returns'])assert.ok(!requestedPaths.some(p=>p.startsWith(forbidden)),forbidden+' should never be requested by Staff Home');
 });

 console.log(`STAFF HOME ordinary UI/real PostgreSQL: ${count} passed, no skipped. Synthetic data only.`);
}catch(e){failed=true;console.error('STAFF_HOME_UI_FAILED '+stage+' '+(e as Error).message.split('Call log:')[0]!.slice(0,800));}finally{await browser.close();await flow?.close();await app?.stop();console.log('Owned Staff Home Web/browser/PostgreSQL stopped.');}
if(failed)process.exit(1);
