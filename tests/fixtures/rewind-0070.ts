import type {Pool} from 'pg';
/** Idempotent. Emulates a database at 0069: drops the two 0070 functions and removes the registry row. Test fixture only. */
export const REWIND_0070_SQL=`DROP FUNCTION IF EXISTS pole_pool_adjust(date,date,uuid);DROP FUNCTION IF EXISTS pole_group_out(uuid);DELETE FROM foundation_migrations WHERE id='0070';`;
export async function rewind0070(pool:Pick<Pool,'query'>){await pool.query(REWIND_0070_SQL);}
