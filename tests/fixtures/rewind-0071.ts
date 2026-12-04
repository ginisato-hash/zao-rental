import type {Pool} from 'pg';
/** Idempotent. Emulates a database at 0070: drops the 0071 column (group_orders.accommodation_name) and removes the registry row. Test fixture only. */
export const REWIND_0071_SQL=`ALTER TABLE group_orders DROP COLUMN IF EXISTS accommodation_name;DELETE FROM foundation_migrations WHERE id='0071';`;
export async function rewind0071(pool:Pick<Pool,'query'>){await pool.query(REWIND_0071_SQL);}
