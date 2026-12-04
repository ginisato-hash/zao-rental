// Accommodation name (Issue #47, TD #7370809999) on the staff screens: Orders list (+ search), order detail and Tomorrow's preparation,
// JA/EN x 390/1440. Real browser (Chromium) + next dev + isolated PostgreSQL, synthetic data only, fake payment only. Screenshots kept.
import {recordSyntheticBookingProfile} from '../custody/preparation-fixture';
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {randomUUID,randomBytes} from 'node:crypto';
import {chromium,expect as playwrightExpect,type BrowserContext,type Page} from '@playwright/test';
import {startDevelopmentApp} from '../../scripts/development-app';
import {provisionFlowRole} from '../../scripts/flow-roles';
import {bootstrapDevelopmentAdmin} from '../../scripts/bootstrap-staff';
import {loadStaff} from '../../packages/auth/src/staff-auth';
import {writeAccount} from '../../packages/auth/src/accounts';
import {seedRecommendation} from '../recommendation/fixture';
import {requestFor,variants} from '../inventory/fixture';
import {HoldService} from '../../packages/core/src/inventory/hold-service';
import {QuoteService} from '../../packages/core/src/pricing/quote-service';
import {BookingService} from '../../packages/core/src/payment/booking-service';
import {FakeGateway,simulation} from '../flow/fixture';
const expect=playwrightExpect.configure({timeout:60000});
const shots='.local/evidence/accommodation';await mkdir(shots,{recursive:true});
let app:Awaited<ReturnType<typeof startDevelopmentApp>>|undefined,flow:Awaited<ReturnType<typeof provisionFlowRole>>|undefined,failed=false,stage='startup',count=0;
const browser=await chromium.launch(),password=randomBytes(24).toString('base64url');
async function check(name:string,fn:()=>Promise<void>){stage=name;await fn();count++;console.log('PASS '+name);}
const STAY='蔵王温泉 '+'山の宿'.repeat(12)+' Zao Mountain Lodge',DAY_TRIP='宿泊なし（日帰り）';
try{
 app=await startDevelopmentApp({operations:true});const {origin,db,roles}=app;await seedRecommendation(db.pool);
 const seed=await db.pool.connect();try{await seed.query('BEGIN');await seed.query("SELECT set_config('zao.actor','synthetic-accommodation',true),set_config('zao.reason','SYNTHETIC accommodation fixture',true)");
  await seed.query(`INSERT INTO ledger_assets(id,variant_id,family,initial_store_id,store_id,status,bsl_status,bsl_evidence,notes,source_kind,source_document,source_locator)
   SELECT gen_random_uuid(),id,family,'MOUNTAIN_BASE','MOUNTAIN_BASE','AVAILABLE','NOT_APPLICABLE','','SYNTHETIC accommodation','SYNTHETIC','tests/accommodation/staff-ui.ts','acc-'||id||'-'||n FROM ledger_variants,generate_series(1,4) n WHERE id=ANY($1::uuid[])`,[[variants.ski,variants.skiAlt]]);
  await seed.query('COMMIT');
 }catch(e){await seed.query('ROLLBACK');throw e;}finally{seed.release();}
 const businessDate='2035-06-16',tomorrow='2035-06-17',now=new Date(businessDate+'T10:00:00+09:00');
 await db.pool.query(`CREATE OR REPLACE FUNCTION inventory_clock() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$SELECT '${now.toISOString()}'::timestamptz$$`);
 const root=await bootstrapDevelopmentAdmin(db.pool,{email:'acc-root@example.invalid',displayName:'SYNTHETIC Admin',password}),admin=(await loadStaff(db.pool,root))!;
 const full=(await writeAccount(roles.authPool,admin,undefined,{active:true,role:'ADMIN',password,email:'acc-full@example.invalid',displayName:'SYNTHETIC Full Staff',scope:'ALL',storeIds:[],permissions:{HOLD_VIEW:true,HOLD_EDIT:true,QUOTE_VIEW:true,QUOTE_CREATE:true,PRICE_EDIT:true,BOOKING_VIEW:true,BOOKING_CREATE:true,RENTAL_CHECKOUT:true,RENTAL_RETURN:true,OPERATIONS_VIEW:true,OPERATIONS_ACKNOWLEDGE:true,INVENTORY_VIEW:true,TRANSFER_VIEW:true}})).id!;
 for(let i=0;i<300;i++){try{if((await fetch(origin+'/api/health')).ok)break;}catch{}if(i===299)throw Error('LOCAL_START_TIMEOUT');await new Promise(r=>setTimeout(r,100));}
 async function login(c:BrowserContext){const p=await c.newPage();await p.goto('/staff/login');await p.getByLabel('メールアドレス',{exact:true}).fill('acc-full@example.invalid');await p.getByLabel('パスワード',{exact:true}).fill(password);await p.getByRole('button',{name:'ログイン',exact:true}).click();await p.waitForURL(u=>u.pathname.startsWith('/staff')&&!u.pathname.startsWith('/staff/login'),{timeout:90000});return p;}
 // one signed-in session (the sign-in endpoint is rate limited): its storage is reused for every language/width below
 const setup=await browser.newContext({baseURL:origin,viewport:{width:1440,height:900}});setup.setDefaultTimeout(30000);await login(setup);const signed=await setup.storageState();
 const principal=(await loadStaff(db.pool,full))!,sessionId=(await db.pool.query('SELECT id FROM auth_session WHERE "userId"=$1 ORDER BY "createdAt" DESC LIMIT 1',[full])).rows[0].id as string;
 const holds=new HoldService(roles.holdPool,principal,()=>now),quotes=new QuoteService(roles.pricingPool,principal,()=>now);
 await quotes.initializePrivate(randomUUID(),'2032-01-01','2038-12-31');
 flow=await provisionFlowRole(db.pool,db.identity);
 const fake=new FakeGateway(()=>now),bookings=new BookingService(flow.flowPool,roles.authPool,{subject:full,sessionId},fake,simulation);
 async function makeBooking(variantId:string,displayName:string,accommodationName:string|undefined,date=tomorrow){
  const conditions=requestFor(date,[variantId]),held=await holds.command('create',randomUUID(),conditions),q=(await quotes.create(randomUUID(),{conditions,holdId:held.holdId,couponCode:null,wantAdvance:false})).quote;
  const booking=await bookings.create(randomUUID(),q.id,{displayName,email:'synthetic-acc-guest@example.invalid',termsAccepted:true,...(accommodationName===undefined?{}:{accommodationName})});
  await recordSyntheticBookingProfile(db.pool,booking.id);fake.status='COMPLETED';await bookings.startPayment(booking.id,randomUUID());return booking.id;
 }
 const withStay=await makeBooking(variants.ski,'SYNTHETIC Stay Guest',STAY);await makeBooking(variants.skiAlt,'SYNTHETIC Day Guest',DAY_TRIP);const legacy=await makeBooking(variants.ski,'SYNTHETIC Legacy Guest',undefined);
 assert.equal((await db.pool.query("SELECT contact->>'accommodationName' a FROM rental_bookings WHERE id=$1",[withStay])).rows[0].a,STAY);
 assert.equal((await db.pool.query("SELECT contact ? 'accommodationName' a FROM rental_bookings WHERE id=$1",[legacy])).rows[0].a,false,'legacy booking without a name');

 const noOverflow=async(p:Page,label:string)=>assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth-innerWidth),0,label+' horizontal overflow');
 for(const locale of ['ja','en'] as const)for(const width of [390,1440]){
  const ja=locale==='ja',t=(a:string,b:string)=>ja?a:b,tag=`${locale}-${width}`;
  const c=await browser.newContext({baseURL:origin,viewport:{width,height:width===390?844:900},storageState:signed});c.setDefaultTimeout(30000);
  await c.addCookies([{name:'zao_staff_locale',value:locale,url:origin}]);const p=await c.newPage();
  await check(`orders list shows the accommodation name, "${t('未登録','Not recorded')}" for an old booking, and search finds it (${tag})`,async()=>{
   await p.goto('/staff/orders');await expect(p.getByText('SYNTHETIC Stay Guest')).toBeVisible();
   await expect(p.locator('.ox-stay[data-accommodation="recorded"]').filter({hasText:STAY})).toBeVisible();
   await expect(p.locator('.ox-stay[data-accommodation="recorded"]').filter({hasText:DAY_TRIP})).toBeVisible();
   await expect(p.locator('.ox-stay[data-accommodation="not-recorded"]').filter({hasText:t('未登録','Not recorded')})).toHaveCount(1);
   await noOverflow(p,'orders '+tag);await p.screenshot({path:`${shots}/staff-orders-${tag}.png`,fullPage:true});
   const box=p.getByRole('searchbox').first();await box.fill('山の宿');await box.press('Enter');
   await expect(p.getByText('SYNTHETIC Stay Guest')).toBeVisible();await expect(p.getByText('SYNTHETIC Day Guest')).toHaveCount(0);await expect(p.getByText('SYNTHETIC Legacy Guest')).toHaveCount(0);
   await p.screenshot({path:`${shots}/staff-orders-search-${tag}.png`,fullPage:true});
  });
  await check(`order detail shows the accommodation name; an old booking shows "${t('未登録','Not recorded')}" (${tag})`,async()=>{
   await p.goto('/staff/orders/'+withStay);await expect(p.locator('.od-stay')).toHaveText(t('宿泊施設名','Accommodation')+': '+STAY);await noOverflow(p,'detail '+tag);
   await p.screenshot({path:`${shots}/staff-order-detail-${tag}.png`,fullPage:true});
   await p.goto('/staff/orders/'+legacy);await expect(p.locator('.od-stay')).toHaveText(t('宿泊施設名','Accommodation')+': '+t('未登録','Not recorded'));
   await p.screenshot({path:`${shots}/staff-order-detail-legacy-${tag}.png`,fullPage:true});
  });
  await check(`tomorrow's preparation shows the accommodation name per booking (${tag})`,async()=>{
   await p.goto('/staff/today');const prep=p.getByRole('region',{name:t('明日の準備','Tomorrow’s preparation')});await expect(prep).toBeVisible();
   await expect(prep.locator('.prep-stay').filter({hasText:STAY})).toBeVisible();await expect(prep.locator('.prep-stay').filter({hasText:DAY_TRIP})).toBeVisible();
   await expect(prep.locator('.prep-stay[data-accommodation="not-recorded"]')).toHaveCount(1);
   await prep.scrollIntoViewIfNeeded();await noOverflow(p,'today '+tag);await p.screenshot({path:`${shots}/staff-tomorrow-preparation-${tag}.png`,fullPage:true});
  });
  await c.close();
 }
 await setup.close();
 console.log(JSON.stringify({status:'PASS',checks:count,locales:2,widths:[390,1440],screenshots:shots,externalRequests:0}));
}catch(e){failed=true;console.error('ACCOMMODATION_STAFF_UI_FAILED '+stage+' '+(e as Error).message.split('Call log:')[0]!.slice(0,1200));}
finally{await browser.close();await flow?.close();await app?.stop();if(failed)process.exitCode=1;}
