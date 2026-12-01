import type {Pool} from 'pg';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const mig=(file:string)=>readFileSync(resolve(process.cwd(),'packages/db/migrations',file),'utf8');
const between=(text:string,from:string,to:string)=>{const a=text.indexOf(from),b=text.indexOf(to,a);if(a<0||b<0)throw new Error('REWIND_SOURCE_NOT_FOUND '+from);return text.slice(a,b+to.length);};
/** The exact pre-0069 definition of group_custody_stage_ok() that 0069 replaces, read from 0065 (so it cannot drift). */
const PRE_0069_DEFINITION=between(mig('0065_group_custody_link.sql'),'CREATE FUNCTION group_custody_stage_ok','END$$;').replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION');
/** Idempotent. Emulates a database at 0068: restores the 0065 body of group_custody_stage_ok() and removes the registry row. Test fixture only. */
export const REWIND_0069_SQL=`
${PRE_0069_DEFINITION}
DELETE FROM foundation_migrations WHERE id='0069';`;
export async function rewind0069(pool:Pick<Pool,'query'>){await pool.query(REWIND_0069_SQL);}
