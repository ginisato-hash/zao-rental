import {wearCapacity,wearCapacityDetailed} from './wear-capacity';
import type {PoolClient} from 'pg';
import {groupCustodyLinkActive} from '../group/custody-link';
import {HoldError,normalizePeriod,variantMatches,isWear,isPole,isFitAccessory,type HoldConditions,type Feasibility,type PaymentBoundary} from '../../../contracts/src/hold';
import {transferProjection,destinationFeasible,sourceReservations} from '../transfer/projection';
import {dependencyScope,type ScopeNode} from './dependency-scope';
import {matchPeriods,type Demand,type Placement} from './period-matching';
import {poleCapacity} from './pole-capacity';
import {provisionalCapacity,type ProvisionalRequirement} from './provisional-capacity';
import {canonicalSize} from '../../../contracts/src/size';
import type {ProvisionalFamily} from '../operations/provisional-capacity-source';
// Internal repository functions: caller must hold inventory lock and establish authorization.
// Shared by HOLD and authenticated booking operations; no HTTP or principal bypass API.
type Conn=Pick<PoolClient,'query'>;
type HoldRow={id:string;reservation_id:string;owner_id:string;pickup_store:string;return_store:string;conditions:HoldConditions;expires_at:Date;due_at:Date;state:'ACTIVE'|'EXPIRED'|'RELEASED';payment_state:PaymentBoundary;allocation_stage:string;version:number;transfer_attention:string|null;confirmed_at:Date|null;buffer_override:boolean};
type Unit={id:string;variant_id:string;family:string;age:string;tier:string;store_id:string;quantity:number;status:string;transfer_piece_id?:string;physical_pole_id?:string};
type Claim={transfer_piece_id:string|null;hold_id:string;requirement_key:string;asset_id:string|null;pole_id:string|null;pole_slot:number|null;day:string;start:string;end:string;pickup_store:string;return_store:string;buffer_override:boolean};
type Witness={transferPiece:string|null;holdId:string;key:string;asset:string|null;pole:string|null;slots:Record<string,number>};
export async function planAllocation(c:Conn,conditions:HoldConditions,now:Date,ignore:string|null=null,pin?:{requirementKey:string;assetId:string}|ReadonlyMap<string,string>,excludeKeys?:ReadonlySet<string>,wearFeasible?:boolean,bufferOverride=false,maxRequirements=240):Promise<{result:Feasibility;witness:Witness[];replanned:string[];linked?:string[]}>{
  if(new Date(normalizePeriod(conditions.period).dueAt)<=now)throw new HoldError('PERIOD_ENDED');
  // Bounded metadata scan, not a LIMIT that silently discards existing promises.
  const nodes=(await c.query<ScopeNode>(`SELECT id,occupancy_start::text AS start,CASE WHEN pickup_store<>return_store THEN '9999-12-31' ELSE occupancy_end::text END AS end,
   ARRAY(SELECT DISTINCT jsonb_array_elements_text(item->'variantIds') FROM jsonb_array_elements(conditions->'members') member CROSS JOIN LATERAL jsonb_array_elements(member->'items') item WHERE item->>'family' NOT IN ('WEAR_JACKET','WEAR_PANTS')) AS variants
   FROM inventory_holds WHERE state='ACTIVE' AND (expires_at>$1 OR payment_state IN ('PENDING','UNKNOWN','SUCCESS') OR allocation_stage<>'PROVISIONAL') AND ($2::uuid IS NULL OR id<>$2) ORDER BY id LIMIT 10001`,[now,ignore])).rows;
  if(nodes.length>10000)return {result:'INDETERMINATE',witness:[],replanned:[]};
  let scope:string[];try{scope=dependencyScope({id:'candidate',start:conditions.period.startDate,end:conditions.pickupStore===conditions.returnStore?conditions.period.endDate:'9999-12-31',variants:conditions.members.flatMap(m=>m.items.filter(i=>!isWear(i.family)).flatMap(i=>i.variantIds))},nodes);}catch(e){if(e instanceof HoldError&&e.code==='INDETERMINATE')return {result:'INDETERMINATE',witness:[],replanned:[]};throw e;}
  const live=(await c.query<HoldRow>('SELECT * FROM inventory_holds WHERE id=ANY($1::uuid[]) ORDER BY id',[scope])).rows;
  const pinned=(await c.query<{hold_id:string}>(`SELECT DISTINCT cl.hold_id FROM inventory_claims cl JOIN transfer_pieces p ON p.id=cl.transfer_piece_id JOIN transfer_batches b ON b.id=p.batch_id WHERE cl.active AND cl.hold_id=ANY($2::uuid[]) AND (p.state<>'PLANNED' OR b.issue IS NOT NULL OR b.planned_ready_at<$1)`,[now,scope])).rows.map(r=>r.hold_id);
  // V3 (TD correction, P2): a live hold with any ACTIVE provisional_capacity_claims row is treated
  // as fixed for another candidate's automatic physical replan — exactly like a pinned in-flight
  // transfer above — never silently given a NEW physical claim by someone else's replan while its
  // own provisional claim stays active (which would leave two witnesses, one physical one
  // provisional, for the same requirement). That hold may move from provisional to physical only
  // via its own explicit amend/reassign command, which replans through this same function for
  // itself as the candidate, not as another hold's automatic replan target.
  const provisionalBacked=(await c.query<{hold_id:string}>(`SELECT DISTINCT hold_id FROM provisional_capacity_claims WHERE state='ACTIVE' AND hold_id=ANY($1::uuid[])`,[scope])).rows.map(r=>r.hold_id);
  const mutable=live.filter(h=>(!h.buffer_override||bufferOverride)&&h.due_at>now&&!h.transfer_attention&&!pinned.includes(h.id)&&!provisionalBacked.includes(h.id)&&h.allocation_stage==='PROVISIONAL'&&(['NONE','FAILURE'].includes(h.payment_state)||h.payment_state==='SUCCESS'&&h.confirmed_at instanceof Date));
  // All non-replanned live promises remain fixed, including outside the closure.
  const fixedIds=nodes.filter(h=>!mutable.some(m=>m.id===h.id)).map(h=>h.id);
  const jobs=[...mutable.map(h=>({id:h.id,c:h.conditions})),{id:'candidate',c:conditions}];
  const requirements=jobs.flatMap(j=>j.c.members.flatMap(m=>m.items.filter(i=>!isWear(i.family)).map(item=>({...item,member:m,key:j.id+'/'+m.key+':'+item.family,memberKey:m.key+':'+item.family,job:j}))))
   // Provisional-capacity fallback (candidate side only): a requirement here is entirely removed
   // from the physical bipartite match — never merely deprioritized — so planMixedAllocation's
   // physical retry genuinely solves only for what remains, and the excluded requirement's own
   // period is satisfied exclusively from the separate provisional pool, never double-claimed.
   .filter(r=>!excludeKeys?.has(r.key));
  if(requirements.length>maxRequirements)return {result:'INDETERMINATE',witness:[],replanned:[]};
  // Variants linked by one requirement that accepts several of them (this request or a re-planned guest hold): such variants compete for
  // units, which planMixedAllocation's shortage proof must know about.
  const linked=[...new Set(requirements.filter(r=>!isPole(r.family)&&r.variantIds.length>1).flatMap(r=>r.variantIds))];
  const checkedRequirements=[...requirements,...conditions.members.flatMap(m=>m.items.filter(i=>isWear(i.family)).map(item=>({...item,member:m})))];
  const variantIds=[...new Set(checkedRequirements.flatMap(r=>r.variantIds))];
  const transfers=await transferProjection(c,variantIds);if(transfers.length>3000)return {result:'INDETERMINATE',witness:[],replanned:[]};
  const variants=(await c.query<import('../../../contracts/src/hold').PromiseVariant&{size:string}>(`SELECT v.id,v.family,v.age,v.tier,v.size,v.model_id,to_jsonb(v)->'compatible_sports' AS compatible_sports,to_jsonb(m)->>'catalog_season' AS catalog_season FROM ledger_variants v JOIN ledger_models m ON m.id=v.model_id WHERE v.id=ANY($1::uuid[])`,[variantIds])).rows;
  for(const r of checkedRequirements)for(const variantId of r.variantIds){const v=variants.find(v=>v.id===variantId);if(!variantMatches(r.member,r,v))throw new HoldError('VARIANT_MISMATCH');}
  // wearFeasible===undefined (every existing caller): computed here exactly as before, unchanged
  // behavior. planMixedAllocation passes an already-computed value instead, since it resolves wear
  // feasibility itself (with its own provisional-capacity fallback) before calling this function.
  // `bufferOverride` must still be threaded through this internal recompute — otherwise a caller
  // that itself received bufferOverride=true would silently have it discarded here, re-deriving
  // wear feasibility under the strict public ceiling regardless.
  // Poles: one shared quantity pool (max(skis,boots)+30), checked under the same global lock; never matched to a unit.
  if(!(await poleCapacity(c,conditions,now,ignore)).feasible)return {result:'INSUFFICIENT',witness:[],replanned:[]};
  const wear=wearFeasible===undefined?await wearCapacity(c,conditions,now,ignore,bufferOverride):{feasible:wearFeasible};
  if(!wear.feasible)return {result:'INSUFFICIENT',witness:[],replanned:[]};
  const units=(await c.query<Unit>(`SELECT a.id,a.variant_id,a.family,v.age,v.tier,a.store_id,1 AS quantity,a.status FROM ledger_assets a JOIN ledger_variants v ON v.id=a.variant_id WHERE a.variant_id=ANY($1::uuid[]) UNION ALL SELECT p.id,p.variant_id,p.family,v.age,v.tier,p.store_id,p.quantity,p.status FROM ledger_poles p JOIN ledger_variants v ON v.id=p.variant_id WHERE p.variant_id=ANY($1::uuid[]) ORDER BY id LIMIT 3001`,[variantIds])).rows;
  // Property-wide denominator before transfer projection adjusts representations. Count each
  // registered lendable unit once, irrespective of store; claims are usage, never capacity.
  const operationalTotal=new Map<string,number>();
  for(const u of units)if(u.status==='AVAILABLE')operationalTotal.set(u.variant_id,(operationalTotal.get(u.variant_id)??0)+u.quantity);
  for(const u of [...units])if(u.family==='POLE'){u.quantity-=transfers.filter(p=>p.destination_pole_id===u.id&&p.state==='READY').length;for(const p of transfers.filter(p=>p.destination_pole_id===u.id&&!['CANCELLED','CLOSED'].includes(p.state)))units.push({...u,id:p.id,quantity:1,transfer_piece_id:p.id,physical_pole_id:u.id});}
  if(units.length>3000)return {result:'INDETERMINATE',witness:[],replanned:[]};
  // Only absent relevant stock permits a durable exemption; unavailable stock remains tracked.
  // Poles are never inventory-managed (owner spec): every pole requirement is exempt, whatever stock, transfers or other promises exist.
  const poleExempt=new Set(requirements.filter(r=>isPole(r.family)).map(r=>r.key));
  const fixedClaims=(await c.query<Claim>(`SELECT c.transfer_piece_id,c.hold_id,c.requirement_key,c.asset_id,c.pole_id,c.pole_slot,c.day::text,h.occupancy_start::text AS start,h.occupancy_end::text AS end,h.pickup_store,h.return_store,h.buffer_override FROM inventory_claims c JOIN inventory_holds h ON h.id=c.hold_id WHERE c.active AND h.id=ANY($1::uuid[]) AND (c.asset_id=ANY($2::uuid[]) OR c.pole_id=ANY($2::uuid[]) OR c.transfer_piece_id=ANY($2::uuid[])) LIMIT 100001`,[fixedIds,units.flatMap(u=>[u.id,...(u.physical_pole_id?[u.physical_pole_id]:[])])])).rows;
  const constraints=(await c.query<{asset_id:string|null;pole_id:string|null;kind:string;start:string;end:string}>(`SELECT asset_id,pole_id,kind,starts_on::text AS start,ends_on::text AS end FROM inventory_constraints x WHERE x.asset_id=ANY($1::uuid[]) OR x.pole_id=ANY($1::uuid[]) LIMIT 10001`,[units.flatMap(u=>[u.id,...(u.physical_pole_id?[u.physical_pole_id]:[])])])).rows;
  // A loan has a hold of its own (group loans) only once the custody link (0065) exists; before that every loan belongs to a booking.
  const holdOfLoan=(await groupCustodyLinkActive(c))?'coalesce(b.hold_id,l.hold_id)':'b.hold_id';
  const custody=(await c.query<{id:string;asset_id:string|null;pole_id:string|null;start:string;end:string;hold_id:string;requirement_key:string}>(`SELECT x.id,x.asset_id,x.pole_id,x.starts_on::text AS start,x.ends_on::text AS end,${holdOfLoan} AS hold_id,l.requirement_key FROM rental_inventory_blocks x JOIN rental_loan_items l ON l.id=x.id LEFT JOIN rental_bookings b ON b.id=l.booking_id WHERE x.asset_id=ANY($1::uuid[]) OR x.pole_id=ANY($1::uuid[]) LIMIT 10001`,[units.flatMap(u=>[u.id,...(u.physical_pole_id?[u.physical_pole_id]:[])])])).rows;
  if(custody.length>10000)return {result:'INDETERMINATE',witness:[],replanned:[]};
  constraints.push(...custody.filter(x=>x.asset_id).map(x=>({...x,kind:'CUSTODY_BLOCK'})));
  if(fixedClaims.length>100000||constraints.length>10000)return {result:'INDETERMINATE',witness:[],replanned:[]};
  const fixed:Placement[]=[...sourceReservations(transfers),...new Map(fixedClaims.filter(x=>x.pickup_store!==x.return_store||x.end>=requirements.reduce((min,r)=>r.job.c.period.startDate<min?r.job.c.period.startDate:min,'9999-12-31')).map(x=>[x.hold_id+'/'+x.requirement_key,{key:x.hold_id+'/'+x.requirement_key,unit:(x.asset_id??x.transfer_piece_id??x.pole_id)!,start:x.start,end:x.pickup_store===x.return_store?x.end:'9999-12-31'}])).values()];
  // CLOSED stops virtual projection, not the no-same-day-reuse promise of physical transport.
  const receivedDay=(await c.query<{id:string;unit:string;day:string}>(`SELECT p.id,coalesce(p.asset_id,p.destination_pole_id) AS unit,b.scheduled_date::text AS day FROM transfer_pieces p JOIN transfer_batches b ON b.id=p.batch_id WHERE p.state='CLOSED' AND coalesce(p.asset_id,p.destination_pole_id)=ANY($1::uuid[]) AND b.scheduled_date BETWEEN $2::date AND $3::date`,[units.map(u=>u.id),jobs.reduce((d,j)=>j.c.period.startDate<d?j.c.period.startDate:d,'9999-12-31'),jobs.reduce((d,j)=>j.c.period.endDate>d?j.c.period.endDate:d,'0001-01-01')])).rows;
  for(const x of custody.filter(x=>x.pole_id)){const old=fixed.find(p=>p.key===x.hold_id+'/'+x.requirement_key&&p.unit===x.pole_id);if(old){if(old.end<x.end)old.end=x.end;}else fixed.push({key:'custody/'+x.id,unit:x.pole_id!,start:x.start,end:x.end});}
  fixed.push(...receivedDay.map(p=>({key:'received/'+p.id,unit:p.unit,start:p.day,end:p.day})));
  // A second, diagnostic-only match relaxes custody/transfer constraints. It never creates claims.
  // Only report a transfer prerequisite if those constraints actually explain infeasibility.
  const demandsFor=(diagnostic:boolean):Demand[]=>requirements.filter(r=>!isWear(r.family)&&!poleExempt.has(r.key)).map(r=>{
   const start=r.job.c.period.startDate,end=diagnostic||r.job.c.pickupStore===r.job.c.returnStore?r.job.c.period.endDate:'9999-12-31';
   const candidates=units.filter(u=>{
    const pinnedUnit=pin instanceof Map?pin.get(r.memberKey):pin&&'requirementKey' in pin&&r.memberKey===pin.requirementKey?pin.assetId:undefined;
    if(pinnedUnit&&r.job.id==='candidate'&&u.id!==pinnedUnit)return false;
    if(!r.variantIds.includes(u.variant_id)||u.status!=='AVAILABLE'||u.quantity<1)return false;
    if(!diagnostic){
     const movement=transfers.find(p=>u.family==='POLE'?p.id===u.transfer_piece_id:p.asset_id===u.id&&!['CANCELLED','CLOSED'].includes(p.state));
     if(movement){if(u.family==='POLE'){if(!destinationFeasible(movement,r.job.c,now))return false;}else if(!(movement.state==='PLANNED'&&r.job.c.pickupStore===movement.source_store&&r.job.c.period.endDate<=movement.scheduled_date)||r.job.c.pickupStore!==r.job.c.returnStore){if(!destinationFeasible(movement,r.job.c,now))return false;}}else if(u.store_id!==r.job.c.pickupStore)return false;
    }
    return !constraints.some(x=>(x.asset_id===u.id||x.pole_id===(u.physical_pole_id??u.id))&&x.start<=r.job.c.period.endDate&&x.end>=start&&(!diagnostic||x.kind!=='TRANSFER_UNVERIFIED'));
   }).map(u=>u.id);
   return {key:r.key,start,end,candidates};
  });
  try{
   const capacities=new Map(units.map(u=>[u.id,u.quantity]));
   const matching=matchPeriods(demandsFor(false),capacities,fixed);
   if(!matching){
    const diagnosticFixed=fixed.map(p=>({...p,end:fixedClaims.find(c=>c.hold_id+'/'+c.requirement_key===p.key)?.end??p.end}));
    const diagnostic=matchPeriods(demandsFor(true),capacities,diagnosticFixed);
    return {result:diagnostic?'TRANSFER_PLAN_REQUIRED':'INSUFFICIENT',witness:[],replanned:[],linked};
   }
   const used=new Map<string,Set<number>>();for(const x of fixedClaims)if(x.pole_id){const k=(x.transfer_piece_id??x.pole_id)+'/'+x.day;const slots=used.get(k)??new Set();slots.add(x.pole_slot!);used.set(k,slots);}
   const witness:Witness[]=matching.map(p=>{
    const r=requirements.find(r=>r.key===p.key)!,u=units.find(u=>u.id===p.unit)!,slots:Record<string,number>={};
    if(u.family==='POLE')for(const day of normalizePeriod(r.job.c.period).dates){const k=u.id+'/'+day,occupied=used.get(k)??new Set();let slot=1;while(occupied.has(slot))slot++;if(slot>u.quantity)throw new HoldError('INDETERMINATE',503);occupied.add(slot);used.set(k,occupied);slots[day]=slot;}
    const movement=transfers.find(p=>u.family==='POLE'?p.id===u.transfer_piece_id:p.asset_id===u.id&&destinationFeasible(p,r.job.c,now));
    return {transferPiece:movement?.id??null,holdId:r.job.id,key:r.memberKey,asset:u.family==='POLE'?null:u.id,pole:u.family==='POLE'?(u.physical_pole_id??u.id):null,slots};
   });
   // 95% public / staff INVENTORY_BUFFER_OVERRIDE (release-code-closure): unlike wear/provisional's
   // simple quantity pools, physical inventory is matched per discrete unit — the public ceiling is
   // therefore an aggregate check on the RESULTING claim set (fixed + freshly matched), never a
   // restriction on which units may be matched (Owner decision: no reserved unit identity, no
   // buffer_reserved flag). For every (variant,day) touched by a PUBLIC claim, existing fixed public
   // claims for that variant/day plus the newly written public claims must never exceed
   // floor(trueUnitCount*0.95); a replanned other hold's own buffer_override status (not the
   // candidate's) governs whether its own claims count toward the public total.
   // Variant identity is a conservative compatibility partition: model/season/size promises
   // never borrow another variant's reserve. Overlapping acceptable variant sets may produce
   // a false negative, but cannot merge restricted supply or exceed any true unit hard ceiling.
   const publicUsage=new Map<string,{variantId:string;count:number}>();
   const bump=(variantId:string,day:string)=>{const key=variantId+'|'+day;const cur=publicUsage.get(key)??{variantId,count:0};cur.count++;publicUsage.set(key,cur);};
   // `fixedClaims` spans every currently-active claim on the relevant units, across whatever dates
   // those OTHER holds happen to occupy — including dates having nothing to do with this candidate
   // or any replanned job. Bounding to `relevantDays` (the union of every job's own period in THIS
   // planning pass) keeps the ceiling scoped to the (variant,day) pairs actually being decided here,
   // never an unrelated pre-existing booking on some other day incidentally tipping this one over.
   const relevantDays=new Set(jobs.flatMap(j=>normalizePeriod(j.c.period).dates));
   for(const x of fixedClaims){
    if(x.buffer_override||!relevantDays.has(x.day))continue;
    const unitId=x.asset_id??x.transfer_piece_id??x.pole_id,variantId=unitId?units.find(u=>u.id===unitId)?.variant_id:undefined;
    if(variantId)bump(variantId,x.day);
   }
   for(const p of matching){
    const r=requirements.find(r=>r.key===p.key)!,u=units.find(u=>u.id===p.unit)!;
    const jobOverride=r.job.id==='candidate'?bufferOverride:(live.find(h=>h.id===r.job.id)?.buffer_override??false);
    if(jobOverride)continue;
    for(const day of normalizePeriod(r.job.c.period).dates)bump(u.variant_id,day);
   }
   for(const {variantId,count} of publicUsage.values())if(count>Math.floor((operationalTotal.get(variantId)??0)*0.95))return {result:'INSUFFICIENT',witness:[],replanned:[],linked};
   return {result:'FEASIBLE',witness,replanned:mutable.map(h=>h.id),linked};
  }catch(e){if(e instanceof HoldError&&e.code==='INDETERMINATE')return {result:'INDETERMINATE',witness:[],replanned:[]};throw e;}
 }
export async function writeAllocationClaims(c:Conn,holdId:string,conditions:HoldConditions,witness:Witness[]){
  const rows=witness.flatMap(w=>normalizePeriod(conditions.period).dates.map(day=>({hold_id:holdId,requirement_key:w.key,asset_id:w.asset,pole_id:w.pole,pole_slot:w.slots[day]??null,transfer_piece_id:w.transferPiece,day})));
  await c.query(`INSERT INTO inventory_claims(hold_id,requirement_key,asset_id,pole_id,pole_slot,transfer_piece_id,day) SELECT hold_id,requirement_key,asset_id,pole_id,pole_slot,transfer_piece_id,day FROM jsonb_to_recordset($1::jsonb) AS x(hold_id uuid,requirement_key text,asset_id uuid,pole_id uuid,pole_slot integer,transfer_piece_id uuid,day date)`,[JSON.stringify(rows)]);
  await c.query('SELECT inventory_sync_pole_exemptions($1)',[holdId]);
 }

const PROVISIONAL_FAMILIES:readonly ProvisionalFamily[]=['SKI','SNOWBOARD','SKI_BOOT','SNOWBOARD_BOOT','POLE','WEAR_JACKET','WEAR_PANTS'];
type MixedResult={result:Feasibility;witness:Witness[];replanned:string[];provisional:ProvisionalRequirement[];wearExcludeKeys:ReadonlySet<string>};
const NONE:MixedResult['provisional']=[],NO_KEYS:ReadonlySet<string>=new Set();

/** Candidate-side only (never retroactively reallocates another hold's own physical claims to
 * provisional capacity): physical inventory is attempted first, in full, exactly as
 * `planAllocation` already does — a request that is fully satisfiable physically never touches
 * provisional capacity at all ("physical preferred"). Only when that full attempt is
 * `INSUFFICIENT` do the candidate's *eligible* requirements (ordinary tier, no modelPromise,
 * exactly one requested variant, a family the provisional pool actually covers — POLE and any
 * PREMIUM/modelPromise item are structurally never eligible) become candidates for the fallback.
 * Structural eligibility alone does not mean an item is *moved* to provisional: every eligible item
 * is first excluded (proving the remainder is physically feasible without it), then greedily
 * re-included one at a time — if the physical retry stays FEASIBLE with an item back in, it keeps
 * its real physical claim; only items that genuinely cannot be re-included stay routed to
 * provisional. This is what keeps "physical preferred" true even in a mixed request (e.g. a
 * SKI_SET member whose SKI has real stock but whose SKI_BOOT does not) instead of gratuitously
 * routing every eligible item to provisional the moment any one of them is short. This remains a
 * disclosed simplification, not a fully joint physical+provisional optimizer: the greedy
 * re-inclusion order can matter when several eligible items genuinely compete for the same scarce
 * unit (see RESULT.md) — but whenever provisional is not needed at all, the first full physical
 * attempt already succeeds, so the common case is unaffected. */
export async function planMixedAllocation(c:Conn,conditions:HoldConditions,now:Date,ignore:string|null=null,pin?:{requirementKey:string;assetId:string}|ReadonlyMap<string,string>,bufferOverride=false,maxRequirements=240):Promise<MixedResult>{
 const wear=await wearCapacityDetailed(c,conditions,now,ignore,undefined,bufferOverride);
 const primary=await planAllocation(c,conditions,now,ignore,pin,undefined,wear.feasible?undefined:false,bufferOverride,maxRequirements);
 // Only INSUFFICIENT is re-planned with provisional capacity. FEASIBLE needs none; INDETERMINATE (a planner limit) is reported as itself; a
 // TRANSFER_PLAN_REQUIRED answer is kept as it is (it drives the staff transfer list and a pinned reassignment, and routing it to provisional
 // would silently drop the asked-for asset and hide the transfer need — a disclosed limitation, not a shortage).
 if(primary.result!=='INSUFFICIENT')return {...primary,provisional:NONE,wearExcludeKeys:NO_KEYS};
 const undecided=(result:'INDETERMINATE'|'TRANSFER_PLAN_REQUIRED')=>({result,witness:[],replanned:[],provisional:NONE,wearExcludeKeys:NO_KEYS});
 // R67: a Premium model promise is eligible only through its explicit model binding
 // (promiseVariantId); its boots/poles use the common Regular fit pool. SKI_SET accessory poles keep
 // the V1.3 accessory behaviour and never take provisional pole capacity.
 const eligiblePhysical=conditions.members.flatMap(m=>m.items.filter(i=>!isWear(i.family)&&!isPole(i.family)&&(m.tier!=='PREMIUM'||!!i.modelPromise||isFitAccessory(i.family))&&PROVISIONAL_FAMILIES.includes(i.family as ProvisionalFamily)&&i.variantIds.length===1).map(i=>({memberKey:m.key+':'+i.family,age:m.age,family:i.family as ProvisionalFamily,variantId:i.variantIds[0]!,...(i.modelPromise?{promiseVariantId:i.modelPromise.variantId}:{})})));
 const eligibleWear=wear.infeasible.filter(w=>!conditions.members.some(m=>m.tier==='PREMIUM'&&m.items.some(i=>m.key+':'+i.family===w.key))).map(w=>({memberKey:w.key,age:w.age,family:w.family as ProvisionalFamily,variantId:w.variant}));
 const eligible=[...eligiblePhysical,...eligibleWear];
 if(!eligible.length)return {...primary,provisional:NONE,wearExcludeKeys:NO_KEYS};
 // Canonical booking size from the ledger variant itself, never the raw request string.
 const variantRows=(await c.query<{id:string;size:string}>('SELECT id,size FROM ledger_variants WHERE id=ANY($1::uuid[])',[eligible.map(e=>e.variantId)])).rows;
 const withSize=eligible.map(e=>({...e,bookingSize:variantRows.find(v=>v.id===e.variantId)?.size})).filter((e):e is typeof e&{bookingSize:string}=>!!e.bookingSize);
 if(withSize.length!==eligible.length)return {...primary,provisional:NONE,wearExcludeKeys:NO_KEYS}; // an eligible item whose variant can't be resolved is not silently dropped from the demand — no fallback, original result stands
 const requirement=(e:{memberKey:string;family:ProvisionalFamily;age:string}&{promiseVariantId?:string}):ProvisionalRequirement=>({key:e.memberKey,family:e.family,age:e.age as ProvisionalRequirement['age'],bookingSize:withSize.find(w=>w.memberKey===e.memberKey)!.bookingSize,...(typeof e.promiseVariantId==='string'?{promiseVariantId:e.promiseVariantId}:{})});
 const days=normalizePeriod(conditions.period).dates;
 const withUnits=new Set((await c.query<{variant_id:string}>('SELECT DISTINCT variant_id FROM ledger_assets WHERE variant_id=ANY($1::uuid[])',[[...new Set(eligiblePhysical.map(e=>e.variantId))]])).rows.map(r=>r.variant_id));
 // The proof of a shortage. Items whose variant has no physical unit at all, and wear the wear capacity cannot cover, can ONLY be served
 // from provisional capacity in every possible solution; if provisional capacity cannot cover even that forced demand, the request is short
 // whatever the physical choice or transfer plan. Without this proof a failed search is not a shortage.
 // Both proofs below rest on two exactness conditions; when either fails the planner may miss a solution, so no shortage is claimed:
 //  * no requirement that accepts several variants (in this request or in a re-planned guest hold) links a variant an eligible item could
 //    be re-included on: linked variants compete for the same units, so the per-variant greedy would no longer be the best physical choice;
 //  * for one family, age and booking size (one set of candidate buckets), the Premium models promised are bound to pairwise disjoint buckets:
 //    provisionalCapacity places bound items first and a model's bound buckets are a subset of all candidates, so the first-fit placement is
 //    exact; two different models competing for the same bound bucket are not.
 // `linked` comes from the planner's own requirement set; when no plan reported it, exactness is unknown and no shortage is claimed.
 const linkedFrom=(...plans:{linked?:string[]}[])=>plans.some(p=>p.linked)?new Set(plans.flatMap(p=>p.linked??[])):null;
 const promised=new Map<string,Set<string>>();
 for(const e of withSize)if('promiseVariantId' in e&&typeof e.promiseVariantId==='string'){const k=e.family+'/'+e.age+'/'+canonicalSize(e.family,e.bookingSize);promised.set(k,(promised.get(k)??new Set()).add(e.promiseVariantId));}
 const shared=[...promised.values()].filter(v=>v.size>1).flatMap(v=>[...v]);
 const sharedBindings=shared.length?(await c.query<{variant_id:string;bucket_id:string}>('SELECT variant_id,bucket_id FROM provisional_model_bindings WHERE variant_id=ANY($1::uuid[])',[shared])).rows:[];
 const promisesExact=[...promised.values()].every(v=>{const seen=new Set<string>();return sharedBindings.filter(b=>v.has(b.variant_id)).every(b=>!seen.has(b.bucket_id)&&!!seen.add(b.bucket_id));});
 const isExact=(linked:Set<string>|null)=>promisesExact&&!!linked&&!eligiblePhysical.some(e=>withUnits.has(e.variantId)&&linked.has(e.variantId));
 const forced=[...eligiblePhysical.filter(e=>!withUnits.has(e.variantId)),...eligibleWear].map(requirement);
 let forcedShort:boolean|null=null,exact=isExact(linkedFrom(primary));
 // The forced proof needs only the exact provisional placement; the greedy proof below needs both conditions.
 const provenShort=async()=>promisesExact&&(forcedShort??=!(await provisionalCapacity(c,forced,days,now,ignore,bufferOverride)).feasible);
 // A failure that is not proven short is INDETERMINATE (or the undecided answer itself), never INSUFFICIENT.
 const notProven=async(fallback:'INDETERMINATE'|'TRANSFER_PLAN_REQUIRED')=>await provenShort()?{...primary,provisional:NONE,wearExcludeKeys:NO_KEYS}:undecided(fallback);
 const excludeKeys=new Set(eligiblePhysical.map(e=>'candidate/'+e.memberKey));
 let retry=await planAllocation(c,conditions,now,ignore,pin,excludeKeys,true,bufferOverride,maxRequirements);
 // INSUFFICIENT here: even with every provisional-eligible item taken out, the remaining physical requirements are short — no provisional
 // routing can help, so the primary answer stands. An undecided retry is reported as itself (or as the proven shortage), never as FEASIBLE.
 if(retry.result==='INSUFFICIENT')return {...primary,provisional:NONE,wearExcludeKeys:NO_KEYS};
 exact=isExact(linkedFrom(primary,retry));
 if(retry.result!=='FEASIBLE')return notProven(retry.result);
 // Greedy re-inclusion: prefer physical for every eligible item the remaining physical stock can
 // actually still cover, one at a time, so "physical preferred" holds per item, not just overall.
 // Two exact shortcuts keep this loop bounded for large (up to 100-member) groups without changing its answer:
 //  * an item whose variant has no physical unit at all (the Production shape: provisional buckets only) can never be re-included;
 //  * all items of one variant in this one candidate are interchangeable (same period, store and constraints), and feasibility only
 //    shrinks as items are re-included, so once one item of a variant is proven short, every later item of that variant is short too.
 //    Not applied with a pin (a pinned requirement is not interchangeable).
 const failedVariants=new Set<string>(),undecidedKeys=new Set<string>();
 for(const e of eligiblePhysical){
  if(!withUnits.has(e.variantId)||(!pin&&failedVariants.has(e.variantId)))continue;
  const candidateExclude=new Set(excludeKeys);candidateExclude.delete('candidate/'+e.memberKey);
  const attempt=await planAllocation(c,conditions,now,ignore,pin,candidateExclude,true,bufferOverride,maxRequirements);
  // Only a proven shortage (INSUFFICIENT) is cached for the variant; an undecided attempt keeps the item provisional without vouching for the rest.
  if(attempt.result==='FEASIBLE'){excludeKeys.delete('candidate/'+e.memberKey);retry=attempt;}else if(attempt.result==='INSUFFICIENT')failedVariants.add(e.variantId);else undecidedKeys.add(e.memberKey);
 }
 const stillProvisionalPhysical=eligiblePhysical.filter(e=>excludeKeys.has('candidate/'+e.memberKey));
 const requirements:ProvisionalRequirement[]=[...stillProvisionalPhysical,...eligibleWear].map(requirement);
 const plan=await provisionalCapacity(c,requirements,days,now,ignore,bufferOverride);
 if(!plan.feasible){
  // Without a pin the greedy routing gives the proof: physical units belong to one variant, items of one variant are interchangeable and
  // feasibility only shrinks, so the decided attempts re-included the most items of every variant any solution could, and the provisional
  // demand left is the least any solution needs. An undecided attempt (INDETERMINATE / TRANSFER_PLAN_REQUIRED) is counted optimistically as
  // physical: if provisional capacity cannot cover the demand even without those items, the request is short whatever the transfer plan.
  // With a pin (items no longer interchangeable) only the forced lower bound may prove the shortage.
  if(promisesExact&&requirements.length===forced.length)forcedShort=true;
  else if(exact&&!pin){const least=requirements.filter(r=>!undecidedKeys.has(r.key));forcedShort=least.length===requirements.length||!(await provisionalCapacity(c,least,days,now,ignore,bufferOverride)).feasible;}
  return notProven('INDETERMINATE');
 }
 return {...retry,provisional:requirements,wearExcludeKeys:new Set(eligibleWear.map(e=>e.memberKey))};
}
