import type {Pool} from 'pg';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const mig=(file:string)=>readFileSync(resolve(process.cwd(),'packages/db/migrations',file),'utf8');
const between=(text:string,from:string,to:string)=>{const a=text.indexOf(from),b=text.indexOf(to,a);if(a<0||b<0)throw new Error('REWIND_SOURCE_NOT_FOUND '+from);return text.slice(a,b);};
const asReplace=(sql:string)=>sql.replace(/^CREATE FUNCTION/m,'CREATE OR REPLACE FUNCTION');
const link=mig('0065_group_custody_link.sql');
/** The exact pre-0066 definitions that 0066 replaces, read from the migrations that define them (so they cannot drift). */
const PRE_0066_DEFINITIONS=[
 asReplace(between(mig('0013_wear_quantity.sql'),'CREATE FUNCTION wear_pool_guard()','CREATE TRIGGER wear_pool_guard')),
 between(mig('0033_launch_operations.sql'),'CREATE OR REPLACE FUNCTION wear_claim_guard()','-- Record reasons on new pricing audit events'),
 between(mig('0058_provisional_catalog_bridge.sql'),'CREATE OR REPLACE FUNCTION provisional_receipt_claim_guard()','-- Existing runtime roles that already read provisional buckets'),
 between(link,'CREATE OR REPLACE FUNCTION group_order_guard()','CREATE OR REPLACE FUNCTION group_consistency()'),
 link.slice(link.indexOf('CREATE OR REPLACE FUNCTION group_consistency()')),
].join('\n');
/** Emulates a database at 0065 (group custody link applied, group WEAR custody NOT applied): removes exactly what 0066 added. Test fixture only. (0067 stays applied here, so the group service keeps working on such a database; a test that RE-APPLIES migrations must rewind 0067 first: rewind0067.) */
export const REWIND_0066_SQL=`
${PRE_0066_DEFINITIONS}
DROP TRIGGER IF EXISTS wear_group_loan_complete ON wear_loans;
DROP TRIGGER IF EXISTS wear_validate_group_loan ON wear_loans;
DROP FUNCTION IF EXISTS wear_group_loan_complete(),wear_validate_group_loan();
DROP INDEX IF EXISTS wear_group_requirement;
DROP INDEX IF EXISTS wear_loan_hold;
ALTER TABLE wear_loans DROP CONSTRAINT IF EXISTS wear_loan_subject;
ALTER TABLE wear_loans DROP COLUMN IF EXISTS hold_id,DROP COLUMN IF EXISTS group_part_id;
ALTER TABLE wear_loans ALTER COLUMN booking_id SET NOT NULL;
DELETE FROM foundation_migrations WHERE id='0066';`;
export async function rewind0066(pool:Pick<Pool,'query'>){await pool.query(REWIND_0066_SQL);}
