import type {Pool} from 'pg';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const mig=(file:string)=>readFileSync(resolve(process.cwd(),'packages/db/migrations',file),'utf8');
const between=(text:string,from:string,to:string)=>{const a=text.indexOf(from),b=text.indexOf(to,a);if(a<0||b<0)throw new Error('REWIND_SOURCE_NOT_FOUND '+from);return text.slice(a,b+to.length);};
/** The exact pre-0069 definition of group_custody_stage_ok() that 0069 replaces, read from 0065 (so it cannot drift). */
const PRE_0069_DEFINITION=between(mig('0065_group_custody_link.sql'),'CREATE FUNCTION group_custody_stage_ok','END$$;').replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION');
const PRE_0069_POLE_SYNC=between(mig('0058_provisional_catalog_bridge.sql'),'CREATE OR REPLACE FUNCTION inventory_sync_pole_exemptions','END $$;');
const PRE_0069_CONSISTENCY=between(mig('0068_group_provisional_protection.sql'),'CREATE OR REPLACE FUNCTION group_consistency()','END$$;');
/** Idempotent. Emulates a database at 0068: restores the 0065 body of group_custody_stage_ok() and the 0068 body of group_consistency() and removes the registry row. Test fixture only. */
export const REWIND_0069_SQL=`
ALTER TABLE group_order_parts DROP CONSTRAINT IF EXISTS group_order_parts_claim_count_check;
ALTER TABLE group_order_parts ADD CONSTRAINT group_order_parts_claim_count_check CHECK(claim_count>0) NOT VALID;
${PRE_0069_DEFINITION}
${PRE_0069_CONSISTENCY}
${PRE_0069_POLE_SYNC}
DELETE FROM foundation_migrations WHERE id='0069';`;
export async function rewind0069(pool:Pick<Pool,'query'>){await pool.query(REWIND_0069_SQL);}
