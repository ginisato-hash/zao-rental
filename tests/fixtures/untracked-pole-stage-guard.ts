import type {Pool} from 'pg';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const mig=(file:string)=>readFileSync(resolve(process.cwd(),'packages/db/migrations',file),'utf8');
const between=(text:string,from:string,to:string)=>{const a=text.indexOf(from),b=text.indexOf(to,a);if(a<0||b<0)throw new Error('GUARD_SOURCE_NOT_FOUND');return text.slice(a,b+to.length);};
const OLD="SELECT count(*) FROM rental_loan_items WHERE booking_id=b.id AND state='OUT')=(SELECT count(*) FROM jsonb_array_elements(b.conditions->'members') m CROSS JOIN LATERAL jsonb_array_elements(m->'items') i WHERE i->>'family' NOT IN ('WEAR_JACKET','WEAR_PANTS'))";
const NEW="SELECT count(*) FROM rental_loan_items WHERE booking_id=b.id AND state='OUT' AND family<>'POLE')=(SELECT count(*) FROM jsonb_array_elements(b.conditions->'members') m CROSS JOIN LATERAL jsonb_array_elements(m->'items') i WHERE i->>'family' NOT IN ('WEAR_JACKET','WEAR_PANTS','POLE'))";
/** TEST FIXTURE ONLY (privileged simulation, like the 0065 forward simulation): poles are a quantity pool (no claim, no loan). The local custody role's ordinary-booking stage guard (rental_stage_guard, executor-owned, so 0069's owner path cannot replace it)
 * still demands one loan per item; this makes the local DB's guard skip POLE exactly as group_custody_stage_ok does. Production's ordinary checkout runs through the operations role, which this guard never constrains. */
export const UNTRACKED_POLE_STAGE_GUARD_SQL=(()=>{const body=between(mig('0065_group_custody_link.sql'),'CREATE OR REPLACE FUNCTION rental_stage_guard','END$$;');if(!body.includes(OLD))throw new Error('GUARD_PATTERN_NOT_FOUND');return body.replace(OLD,NEW);})();
export async function applyUntrackedPoleStageGuard(pool:Pick<Pool,'query'>){await pool.query(UNTRACKED_POLE_STAGE_GUARD_SQL);}
