import type {PoolClient} from 'pg';
import {normalizePeriod,type HoldConditions} from '../../../contracts/src/hold';
import {groupCustodyLinkActive} from '../group/custody-link';
type Conn=Pick<PoolClient,'query'>;

/** Poles (ストック) are a property-wide QUANTITY POOL: no length stock, no individual, no barcode.
 * Total = max(total skis, total ski boots) + 30. A reservation uses one unit per person that has a pole for each occupied day; cancel/release/expiry frees it. */
export const POLE_POOL_MARGIN=30;
export async function poleTotal(c:Conn):Promise<number>{
 const r=(await c.query<{ski:number;boot:number}>(`SELECT
  ((SELECT count(*) FROM ledger_assets WHERE family='SKI' AND status='AVAILABLE')+coalesce((SELECT sum(provisional_capacity_effective_quantity(id)) FROM provisional_capacity_buckets WHERE active AND family='SKI'),0))::int AS ski,
  ((SELECT count(*) FROM ledger_assets WHERE family='SKI_BOOT' AND status='AVAILABLE')+coalesce((SELECT sum(provisional_capacity_effective_quantity(id)) FROM provisional_capacity_buckets WHERE active AND family='SKI_BOOT'),0))::int AS boot`)).rows[0]!;
 return Math.max(Number(r.ski),Number(r.boot))+POLE_POOL_MARGIN;
}
const poleCount=(c:Pick<HoldConditions,'members'>)=>c.members.reduce((n,m)=>n+m.items.filter(i=>i.family==='POLE').length,0);
/** Feasible when, on every day of the request, the poles already promised to other live holds plus this request's poles stay within the pool. `ignore` = this hold's own id (re-check). */
export async function poleCapacity(c:Conn,conditions:HoldConditions,now:Date,ignore:string|null):Promise<{feasible:boolean}>{
 const need=poleCount(conditions);if(!need)return {feasible:true};
 const days=normalizePeriod(conditions.period).dates;
 const total=await poleTotal(c);
 const rows=(await c.query<{day:string;poles:number}>(`SELECT d::date::text AS day,sum(p.poles)::int AS poles FROM (SELECT h.occupancy_start,h.occupancy_end,(SELECT count(*) FROM jsonb_array_elements(h.conditions->'members') m CROSS JOIN LATERAL jsonb_array_elements(m->'items') i WHERE i->>'family'='POLE')::int AS poles FROM inventory_holds h WHERE h.state='ACTIVE' AND ($1::uuid IS NULL OR h.id<>$1) AND (h.expires_at>$2 OR h.payment_state IN ('PENDING','UNKNOWN','SUCCESS') OR h.allocation_stage<>'PROVISIONAL') AND h.occupancy_end>=$3::date AND h.occupancy_start<=$4::date) p CROSS JOIN LATERAL generate_series(greatest(p.occupancy_start,$3::date),least(p.occupancy_end,$4::date),interval '1 day') d WHERE p.poles>0 GROUP BY d`,[ignore,now,days[0],days[days.length-1]])).rows;
 const used=new Map(rows.map(r=>[r.day,Number(r.poles)]));
 // Actual hand-over facts (migration 0070): a pole still OUT after its due time keeps one unit occupied on the later days until it is received; a pole already RETURNED frees its unit for the rest of the contract.
 if((await groupCustodyLinkActive(c))&&(await c.query<{ok:boolean}>("SELECT to_regprocedure('pole_pool_adjust(date,date,uuid)') IS NOT NULL AS ok")).rows[0]!.ok){
  const adj=(await c.query<{day:string;delta:number}>('SELECT day::text AS day,delta FROM pole_pool_adjust($1::date,$2::date,$3::uuid)',[days[0],days[days.length-1],ignore])).rows;
  for(const r of adj)used.set(r.day,(used.get(r.day)??0)+Number(r.delta));
 }
 return {feasible:days.every(day=>(used.get(day)??0)+need<=total)};
}
