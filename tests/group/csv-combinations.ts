import assert from 'node:assert/strict';
import {HoldService} from '../../packages/core/src/inventory/hold-service';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import type {PoolClient} from 'pg';
import {migrate} from '../../packages/db/src/index';
import {startIsolatedPostgres} from '../../scripts/postgres';
import {provisionApplicationRoles} from '../../scripts/application-roles';
import {provisionGroupRole} from '../../scripts/group-role';
import {bootstrapDevelopmentAdmin} from '../../scripts/bootstrap-staff';
import {writeAccount} from '../../packages/auth/src/accounts';
import {loadStaff} from '../../packages/auth/src/staff-auth';
import {QuoteService} from '../../packages/core/src/pricing/quote-service';
import {GroupOrderService,type OwnerActor,type StaffActor} from '../../packages/core/src/group/group-service';
import {GroupCustomerService,groupPeriod} from '../../packages/core/src/group/group-customer';
import {activateProvisionalCatalog,type PremiumModelSpec} from '../../packages/core/src/operations/provisional-catalog-bridge';
import {GROUP_CSV_COLUMNS,parseGroupCsv,type GroupCsvErrorCode} from '../../packages/contracts/src/group-csv';

// GROUP_CSV_V1 per-person rental combinations, end to end through the real service layer the HTTP boundary uses
// (parseGroupCsv -> GroupCustomerService.advise/saveRows -> GroupOrderService quote/consent/submit/confirm/release/cancel).
// Run twice on isolated real PostgreSQL: (a) PRODUCTION SHAPE = provisional capacity buckets only (the accepted Source A/B payloads, the
// R67 catalog bridge, no concrete asset/pole); (b) concrete assets/poles. Synthetic people only; no provider, no mail, no payment.
//
// PERMITTED MATRIX (derived from packages/contracts/src/group-csv.ts + hold.ts singleItemsCompatible + profile-fields.ts):
//  * sport SKI      : equipment SET (ski+boots+accessory pole) or ITEMS = any non-empty subset of {SKI,SKI_BOOT,POLE}   (7 subsets)
//  * sport SNOWBOARD: equipment SET (board+boots)              or ITEMS = any non-empty subset of {SNOWBOARD,SNOWBOARD_BOOT} (3 subsets)
//  * sport WEAR     : jacket+pants only, tier STANDARD (blank = STANDARD), wear_sport SKI|SNOWBOARD, equipment ignored
//  * tier REGULAR for every SKI/SNOWBOARD row; PREMIUM only when the ski/board itself is included, age >= 13 and a catalog model of that sport
//  * wear add-on (jacket+pants) on any SKI/SNOWBOARD row; age is required on every row (13+ = adult catalog, <13 = kids catalog)
//  * body fields: height for ski/board/pole, foot for boots, weight+skier type for skis only (height 50-250, weight 5-300, foot 5-50)
const PERIOD=groupPeriod({startDate:'2035-02-10',endDate:'2035-02-10',startAt:'08:30',returnBy:'17:00'});
const SYNTHETIC_PREMIUM_SHA='7e57'+'0'.repeat(60);
const PREMIUM:PremiumModelSpec[]=[
 {code:'TEST-PREM-SB-ALPHA',name:'TEST ALPHA',family:'SNOWBOARD',itemCode:'SYNTHETIC',sourceSha256:SYNTHETIC_PREMIUM_SHA,rows:[[1,150,4],[2,155,4]]},
 {code:'TEST-PREM-SKI-GAMMA',name:'TEST GAMMA',family:'SKI',itemCode:'SYNTHETIC',sourceSha256:SYNTHETIC_PREMIUM_SHA,rows:[[4,153,5],[5,160,5]]}];
const SKI_ITEMS=['SKI','SKI_BOOT','POLE'] as const,BOARD_ITEMS=['SNOWBOARD','SNOWBOARD_BOOT'] as const;
type Family=typeof SKI_ITEMS[number]|typeof BOARD_ITEMS[number];
const subsets=<T extends string>(a:readonly T[])=>{const out:T[][]=[];for(let m=1;m<1<<a.length;m++)out.push(a.filter((_,i)=>m&(1<<i)));return out;};

type Body={age:number;height:number;weight:number;foot:number;type:'TYPE_I'|'TYPE_II'|'TYPE_III'};
const ADULT:Body={age:34,height:170,weight:65,foot:26,type:'TYPE_II'},KID:Body={age:8,height:125,weight:25,foot:20,type:'TYPE_I'};
type Spec={id:string;sport:'SKI'|'SNOWBOARD'|'WEAR';eq:'SET'|readonly Family[]|null;tier:'REGULAR'|'PREMIUM'|'STANDARD';body:Body;wear:boolean;model?:string;wearSport?:'SKI'|'SNOWBOARD';jacket?:string;pants?:string;extra?:Partial<Record<typeof GROUP_CSV_COLUMNS[number],string>>};
const needs=(s:Spec)=>{const items=s.eq==='SET'?(s.sport==='SKI'?SKI_ITEMS:BOARD_ITEMS):s.eq??[];return {height:s.sport!=='WEAR'&&items.some(f=>f==='SKI'||f==='SNOWBOARD'||f==='POLE'),foot:s.sport!=='WEAR'&&items.some(f=>f.endsWith('_BOOT')),ski:s.sport==='SKI'&&items.includes('SKI')};};
/** One CSV record, with exactly the body columns the contract requires for the selection (extras are explicit negative tests). */
function csvRow(s:Spec,label:string){
 const n=needs(s),c:Record<string,string>={participant_label:label,sport:s.sport,equipment:s.sport==='WEAR'?'':s.eq==='SET'?'SET':(s.eq??[]).join(';'),tier:s.tier,age_at_start:String(s.body.age)};
 if(n.height)c.height_cm=String(s.body.height);if(n.foot)c.foot_cm=String(s.body.foot);if(n.ski){c.weight_kg=String(s.body.weight);c.skier_type=s.body.type;}
 if(s.model)c.premium_model_code=s.model;
 if(s.wear||s.sport==='WEAR'){c.jacket_size=s.jacket??(s.body.age>=13?'M':'S');c.pants_size=s.pants??(s.body.age>=13?'M':'S');if(s.sport==='WEAR'){c.wear_sport=s.wearSport??'SKI';}else c.wear_addon='YES';}
 Object.assign(c,s.extra);return GROUP_CSV_COLUMNS.map(k=>c[k]??'');
}
const csvText=(rows:string[][])=>[GROUP_CSV_COLUMNS.join(','),...rows.map(r=>r.map(x=>/[",\n]/.test(x)?'"'+x.replace(/"/g,'""')+'"':x).join(','))].join('\r\n')+'\r\n';

// ----------------------------------------------------------------------------------------------------------------- the matrix
const eqName=(e:Spec['eq'])=>e==='SET'?'SET':e===null?'-':e.join('+');
const matrix:Spec[]=[];
for(const [sport,all] of [['SKI',SKI_ITEMS],['SNOWBOARD',BOARD_ITEMS]] as const){
 const eqs:('SET'|readonly Family[])[]=['SET',...subsets<Family>(all)];
 for(const eq of eqs)for(const kid of [false,true])for(const wear of [false,true]){
  const items=eq==='SET'?all:eq,boardIn=items.includes(sport as Family),body=kid?KID:ADULT;
  const base={sport,eq,body,wear};
  matrix.push({...base,id:`${sport} ${eqName(eq)} ${kid?'KID':'ADULT'} REGULAR${wear?' +WEAR':''}`,tier:'REGULAR'});
  if(boardIn&&!kid)matrix.push({...base,id:`${sport} ${eqName(eq)} ADULT PREMIUM${wear?' +WEAR':''}`,tier:'PREMIUM',model:sport==='SKI'?'TEST-PREM-SKI-GAMMA':'TEST-PREM-SB-ALPHA'});
 }
}
for(const wearSport of ['SKI','SNOWBOARD'] as const)for(const kid of [false,true])matrix.push({id:`WEAR ${wearSport} ${kid?'KID':'ADULT'} STANDARD`,sport:'WEAR',eq:null,tier:'STANDARD',body:kid?KID:ADULT,wear:true,wearSport});

/** Contract negatives: rejected at the CSV boundary with exactly this code (no stock is touched). */
const negatives:{id:string;spec:Spec;code:GroupCsvErrorCode}[]=[
 {id:'PREMIUM kid',spec:{id:'',sport:'SKI',eq:'SET',tier:'PREMIUM',body:{...KID,age:12},wear:false,model:'TEST-PREM-SKI-GAMMA'},code:'PREMIUM_REQUIRES_ADULT'},
 {id:'PREMIUM boots only',spec:{id:'',sport:'SKI',eq:['SKI_BOOT'],tier:'PREMIUM',body:ADULT,wear:false,model:'TEST-PREM-SKI-GAMMA'},code:'PREMIUM_NOT_ALLOWED'},
 {id:'PREMIUM poles only',spec:{id:'',sport:'SKI',eq:['POLE'],tier:'PREMIUM',body:ADULT,wear:false,model:'TEST-PREM-SKI-GAMMA'},code:'PREMIUM_NOT_ALLOWED'},
 {id:'PREMIUM snowboard boots only',spec:{id:'',sport:'SNOWBOARD',eq:['SNOWBOARD_BOOT'],tier:'PREMIUM',body:ADULT,wear:false,model:'TEST-PREM-SB-ALPHA'},code:'PREMIUM_NOT_ALLOWED'},
 {id:'PREMIUM without model',spec:{id:'',sport:'SKI',eq:'SET',tier:'PREMIUM',body:ADULT,wear:false},code:'REQUIRED_VALUE_MISSING'},
 {id:'PREMIUM unknown model',spec:{id:'',sport:'SKI',eq:'SET',tier:'PREMIUM',body:ADULT,wear:false,model:'NO-SUCH-MODEL'},code:'UNKNOWN_MODEL'},
 {id:'PREMIUM model of the other sport',spec:{id:'',sport:'SKI',eq:'SET',tier:'PREMIUM',body:ADULT,wear:false,model:'TEST-PREM-SB-ALPHA'},code:'MODEL_SPORT_MISMATCH'},
 {id:'model on a REGULAR row',spec:{id:'',sport:'SKI',eq:'SET',tier:'REGULAR',body:ADULT,wear:false,model:'TEST-PREM-SKI-GAMMA'},code:'PREMIUM_MODEL_REQUIRED_ONLY_FOR_PREMIUM'},
 {id:'STANDARD on a ski row',spec:{id:'',sport:'SKI',eq:'SET',tier:'STANDARD',body:ADULT,wear:false},code:'TIER_NOT_ALLOWED'},
 {id:'REGULAR wear-only row',spec:{id:'',sport:'WEAR',eq:null,tier:'REGULAR',body:ADULT,wear:true},code:'TIER_NOT_ALLOWED'},
 {id:'PREMIUM wear-only row',spec:{id:'',sport:'WEAR',eq:null,tier:'PREMIUM',body:ADULT,wear:true},code:'TIER_NOT_ALLOWED'},
 {id:'wear-only row without wear sport',spec:{id:'',sport:'WEAR',eq:null,tier:'STANDARD',body:ADULT,wear:true,extra:{wear_sport:''}},code:'REQUIRED_VALUE_MISSING'},
 {id:'wear-only row with wear_addon NO',spec:{id:'',sport:'WEAR',eq:null,tier:'STANDARD',body:ADULT,wear:true,extra:{wear_addon:'NO'}},code:'WEAR_FIELDS_REQUIRED'},
 {id:'wear add-on with an unknown jacket size',spec:{id:'',sport:'SKI',eq:'SET',tier:'REGULAR',body:ADULT,wear:true,jacket:'7XL'},code:'UNKNOWN_SIZE'},
 {id:'SET combined with items',spec:{id:'',sport:'SKI',eq:'SET',tier:'REGULAR',body:ADULT,wear:false,extra:{equipment:'SET;SKI_BOOT'}},code:'SET_COMBINED'},
 {id:'snowboard board on a ski row',spec:{id:'',sport:'SKI',eq:['SKI'],tier:'REGULAR',body:ADULT,wear:false,extra:{equipment:'SKI;SNOWBOARD'}},code:'ITEM_SPORT_MISMATCH'},
 {id:'ski poles on a snowboard row',spec:{id:'',sport:'SNOWBOARD',eq:['SNOWBOARD'],tier:'REGULAR',body:ADULT,wear:false,extra:{equipment:'SNOWBOARD;POLE'}},code:'ITEM_SPORT_MISMATCH'},
 {id:'duplicate item',spec:{id:'',sport:'SKI',eq:['SKI'],tier:'REGULAR',body:ADULT,wear:false,extra:{equipment:'SKI;SKI'}},code:'DUPLICATE_ITEM'},
 {id:'unknown item',spec:{id:'',sport:'SKI',eq:['SKI'],tier:'REGULAR',body:ADULT,wear:false,extra:{equipment:'SKI;HELMET'}},code:'UNKNOWN_ITEM'},
 {id:'ski without weight',spec:{id:'',sport:'SKI',eq:['SKI'],tier:'REGULAR',body:ADULT,wear:false,extra:{weight_kg:''}},code:'REQUIRED_VALUE_MISSING'},
 {id:'boots without foot length',spec:{id:'',sport:'SKI',eq:['SKI_BOOT'],tier:'REGULAR',body:ADULT,wear:false,extra:{foot_cm:''}},code:'REQUIRED_VALUE_MISSING'},
 {id:'ski without height',spec:{id:'',sport:'SKI',eq:['SKI'],tier:'REGULAR',body:ADULT,wear:false,extra:{height_cm:''}},code:'REQUIRED_VALUE_MISSING'},
 {id:'height in metres',spec:{id:'',sport:'SNOWBOARD',eq:['SNOWBOARD'],tier:'REGULAR',body:ADULT,wear:false,extra:{height_cm:'1.7'}},code:'HEIGHT_LOOKS_LIKE_METRES'},
 {id:'height below range',spec:{id:'',sport:'SNOWBOARD',eq:['SNOWBOARD'],tier:'REGULAR',body:ADULT,wear:false,extra:{height_cm:'49'}},code:'OUT_OF_RANGE'},
 {id:'foot length with two decimals',spec:{id:'',sport:'SKI',eq:['SKI_BOOT'],tier:'REGULAR',body:ADULT,wear:false,extra:{foot_cm:'25.55'}},code:'FOOT_PRECISION'},
];

// ----------------------------------------------------------------------------------------------------------------- fixture
type Mode='PROVISIONAL'|'CONCRETE';
async function build(mode:Mode){
 const db=await startIsolatedPostgres();
 let roles:Awaited<ReturnType<typeof provisionApplicationRoles>>|undefined,group:Awaited<ReturnType<typeof provisionGroupRole>>|undefined;
 try{
  await migrate(db.pool);roles=await provisionApplicationRoles(db.pool,db.identity);group=await provisionGroupRole(db.pool,db.identity);
  const now=new Date('2035-01-10T10:00:00+09:00');
  await db.pool.query(`CREATE OR REPLACE FUNCTION inventory_clock() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$SELECT '${now.toISOString()}'::timestamptz$$`);
  const password=randomBytes(24).toString('base64url');
  const root=await bootstrapDevelopmentAdmin(db.pool,{email:'csv-root@example.invalid',displayName:'SYNTHETIC Admin',password}),bp=(await loadStaff(db.pool,root))!;
  const perms={BOOKING_VIEW:true,BOOKING_CREATE:true,INVENTORY_VIEW:true,HOLD_VIEW:true,HOLD_EDIT:true,QUOTE_VIEW:true,QUOTE_CREATE:true,PRICE_EDIT:true} as const;
  const actor=(await writeAccount(roles.authPool,bp,undefined,{email:'csv-actor@example.invalid',password,displayName:'SYNTHETIC Creator',active:true,role:'ADMIN',scope:'ALL',storeIds:[],permissions:perms})).id!,principal=(await loadStaff(db.pool,actor))!;
  await new QuoteService(roles.pricingPool,principal,()=>now).initializePrivate(randomUUID(),'2035-01-01','2035-12-31');
  const asOwner=async<T>(reason:string,fn:(c:PoolClient)=>Promise<T>)=>{const c=await db.pool.connect();try{await c.query('BEGIN');await c.query("SELECT set_config('zao.actor',$1,true),set_config('zao.reason',$2,true)",[actor,reason]);const r=await fn(c);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}};
  const payload=(n:string)=>JSON.parse(readFileSync('docs/execution/provisional-booking-capacity/ACTIVATION_PAYLOAD_SOURCE_'+n+'.json','utf8')) as {sourceSha256:string;originalFilename:string;buckets:{family:string;age:string;sourceSize:string;bookingSize:string|null;quantity:number;provenance:string}[]};
  // The accepted Production sources A/B (Source A/B bucket rows exactly as committed) + the synthetic Premium source + the R67 catalog bridge.
  await asOwner('SYNTHETIC csv-combinations sources',async c=>{
   for(const n of ['A','B']){const p=payload(n);await c.query('SELECT provisional_capacity_register_source($1,$2,$3::jsonb)',[p.sourceSha256,p.originalFilename,JSON.stringify(p.buckets.map(b=>({family:b.family,age:b.age,source_size:b.sourceSize,booking_size:b.bookingSize,size_mapping_status:b.bookingSize===null?'UNRESOLVED':'MAPPED',quantity:b.quantity,provenance:b.provenance})))]);}
   await c.query('SELECT provisional_capacity_register_source($1,$2,$3::jsonb)',[SYNTHETIC_PREMIUM_SHA,'SYNTHETIC csv-combinations premium source',JSON.stringify(PREMIUM.flatMap(m=>m.rows.map(([,l,q])=>({family:m.family,age:'ADULT',source_size:String(l),booking_size:l+' cm',size_mapping_status:'MAPPED',quantity:q,provenance:'SYNTHETIC '+m.code}))))]);
   await activateProvisionalCatalog(c,PREMIUM);
  });
  // WEAR: physical quantity pools (that is what Production has for wear); both stock shapes use the same pools.
  await asOwner('SYNTHETIC csv-combinations wear',async c=>{
   for(const family of ['WEAR_JACKET','WEAR_PANTS']){
    const m=(await c.query("INSERT INTO ledger_models(code,name,brand,family,notes,source_kind,source_document,source_locator,catalog_season) VALUES($1,$1,'SYNTHETIC',$2,'','SYNTHETIC','tests/group/csv-combinations.ts',$1,'2026/27') RETURNING id",['CSV-'+family.replace('_','-'),family])).rows[0].id;
    for(const [age,sizes] of [['ADULT',['XS','S','M','L','XL','2XL']],['KIDS',['XS','S','M','L']]] as const)for(const size of sizes){
     const v=(await c.query("INSERT INTO ledger_variants(model_id,family,age,tier,size,compatible_sports,notes,source_kind,source_document,source_locator) VALUES($1,$2,$3,'STANDARD',$4,ARRAY['SKI','SNOWBOARD'],'','SYNTHETIC','tests/group/csv-combinations.ts',$5) RETURNING id",[m,family,age,size,family+age+size])).rows[0].id;
     await c.query("INSERT INTO wear_pools(id,variant_id,store_id,ready) VALUES(gen_random_uuid(),$1,'MOUNTAIN_BASE',30)",[v]);
    }
   }
  });
  if(mode==='CONCRETE'){
   // Concrete shape: every Regular catalog variant gets physical assets (poles: a quantity row) and the provisional Regular buckets are zeroed.
   await asOwner('SYNTHETIC csv-combinations concrete stock',async c=>{
    for(const v of (await c.query<{id:string;family:string}>("SELECT id,family FROM ledger_variants WHERE tier='REGULAR' AND family IN ('SKI','SKI_BOOT','SNOWBOARD','SNOWBOARD_BOOT','POLE')")).rows){
     if(v.family==='POLE'){await c.query("INSERT INTO ledger_poles(id,variant_id,store_id,quantity,status,notes,source_kind,source_document,source_locator) VALUES(gen_random_uuid(),$1,'MOUNTAIN_BASE',20,'AVAILABLE','','SYNTHETIC','tests/group/csv-combinations.ts',$2)",[v.id,'pole-'+v.id]);continue;}
     for(let n=0;n<14;n++)await c.query(`INSERT INTO ledger_assets(id,variant_id,family,initial_store_id,store_id,status,bsl_status,bsl_evidence,notes,source_kind,source_document,source_locator) VALUES(gen_random_uuid(),$1,$2,'MOUNTAIN_BASE','MOUNTAIN_BASE','AVAILABLE',$3,'','','SYNTHETIC','tests/group/csv-combinations.ts',$4)`,[v.id,v.family,v.family==='SKI_BOOT'?'UNVERIFIED':'NOT_APPLICABLE',v.id+'-'+n]);
    }
    for(const b of (await c.query<{id:string}>("SELECT b.id FROM provisional_capacity_buckets b JOIN provisional_capacity_sources s ON s.id=b.source_id WHERE s.source_sha256<>$1 AND b.size_mapping_status='MAPPED'",[SYNTHETIC_PREMIUM_SHA])).rows)await c.query('SELECT provisional_capacity_reduce_bucket($1,0)',[b.id]);
   });
   assert.equal(Number((await db.pool.query("SELECT coalesce(sum(provisional_capacity_effective_quantity(b.id)),0)::int n FROM provisional_capacity_buckets b JOIN provisional_capacity_sources s ON s.id=b.source_id WHERE s.source_sha256<>$1",[SYNTHETIC_PREMIUM_SHA])).rows[0].n),0,'no provisional capacity left besides the Premium test source');
  }else assert.equal(Number((await db.pool.query('SELECT (SELECT count(*) FROM ledger_assets)+(SELECT count(*) FROM ledger_poles) n')).rows[0].n),0,'production shape: no concrete asset and no pole row at all');
  const svc=new GroupOrderService(group.groupPool,()=>now),customer=new GroupCustomerService(svc,group.groupPool,db.pool,()=>now);
  const admin:StaffActor={kind:'STAFF',subject:principal.subject,revision:principal.revision};
  const token=(await svc.rotateEntrance(admin,'SYNTHETIC csv entrance')).token;
  const catalog=await customer.catalog();
  const holds=new HoldService(roles.holdPool,principal,()=>now);
  return {db,svc,customer,admin,token,catalog,asOwner,holds,async close(){await group!.close();await roles!.close();await db.stop();}};
 }catch(e){await group?.close();await roles?.close();await db.stop();throw e;}
}
type Fixture=Awaited<ReturnType<typeof build>>;

// ----------------------------------------------------------------------------------------------------------------- one lifecycle
type Outcome={stage:'PARSE';errors:GroupCsvErrorCode[]}|{stage:'ADVISE';states:string[];reasons:(string|null)[]}|{stage:'SAVE';code:string}|{stage:'HELD'|'DONE';states:string[];total:number;claims:{concrete:number;provisional:number;wear:number};end:'RELEASE'|'CANCEL'|'HOLD'};
const errCode=(e:unknown)=>(e as {code?:string}).code??(e as Error).message;
async function claimsOf(x:Fixture,groupId:string){
 const r=(await x.db.pool.query(`SELECT (SELECT count(*) FROM inventory_claims c JOIN group_order_parts p ON p.hold_id=c.hold_id WHERE p.group_id=$1 AND c.active)::int concrete,
  (SELECT count(*) FROM provisional_capacity_claims c JOIN group_order_parts p ON p.hold_id=c.hold_id WHERE p.group_id=$1 AND c.state='ACTIVE')::int provisional,
  (SELECT count(*) FROM wear_claims c JOIN group_order_parts p ON p.hold_id=c.hold_id WHERE p.group_id=$1 AND c.active)::int wear,
  (SELECT count(*) FROM inventory_holds h JOIN group_order_parts p ON p.hold_id=h.id WHERE p.group_id=$1 AND h.state='ACTIVE')::int holds`,[groupId])).rows[0];return r as {concrete:number;provisional:number;wear:number;holds:number};
}
const globalActive=async(x:Fixture)=>(await x.db.pool.query(`SELECT (SELECT count(*) FROM inventory_claims WHERE active)::int concrete,(SELECT count(*) FROM provisional_capacity_claims WHERE state='ACTIVE')::int provisional,(SELECT count(*) FROM wear_claims WHERE active)::int wear`)).rows[0] as {concrete:number;provisional:number;wear:number};
async function run(x:Fixture,rows:string[][],end:'RELEASE'|'CANCEL'|'HOLD'):Promise<Outcome&{groupId?:string}>{
 const parsed=parseGroupCsv(csvText(rows),x.catalog.csv);
 if(!parsed.ok)return {stage:'PARSE',errors:parsed.errors.map(e=>e.code)};
 const secret=randomBytes(32).toString('base64url');
 const started=await x.svc.startApplication(x.token,randomUUID(),secret,{groupLabel:'SYNTHETIC csv',contactName:'SYNTHETIC Rep',contactEmail:'synthetic-rep@example.invalid',accommodationName:'SYNTHETIC Lodge',locale:'ja',pickupStore:'MOUNTAIN_BASE',returnStore:'MOUNTAIN_BASE',contractVersion:'INTEGRATED_V1_4',period:PERIOD} as never);
 const owner:OwnerActor={kind:'OWNER',groupId:started.groupId,secret},id=started.groupId;
 // The browser sends the parsed rows (memberId null for new rows); the server re-derives and re-validates them.
 const wire=parsed.rows.map(r=>({...r,line:undefined}));
 const adv=await x.customer.advise(owner,id,wire);
 if(!adv.ok)return {stage:'PARSE',errors:adv.issues.map(i=>i.code as GroupCsvErrorCode),groupId:id};
 const states=adv.advice.map(a=>a.state);
 if(adv.advice.some(a=>!a.defaultDirection||!['READY','EDGE'].includes(a.state)))return {stage:'ADVISE',states,reasons:adv.advice.map(a=>a.reason),groupId:id,joint:adv.joint} as never;
 let saved;try{saved=await x.customer.saveRows(owner,id,started.revision,wire,adv.advice.map(a=>a.defaultDirection));}catch(e){return {stage:'SAVE',code:errCode(e),groupId:id};}
 const q=await x.svc.quote(owner,id,saved.revision);
 const consented=await x.svc.consent(owner,id,{quoteId:q.quoteId,digest:q.digest,termsVersion:'SYNTHETIC-T1',termsSha256:'a'.repeat(64),explanationConfirmed:true});void consented;
 const rev=(await x.db.pool.query('SELECT revision FROM group_orders WHERE id=$1',[id])).rows[0].revision as number;
 const sub=await x.svc.submit(owner,id,{requestKey:randomUUID(),expectedRevision:rev,quoteId:q.quoteId});
 const held=await claimsOf(x,id);
 assert.equal(held.holds>=1,true,'a hold exists after submit');const onlyPoles=Boolean((await x.db.pool.query(`SELECT bool_and(NOT EXISTS(SELECT 1 FROM jsonb_array_elements(h.conditions->'members') m CROSS JOIN LATERAL jsonb_array_elements(m->'items') i WHERE i->>'family'<>'POLE')) ok FROM inventory_holds h JOIN group_order_parts p ON p.hold_id=h.id WHERE p.group_id=$1 AND h.state='ACTIVE'`,[id])).rows[0].ok);
 assert.ok(onlyPoles||held.concrete+held.provisional+held.wear>0,'the hold carries claims (only a hold of nothing but poles may carry none: poles are never inventory-managed)');
 assert.equal((await x.db.pool.query('SELECT status FROM group_orders WHERE id=$1',[id])).rows[0].status,'REVIEW_HELD');
 const claims={concrete:held.concrete,provisional:held.provisional,wear:held.wear};
 if(end==='HOLD')return {stage:'HELD',states,total:q.totalJpy,claims,end,groupId:id};
 if(end==='RELEASE')await x.svc.release(x.admin,id,{requestKey:randomUUID(),expectedRevision:sub.revision,reason:'SYNTHETIC release'});
 else{
  const manual=(await x.db.pool.query("SELECT id FROM group_members WHERE group_id=$1 AND fit->>'status'='MANUAL_FIT_REQUIRED'",[id])).rows.map(r=>r.id as string);
  const done=await x.svc.confirm(x.admin,id,{requestKey:randomUUID(),expectedRevision:sub.revision,fitAcknowledgedMemberIds:manual});
  assert.equal((await x.db.pool.query('SELECT status FROM group_orders WHERE id=$1',[id])).rows[0].status,'CONFIRMED');
  const afterConfirm=await claimsOf(x,id);assert.deepEqual([afterConfirm.concrete,afterConfirm.provisional,afterConfirm.wear],[held.concrete,held.provisional,held.wear],'confirm keeps exactly the protection of the hold');
  await x.svc.cancelConfirmed(x.admin,id,{requestKey:randomUUID(),expectedRevision:done.revision,reason:'SYNTHETIC cancel'});
 }
 const after=await claimsOf(x,id);assert.deepEqual(after,{concrete:0,provisional:0,wear:0,holds:0},`${end}: nothing stays active for the group`);
 assert.deepEqual(await globalActive(x),{concrete:0,provisional:0,wear:0},`${end}: nothing stays active anywhere`);
 return {stage:'DONE',states,total:q.totalJpy,claims,end,groupId:id};
}

// ----------------------------------------------------------------------------------------------------------------- driver
// OWNER POLICY B (virtual pole): poles are not stock-managed and no kids pole exists in any accepted source ("JR ALU" rows are excluded), so an EXPLICIT pole
// item for a person under 13 is assigned VIRTUALLY: the row is READY, the hold names the pole with no variant, NO claim of any kind is written for it and it
// never makes a row or the group short. A group needs at least one stock-bearing member (GROUP_NEEDS_STOCK_ITEM); a pole-only member shares a part with one.
// A height whose pole would be shorter than 75 cm needs no pole: dropped from mixed rows, POLE_NOT_NEEDED for a pole-only row. Adults keep real pole claims.
const kidPole=(s:Spec)=>s.sport==='SKI'&&s.body.age<13&&s.eq!==null&&s.eq!=='SET'&&s.eq.includes('POLE');
const poleOnly=(s:Spec)=>s.eq!==null&&s.eq!=='SET'&&s.eq.length===1&&s.eq[0]==='POLE';
/** Rows ever written as protection for a POLE requirement of the group (any state). */
const poleClaimRows=async(x:Fixture,groupId:string,member='%')=>Number((await x.db.pool.query(`SELECT (SELECT count(*) FROM inventory_claims c JOIN group_order_parts p ON p.hold_id=c.hold_id WHERE p.group_id=$1 AND c.requirement_key LIKE $2||':POLE')+(SELECT count(*) FROM provisional_capacity_claims c JOIN group_order_parts p ON p.hold_id=c.hold_id WHERE p.group_id=$1 AND c.requirement_key LIKE $2||':POLE') AS n`,[groupId,member])).rows[0].n);
const COMPANION:Spec={id:'',sport:'SKI',eq:'SET',tier:'REGULAR',body:ADULT,wear:false};
const BODIES:Body[]=[{age:5,height:105,weight:18,foot:17,type:'TYPE_I'},{age:7,height:115,weight:22,foot:18,type:'TYPE_I'},{age:9,height:125,weight:28,foot:20,type:'TYPE_I'},{age:11,height:140,weight:36,foot:22,type:'TYPE_II'},{age:12,height:155,weight:45,foot:24,type:'TYPE_II'},{age:13,height:150,weight:45,foot:22,type:'TYPE_I'},{age:34,height:160,weight:55,foot:24.5,type:'TYPE_II'},{age:34,height:170,weight:65,foot:26,type:'TYPE_II'},{age:40,height:180,weight:85,foot:28,type:'TYPE_III'},{age:30,height:190,weight:90,foot:29,type:'TYPE_II'},{age:30,height:195,weight:110,foot:30,type:'TYPE_III'}];
let stage='setup',count=0;const check=async(name:string,f:()=>Promise<void>)=>{stage=name;await f();count++;console.log('PASS '+name);};
const REPORT:string[]=[];
for(const mode of ['PROVISIONAL','CONCRETE'] as Mode[]){
 const x=await build(mode);
 try{
  const shapeOk=(c:{concrete:number;provisional:number;wear:number},s:Spec)=>{
   if(mode==='PROVISIONAL')assert.equal(c.concrete,0,s.id+': production shape holds no concrete claim');
   if(mode==='CONCRETE'&&s.tier!=='PREMIUM')assert.equal(c.provisional,0,s.id+': concrete shape holds no provisional claim');
   if(mode==='PROVISIONAL'&&s.sport!=='WEAR')assert.ok(c.provisional>0,s.id+': provisional claims written');
   if(mode==='CONCRETE'&&s.sport!=='WEAR'&&s.tier!=='PREMIUM')assert.ok(c.concrete>0,s.id+': concrete claims written');
   if(s.wear||s.sport==='WEAR')assert.ok(c.wear>0,s.id+': wear claims written');else assert.equal(c.wear,0,s.id+': no wear claims without wear');
  };
  await check(`[${mode}] contract negatives are refused at the CSV boundary with the documented code and touch no stock`,async()=>{
   const before=await globalActive(x);
   for(const n of negatives){const p=parseGroupCsv(csvText([csvRow(n.spec,'neg')]),x.catalog.csv);assert.equal(p.ok,false,n.id+' must not parse');assert.ok(p.errors.some(e=>e.code===n.code),`${n.id}: expected ${n.code} got ${p.errors.map(e=>e.code)}`);}
   assert.deepEqual(await globalActive(x),before);
  });
  await check(`[${mode}] the catalog offers Premium models only for their own sport (synthetic Premium source), Regular needs none`,async()=>{
   assert.deepEqual(x.catalog.csv.premiumModels.map(m=>[m.code,m.sport]).sort(),[['test-prem-sb-alpha','SNOWBOARD'],['test-prem-ski-gamma','SKI']]);
  });
  for(const s of matrix){
   await check(`[${mode}] ${s.id}: CSV -> advise -> save -> quote -> consent -> submit -> release / confirm+cancel -> stock freed`,async()=>{
    const row=csvRow(s,'m1');
    if(poleOnly(s)&&!s.wear){
     // Poles are never inventory-managed: a pole-only person ALONE is READY, priced, held with NO claim of any kind and freed (owner spec TD #7301974292).
     for(const end of ['RELEASE','CANCEL'] as const){
      const o=await run(x,[row],end);REPORT.push(`${mode} | ${s.id} | POLE-ONLY ${end} ${JSON.stringify(o).replace(/"groupId":"[^"]*"/,'')}`);
      assert.equal(o.stage,'DONE',JSON.stringify(o));assert.deepEqual((o as {states:string[]}).states,['READY']);assert.ok((o as {total:number}).total>0,'priced');
      assert.deepEqual((o as {claims:unknown}).claims,{concrete:0,provisional:0,wear:0},s.id+': a pole holds no claim');
      assert.equal(await poleClaimRows(x,(o as {groupId:string}).groupId),0,s.id+': no pole claim row of any kind');
     }
     assert.deepEqual(await globalActive(x),{concrete:0,provisional:0,wear:0});
     return;
    }
    const rel=await run(x,[row],'RELEASE');
    REPORT.push(`${mode} | ${s.id} | ${JSON.stringify(rel.stage==='DONE'?{ok:true,states:rel.states,total:rel.total,claims:rel.claims}:rel)}`);
    assert.equal(rel.stage,'DONE',JSON.stringify(rel));assert.deepEqual((rel as {states:string[]}).states,['READY']);
    assert.ok((rel as {total:number}).total>0,'priced');
    const rc=(rel as {claims:{concrete:number;provisional:number;wear:number}}).claims;
    if(poleOnly(s)){
     // pole + wear: the wear claims are the only protection; no gear claim of any kind
     assert.equal(rc.concrete+rc.provisional,0,s.id+': a virtual pole is not a claim');assert.ok(rc.wear>0);
    }else shapeOk(rc,s);
    const polePolicy=s.sport==='SKI'&&s.eq!==null&&s.eq!=='SET'&&s.eq.includes('POLE');
    if(polePolicy)assert.equal(await poleClaimRows(x,(rel as {groupId:string}).groupId),0,s.id+': a pole (adult or kids) never holds a claim');
    const can=await run(x,[row],'CANCEL');assert.equal(can.stage,'DONE',JSON.stringify(can));
    assert.deepEqual((can as {claims:unknown}).claims,(rel as {claims:unknown}).claims,'release and cancel paths hold identical claims');
   });
  }
  // Body range: kids 105 cm .. adults 195 cm, 18-110 kg, foot 17-30 cm, every sport / item that needs the field.
  await check(`[${mode}] body range 105-195 cm, 18-110 kg, foot 17-30 cm: ski/board sets, ski, boots, board, poles all reach a hold and free it`,async()=>{
   let n=0;
   for(const [sport,eq] of [['SKI','SET'],['SKI',['SKI']],['SKI',['SKI_BOOT']],['SKI',['POLE']],['SNOWBOARD','SET'],['SNOWBOARD',['SNOWBOARD']],['SNOWBOARD',['SNOWBOARD_BOOT']]] as const)for(const body of BODIES){
    const sp:Spec={id:`${sport} ${eqName(eq)} age${body.age} h${body.height} w${body.weight} f${body.foot}`,sport,eq,tier:'REGULAR',body,wear:false};
    // a kid's pole-only row needs a stock-bearing companion (GROUP_NEEDS_STOCK_ITEM); a body whose pole would be under 75 cm is refused as POLE_NOT_NEEDED
    const o=await run(x,[csvRow(sp,'r')],n%2?'CANCEL':'RELEASE');
    assert.equal(o.stage,'DONE',sp.id+' '+JSON.stringify(o));assert.ok(['READY','EDGE'].includes((o as {states:string[]}).states[0]!),sp.id+' '+JSON.stringify(o));n++;
    REPORT.push(`${mode} | RANGE ${sp.id} | ${(o as {states:string[]}).states[0]}`);
   }
   assert.ok(n>=70,'range cases run: '+n);
  });
  // Whole-upload scenarios. One CSV with every accepted Regular combination (kids and adults, with and without wear) plus a bounded Premium set;
  // the body of each row is varied over the full range (Premium stays adult at the reference body: its model-bound stock is deliberately tiny).
  // The kid pole combinations that also take skis/boots are held in their own group below (the shared kids stock of this fixture is sized for the original mix, whose body assignment must not shift).
  const mixed=matrix.filter(s=>s.tier!=='PREMIUM'&&!kidPole(s));
  const premiumPick=matrix.filter(s=>s.tier==='PREMIUM'&&!s.wear&&['SET','SKI','SKI+SKI_BOOT','SNOWBOARD','SNOWBOARD+SNOWBOARD_BOOT'].includes(eqName(s.eq)));
  const kidBodies=BODIES.filter(b=>b.age<13),adultBodies=BODIES.filter(b=>b.age>=13);
  const upload=[...mixed.map((s,i)=>({...s,body:s.sport==='WEAR'?s.body:s.body.age<13?kidBodies[i%kidBodies.length]!:adultBodies[i%adultBodies.length]!})),...premiumPick];
  for(const end of ['RELEASE','CANCEL'] as const)await check(`[${mode}] one CSV with ${upload.length} mixed rows (every accepted combination, kids+adults over the body range, wear, Premium) is held together and ${end==='RELEASE'?'released':'confirmed then cancelled'}: all stock freed`,async()=>{
   const o=await run(x,upload.map((s,i)=>csvRow(s,'row'+(i+1))),end);assert.equal(o.stage,'DONE',JSON.stringify(o));
   assert.ok((o as {states:string[]}).states.length===upload.length&&(o as {states:string[]}).states.every(v=>v==='READY'||v==='EDGE'));
   const c=(o as {claims:{concrete:number;provisional:number;wear:number}}).claims;assert.ok(c.wear>0);if(mode==='PROVISIONAL')assert.equal(c.concrete,0);else assert.ok(c.concrete>0);
  });
  await check(`[${mode}] one CSV with all 8 kid pole combinations (pole alone / ski / boots / ski+boots, with and without wear) is held together with zero pole claims and freed`,async()=>{
   const kidBodies2=BODIES.filter(b=>b.age<13),combos=matrix.filter(s=>kidPole(s)&&s.tier==='REGULAR');assert.equal(combos.length,8);
   const rows=combos.map((s,i)=>csvRow({...s,body:kidBodies2[i%kidBodies2.length]!},'kp'+(i+1)));
   for(const end of ['RELEASE','CANCEL'] as const){
    const o=await run(x,rows,end);assert.equal(o.stage,'DONE',JSON.stringify(o));assert.ok((o as {states:string[]}).states.every(v=>v==='READY'||v==='EDGE'));assert.ok((o as {total:number}).total>0);
    assert.equal(await poleClaimRows(x,(o as {groupId:string}).groupId),0);
   }
  });
  // Joint localisation (regression: under provisional-only stock the shortage used to be localised with the physical plan, which is always infeasible
  // there, so ONE short row made EVERY row SHORT and no shorter/longer alternative could be offered).
  const adviseOf=async(rows:string[][])=>{
   const parsed=parseGroupCsv(csvText(rows),x.catalog.csv);assert.ok(parsed.ok);const secret=randomBytes(32).toString('base64url');
   const st=await x.svc.startApplication(x.token,randomUUID(),secret,{groupLabel:'SYNTHETIC adv',contactName:'SYNTHETIC Rep',contactEmail:'synthetic-rep@example.invalid',accommodationName:'SYNTHETIC Lodge',locale:'ja',pickupStore:'MOUNTAIN_BASE',returnStore:'MOUNTAIN_BASE',contractVersion:'INTEGRATED_V1_4',period:PERIOD} as never);
   const a=await x.customer.advise({kind:'OWNER',groupId:st.groupId,secret},st.groupId,parsed.rows);assert.ok(a.ok);return a;
  };
  await check(`[${mode}] twelve identical adult ski sets (more than the recommended 150 cm provisional bucket holds): advise finds any shorter/longer alternatives, the group is held and freed`,async()=>{
   const row=csvRow({id:'',sport:'SKI',eq:'SET',tier:'REGULAR',body:ADULT,wear:false},'x');
   const a=await adviseOf(Array.from({length:12},()=>row));assert.equal(a.joint,'FEASIBLE');assert.equal(a.summary.short,0);
   if(mode==='PROVISIONAL')assert.ok(a.advice.some(v=>v.reason==='JOINT_ALTERNATIVE'),'some rows moved to a neighbouring length (the 150 cm bucket holds 7)');
   const o=await run(x,Array.from({length:12},(_,i)=>csvRow({id:'',sport:'SKI',eq:'SET',tier:'REGULAR',body:ADULT,wear:false},'x'+i)),'CANCEL');assert.equal(o.stage,'DONE',JSON.stringify(o));
  });
  await check(`[${mode}] a real shortage is localised per row: some toddlers' ski sets are READY, the surplus SHORT, nothing is held`,async()=>{
   const kid:Body={age:3,height:90,weight:14,foot:15,type:'TYPE_I'};const row=csvRow({id:'',sport:'SKI',eq:'SET',tier:'REGULAR',body:kid,wear:false},'k');
   const a=await adviseOf(Array.from({length:60},()=>row));assert.notEqual(a.joint,'FEASIBLE');
   assert.ok(a.summary.ready>0&&a.summary.short>0&&a.summary.ready+a.summary.short===60,JSON.stringify(a.summary));
   const o=await run(x,Array.from({length:60},(_,i)=>csvRow({id:'',sport:'SKI',eq:'SET',tier:'REGULAR',body:kid,wear:false},'k'+i)),'HOLD');assert.equal(o.stage,'ADVISE');
   assert.deepEqual(await globalActive(x),{concrete:0,provisional:0,wear:0},'a refused group holds nothing');
  });
  // ---- owner policy B: virtual poles -------------------------------------------------------------------------------------------------------------
  const kidSpec=(eq:readonly Family[],body:Body,extra:Partial<Spec>={}):Spec=>({id:'',sport:'SKI',eq,tier:'REGULAR',body,wear:false,...extra});
  await check(`[${mode}] tiny child: the pole is always served (no minimum height, no length), kept in the hold, a pole-only row is READY and counts one pooled pole`,async()=>{
   const tiny:Body={age:3,height:90,weight:14,foot:15,type:'TYPE_I'};
   for(const eq of [['SKI','POLE'],['SKI_BOOT','POLE'],['SKI','SKI_BOOT','POLE']] as const){
    const withPole=await run(x,[csvRow(kidSpec(eq,tiny),'t')],'RELEASE');assert.equal(withPole.stage,'DONE',eq.join('+')+' '+JSON.stringify(withPole));
    const sel=(await x.db.pool.query('SELECT selection FROM group_members WHERE group_id=$1',[(withPole as {groupId:string}).groupId])).rows[0].selection as {items:{family:string}[]};
    assert.deepEqual(sel.items.map(i=>i.family).sort(),[...eq].sort(),'the pole is part of the hold');
    const a=await adviseOf([csvRow(kidSpec(eq,tiny),'t'),csvRow(COMPANION,'c')]);assert.equal((a.advice[0] as {notes?:string[]}).notes,undefined);assert.equal(a.advice[0]!.state,'READY');
   }
   const only=await run(x,[csvRow(kidSpec(['POLE'],tiny),'t'),csvRow(COMPANION,'c')],'RELEASE');assert.equal(only.stage,'DONE',JSON.stringify(only));
   assert.deepEqual(await globalActive(x),{concrete:0,provisional:0,wear:0},'a released group holds nothing');
  });
  await check(`[${mode}] a pole row at any height (102, 105, 125 cm) is READY with no length shown to the customer; a pole never takes ski/boot stock`,async()=>{
   for(const h of [102,105,125]){const a=await adviseOf([csvRow(kidSpec(['SKI','POLE'],{...KID,height:h}),'t'),csvRow(COMPANION,'c')]);assert.equal(a.advice[0]!.state,'READY');assert.equal((a.advice[0] as {poleCm?:number}).poleCm,undefined);assert.equal((a.advice[0] as {notes?:string[]}).notes,undefined);}
   const adult=await adviseOf([csvRow(kidSpec(['SKI','POLE'],ADULT),'a')]);assert.equal(adult.advice[0]!.state,'READY','an adult pole row is READY');
  });
  await check(`[${mode}] pole pool cap: groups of only poles hold up to max(skis,boots)+30 people per day, one more is refused and nothing stays active, releasing frees the whole pool`,async()=>{
   const {poleTotal}=await import('../../packages/core/src/inventory/pole-capacity');
   const total=await poleTotal(x.db.pool);assert.ok(total>30);
   const ids:string[]=[];let left=total;
   while(left>0){const n=Math.min(100,left);const o=await run(x,Array.from({length:n},(_,i)=>csvRow(kidSpec(['POLE'],KID),'cap'+ids.length+'-'+i)),'HOLD');assert.equal(o.stage,'HELD',JSON.stringify(o));ids.push((o as {groupId:string}).groupId);left-=n;}
   const holdsNow=async()=>Number((await x.db.pool.query("SELECT count(*) n FROM inventory_holds WHERE state='ACTIVE'")).rows[0].n);const holdsFull=await holdsNow();
   const extra=await run(x,[csvRow(kidSpec(['POLE'],KID),'extra')],'HOLD').catch(e=>({stage:'REFUSED',code:errCode(e)}));
   assert.notEqual(extra.stage,'HELD','one person beyond the pool must be refused: '+JSON.stringify(extra));
   assert.equal(await holdsNow(),holdsFull,'the refused group holds nothing');
   for(const id of ids){const rev=(await x.db.pool.query('SELECT revision FROM group_orders WHERE id=$1',[id])).rows[0].revision as number;await x.svc.release(x.admin,id,{requestKey:randomUUID(),expectedRevision:rev,reason:'SYNTHETIC release pool'});}
   assert.deepEqual(await globalActive(x),{concrete:0,provisional:0,wear:0});
   const again=await run(x,[csvRow(kidSpec(['POLE'],KID),'again')],'RELEASE');assert.equal(again.stage,'DONE',JSON.stringify(again));
  });
  await check(`[${mode}] pole pool race: an ordinary booking and a group asking for the last unit at the same moment never over-allocate (exactly one wins), whichever is first`,async()=>{
   const {poleTotal}=await import('../../packages/core/src/inventory/pole-capacity');
   const {requestFor}=await import('../inventory/fixture');
   const total=await poleTotal(x.db.pool);
   const poleReq=(people:number)=>{const c=requestFor('2035-02-10');c.contractVersion='INTEGRATED_V1_4';c.members=Array.from({length:people},(_,i)=>({...structuredClone(requestFor('2035-02-10').members[0]!),key:'person-'+(i+1),product:'SINGLE' as const,items:[{family:'POLE' as const,variantIds:[]}]}));return c;};
   const ordinary:string[]=[];
   for(let left=total-1;left>0;left-=20){const r=await x.holds.command('create',randomUUID(),poleReq(Math.min(20,left)),undefined,undefined);assert.equal(r.result,'CREATED');ordinary.push(r.holdId!);}
   const [o,g]=await Promise.all([x.holds.command('create',randomUUID(),poleReq(1),undefined,undefined).then(r=>r.result,()=>'REFUSED'),run(x,[csvRow(kidSpec(['POLE'],KID),'race')],'HOLD').then(r=>r.stage,()=>'REFUSED')]);
   const winners=(o==='CREATED'?1:0)+(g==='HELD'?1:0);assert.equal(winners,1,'exactly one of the two requests gets the last unit: '+o+' / '+g);
   const used=Number((await x.db.pool.query("SELECT coalesce(sum((SELECT count(*) FROM jsonb_array_elements(h.conditions->'members') m CROSS JOIN LATERAL jsonb_array_elements(m->'items') i WHERE i->>'family'='POLE')),0) n FROM inventory_holds h WHERE h.state='ACTIVE'")).rows[0].n);
   assert.equal(used,total,'the pool is used exactly to its total, never beyond');
   for(const id of (await x.db.pool.query("SELECT id FROM inventory_holds WHERE state='ACTIVE'")).rows.map(r=>r.id as string)){
    const grp=(await x.db.pool.query('SELECT p.group_id FROM group_order_parts p WHERE p.hold_id=$1',[id])).rows[0]?.group_id as string|undefined;
    if(grp){const rev=(await x.db.pool.query('SELECT revision FROM group_orders WHERE id=$1',[grp])).rows[0].revision as number;await x.svc.release(x.admin,grp,{requestKey:randomUUID(),expectedRevision:rev,reason:'SYNTHETIC release race'});}
    else await x.holds.command('cancel',randomUUID(),undefined,id);
   }
   assert.deepEqual(await globalActive(x),{concrete:0,provisional:0,wear:0});
  });
  await check(`[${mode}] pole-only people never need a stock-bearing companion: 22 people (20 pole-only + 2 boots) make 2 parts, the all-pole part holds no claim, the other is protected; 21 people with 1 boots person is accepted too`,async()=>{
   const poleRow=(i:number)=>csvRow(kidSpec(['POLE'],KID),'pole'+i),boots=(i:number)=>csvRow(kidSpec(['SKI_BOOT'],ADULT),'boot'+i);
   const rows=[...Array.from({length:20},(_,i)=>poleRow(i)),boots(1),boots(2)];
   for(const end of ['RELEASE','CANCEL'] as const){
    const o=await run(x,rows,end);assert.equal(o.stage,'DONE',JSON.stringify(o));assert.equal((o as {states:string[]}).states.length,22);
    const parts=(await x.db.pool.query('SELECT part_no,member_count,claim_count FROM group_order_parts WHERE group_id=$1 ORDER BY part_no',[(o as {groupId:string}).groupId])).rows;
    assert.equal(parts.length,2);assert.deepEqual(parts.map(p=>[Number(p.member_count),Number(p.claim_count)>0]),[[20,false],[2,true]],'the all-pole part holds no claim: '+JSON.stringify(parts));
    assert.equal(await poleClaimRows(x,(o as {groupId:string}).groupId),0);
   }
   const o21=await run(x,[...Array.from({length:20},(_,i)=>poleRow(i)),boots(1)],'RELEASE');assert.equal(o21.stage,'DONE',JSON.stringify(o21));
  });
  await check(`[${mode}] a group of only poles (kids and adults) is accepted: READY, priced, held with no claim at all, freed`,async()=>{
   for(const end of ['RELEASE','CANCEL'] as const){
    const o=await run(x,[csvRow(kidSpec(['POLE'],KID),'p0'),csvRow(kidSpec(['POLE'],ADULT),'p1'),csvRow(kidSpec(['POLE'],KID),'p2')],end);
    assert.equal(o.stage,'DONE',JSON.stringify(o));assert.deepEqual((o as {claims:unknown}).claims,{concrete:0,provisional:0,wear:0});assert.ok((o as {total:number}).total>0);
   }
   const w=await run(x,[csvRow(kidSpec(['POLE'],KID,{wear:true}),'pw')],'RELEASE');assert.equal(w.stage,'DONE',JSON.stringify(w));
  });
  if(mode==='PROVISIONAL')await check(`[PROVISIONAL] 100 people on the accepted Production stock alone (no top-up): SHORT only where the stock really runs out, every READY row is really held together`,async()=>{
   // Regression (2026-12-05, Production): a 43/88-person CSV was answered with many false SHORT rows because the row localisation ran out
   // of its wall-clock budget and then fell back to the physical-only plan (always INSUFFICIENT when there is no physical unit).
   const giant=csvRow({id:'',sport:'SKI',eq:['SKI_BOOT'],tier:'REGULAR',body:{age:30,height:190,weight:100,foot:31.5,type:'TYPE_II'},wear:false},'giant');
   const rows=[...Array.from({length:97},(_,i)=>csvRow({id:'',sport:i%2?'SNOWBOARD':'SKI',eq:'SET',tier:'REGULAR',body:BODIES[2+Math.floor(i/2)%7]!,wear:i%7===0},'big'+(i+1))),giant,giant.map((v,k)=>k===0?'giant2':v),giant.map((v,k)=>k===0?'giant3':v)];
   let t0=Date.now();const all=await run(x,rows,'RELEASE') as unknown as {stage:string;states:string[];joint:string};const adviseMs=Date.now()-t0;
   assert.equal(all.stage,'ADVISE',JSON.stringify(all).slice(0,300));assert.equal(all.joint,'INSUFFICIENT');assert.equal(all.states.length,100);
   assert.equal(all.states[97],'READY','the first 31.5 boot fits');assert.ok(all.states.slice(98).includes('SHORT'),'the scarce 31.5 boot runs out');
   const short=all.states.flatMap((st,i)=>st==='SHORT'?[i]:[]);assert.ok(all.states.every(st=>st==='READY'||st==='SHORT'),all.states.join());
   // No false READY: the READY rows alone are held together, atomically, and freed.
   t0=Date.now();const held=await run(x,rows.filter((_,i)=>!short.includes(i)),'RELEASE');const heldMs=Date.now()-t0;
   assert.equal(held.stage,'DONE',JSON.stringify(held).slice(0,300));
   // No false SHORT: each SHORT row really cannot join the READY rows listed before it.
   for(const s of short){const o=await run(x,[...rows.slice(0,s).filter((_,i)=>!short.includes(i)),rows[s]!],'RELEASE') as unknown as {stage:string;states:string[]};
    assert.equal(o.stage,'ADVISE',`row ${s+1} was reported short but fits: ${JSON.stringify(o).slice(0,200)}`);assert.equal(o.states.at(-1),'SHORT',`row ${s+1}`);}
   assert.deepEqual(await globalActive(x),{concrete:0,provisional:0,wear:0},'nothing stays active');
   REPORT.push(`PROVISIONAL | 100 people | advise ${adviseMs} ms | short rows ${short.map(i=>i+1).join(',')} | ready rows held+freed ${heldMs} ms`);
  });
  if(mode==='PROVISIONAL')await check(`[PROVISIONAL] an undecided plan (INDETERMINATE / TRANSFER_PLAN_REQUIRED) is never reported as SHORT or as "everyone fits": the check fails closed and holds nothing`,async()=>{
   // TD #7425964600: only a proven shortage may become a SHORT row. The planner answers INDETERMINATE at its scope limits, so the joint plan and
   // every localisation probe are forced to undecided answers here (the real limits are not reachable with the accepted stock).
   const giant=csvRow({id:'',sport:'SKI',eq:['SKI_BOOT'],tier:'REGULAR',body:{age:30,height:190,weight:100,foot:31.5,type:'TYPE_II'},wear:false},'giant');
   const rows=[...Array.from({length:20},(_,i)=>csvRow({id:'',sport:i%2?'SNOWBOARD':'SKI',eq:'SET',tier:'REGULAR',body:BODIES[2+i%7]!,wear:false},'u'+(i+1))),giant,giant.map((v,k)=>k===0?'giant2':v),giant.map((v,k)=>k===0?'giant3':v)];
   const svc=x.customer as unknown as Record<'cover'|'coverLocal',(...a:unknown[])=>Promise<string>>;const realCover=svc.cover,realLocal=svc.coverLocal;
   // INDETERMINATE is a retryable 503; TRANSFER_PLAN_REQUIRED is deterministic and keeps its own code (own message, not "please retry").
   const expectUndecided=async(label:string,want:string)=>{let code:string|undefined;try{const o=await run(x,rows,'RELEASE');assert.fail(`${label}: answered ${JSON.stringify(o).slice(0,200)}`);}catch(e){code=errCode(e);}assert.equal(code,want,label);};
   try{
    for(const f of ['INDETERMINATE','TRANSFER_PLAN_REQUIRED']){
     svc.cover=async()=>f;await expectUndecided(`joint ${f}`,f);svc.cover=realCover;
     // A real joint shortage, then undecided localisation probes beyond the first few rows: still no SHORT row and no "fits".
     let calls=0;svc.coverLocal=async function(this:unknown,...a:unknown[]){return ++calls>2?f:realLocal.apply(this,a);};await expectUndecided(`localisation ${f}`,f);svc.coverLocal=realLocal;
    }
   }finally{svc.cover=realCover;svc.coverLocal=realLocal;}
   // With the real planner back, the same rows give a decided answer again.
   const again=await run(x,rows,'RELEASE') as unknown as {stage:string;joint:string;states:string[]};assert.equal(again.stage,'ADVISE');assert.equal(again.joint,'INSUFFICIENT');assert.ok(again.states.includes('SHORT'));
   assert.deepEqual(await globalActive(x),{concrete:0,provisional:0,wear:0},'nothing stays active');
  });
  if(mode==='PROVISIONAL')await check(`[PROVISIONAL] an undecided per-row check (the individual prober) is never shown as SHORT: all rows, one row, a transfer, and at save time — the check fails closed with its own code and nothing is saved or held`,async()=>{
   // TD #7440908388 HIGH 1: the per-row recommendation used to turn INDETERMINATE / TRANSFER_PLAN_REQUIRED probe answers into a SHORT row, and
   // a row without a default never reached the joint check, so "everyone fits" could be shown with undecided rows. The prober itself is
   // replaced here (the real planner limits are not reachable with the accepted stock).
   const rows=Array.from({length:6},(_,i)=>csvRow({id:'',sport:i%2?'SNOWBOARD':'SKI',eq:'SET',tier:'REGULAR',body:BODIES[2+i]!,wear:i===0},'p'+(i+1)));
   const cu=x.customer as unknown as {prober:(...a:unknown[])=>(m:unknown)=>Promise<string>;saveRows:(...a:unknown[])=>Promise<unknown>};const realProber=cu.prober,realSave=cu.saveRows;
   const membersOf=async(id:string)=>(await x.db.pool.query('SELECT count(*)::int AS n FROM group_members WHERE group_id=$1',[id])).rows[0].n as number;
   const expectCode=async(label:string,want:string)=>{let code:string|undefined;try{const o=await run(x,rows,'RELEASE');assert.fail(`${label}: answered ${JSON.stringify(o).slice(0,200)}`);}catch(e){code=errCode(e);}assert.equal(code,want,label);};
   try{
    for(const f of ['INDETERMINATE','TRANSFER_PLAN_REQUIRED']){
     // every probe undecided (no row has any proven candidate)
     cu.prober=function(this:unknown){return async()=>f;};await expectCode(`all rows ${f}`,f);cu.prober=realProber;
     // one row undecided, the others decided by the real planner
     cu.prober=function(this:unknown,...a:unknown[]){const real=realProber.apply(this,a);return async(m:unknown)=>JSON.stringify(m).includes('SNOWBOARD')&&JSON.stringify(m).includes('"ADULT"')?f:real(m);};await expectCode(`one row ${f}`,f);cu.prober=realProber;
     // decided at advise time, undecided when the server re-derives the rows at save time: SAVE refused with the same code, nothing stored
     cu.saveRows=async function(this:unknown,...a:unknown[]){cu.prober=function(this:unknown){return async()=>f;};try{return await realSave.apply(this,a);}finally{cu.prober=realProber;}};
     const o=await run(x,rows,'RELEASE') as {stage:string;code?:string;groupId?:string};cu.saveRows=realSave;
     assert.equal(o.stage,'SAVE',JSON.stringify(o));assert.equal(o.code,f);assert.equal(await membersOf(o.groupId!),0,'nothing saved from an undecided re-derivation');
    }
   }finally{cu.prober=realProber;cu.saveRows=realSave;}
   assert.deepEqual(await globalActive(x),{concrete:0,provisional:0,wear:0},'nothing held');
   const ok=await run(x,rows,'RELEASE');assert.equal(ok.stage,'DONE',JSON.stringify(ok).slice(0,200));
  });
  await check(`[${mode}] maximum upload (100 rows over the full body range, ski and snowboard sets, some with wear) is held atomically and freed`,async()=>{
   // Mechanics test, not a stock test: 100 people drawn evenly over the whole body range need more stock than the accepted sources hold for the
   // extreme sizes, so every Regular size gets +40 first (an extra synthetic provisional source / extra assets and poles). Runs last for that reason.
   await x.asOwner('SYNTHETIC csv-combinations top-up',async c=>{
    if(mode==='PROVISIONAL'){
     const b=(await c.query<{family:string;age:string;booking_size:string}>("SELECT DISTINCT b.family,b.age,b.booking_size FROM provisional_capacity_buckets b JOIN provisional_capacity_sources s ON s.id=b.source_id WHERE b.active AND b.size_mapping_status='MAPPED' AND s.source_sha256<>$1 AND b.family IN ('SKI','SNOWBOARD','SKI_BOOT','SNOWBOARD_BOOT','POLE')",[SYNTHETIC_PREMIUM_SHA])).rows;
     await c.query('SELECT provisional_capacity_register_source($1,$2,$3::jsonb)',['70b0'+'0'.repeat(60),'SYNTHETIC csv-combinations top-up',JSON.stringify(b.map(r=>({family:r.family,age:r.age,source_size:r.booking_size,booking_size:r.booking_size,size_mapping_status:'MAPPED',quantity:40,provenance:'SYNTHETIC top-up'})))]);
    }else{
     for(const v of (await c.query<{id:string;family:string}>("SELECT id,family FROM ledger_variants WHERE tier='REGULAR' AND family IN ('SKI','SKI_BOOT','SNOWBOARD','SNOWBOARD_BOOT')")).rows)for(let n=0;n<40;n++)await c.query(`INSERT INTO ledger_assets(id,variant_id,family,initial_store_id,store_id,status,bsl_status,bsl_evidence,notes,source_kind,source_document,source_locator) VALUES(gen_random_uuid(),$1,$2,'MOUNTAIN_BASE','MOUNTAIN_BASE','AVAILABLE',$3,'','','SYNTHETIC','tests/group/csv-combinations.ts',$4)`,[v.id,v.family,v.family==='SKI_BOOT'?'UNVERIFIED':'NOT_APPLICABLE','top-'+v.id+'-'+n]);
     await c.query('UPDATE ledger_poles SET quantity=quantity+40,version=version+1');
    }
   });
   const rows=Array.from({length:100},(_,i)=>csvRow({id:'',sport:i%2?'SNOWBOARD':'SKI',eq:'SET',tier:'REGULAR',body:BODIES[Math.floor(i/2)%BODIES.length]!,wear:i%5===0},'row'+(i+1)));
   const o=await run(x,rows,'RELEASE');assert.equal(o.stage,'DONE',JSON.stringify(o).slice(0,300));assert.equal((o as {states:string[]}).states.length,100);
   const o2=await run(x,rows,'CANCEL');assert.equal(o2.stage,'DONE',JSON.stringify(o2).slice(0,300));
  });
 }finally{await x.close();}
}
console.log(REPORT.join('\n'));
console.log(`group-csv-combinations: ${count} checks PASS`);
void stage;
