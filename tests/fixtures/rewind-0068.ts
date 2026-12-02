import type {Pool} from 'pg';
import {REWIND_0069_SQL} from './rewind-0069';
import {REWIND_0070_SQL} from './rewind-0070';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
const mig=(file:string)=>readFileSync(resolve(process.cwd(),'packages/db/migrations',file),'utf8');
const between=(text:string,from:string,to:string)=>{const a=text.indexOf(from),b=text.indexOf(to,a);if(a<0||b<0)throw new Error('REWIND_SOURCE_NOT_FOUND '+from);return text.slice(a,b+to.length);};
/** The exact pre-0068 definition of group_consistency() that 0068 replaces, read from 0066 (so it cannot drift). */
const PRE_0068_DEFINITION=between(mig('0066_group_wear_custody.sql'),'CREATE OR REPLACE FUNCTION group_consistency()','END$$;');
/** Idempotent (a database that never had 0068 is left as it is). Emulates a database at 0067: restores the 0066 body of group_consistency() and removes the registry row. Test fixture only. */
export const REWIND_0068_SQL=`
${REWIND_0070_SQL}
${REWIND_0069_SQL}
${PRE_0068_DEFINITION}
DELETE FROM foundation_migrations WHERE id='0068';`;
export async function rewind0068(pool:Pick<Pool,'query'>){await pool.query(REWIND_0068_SQL);}
