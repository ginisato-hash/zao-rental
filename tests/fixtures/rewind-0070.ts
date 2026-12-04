import type {Pool} from 'pg';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {REWIND_0071_SQL} from './rewind-0071';
const src=readFileSync(resolve(process.cwd(),'packages/db/migrations/0045_guest_cancellation.sql'),'utf8');
const a=src.indexOf('CREATE FUNCTION booking_cancellation_preview'),b=src.indexOf('END $$;',a)+'END $$;'.length;
/** The exact pre-0070 booking_cancellation_preview (0045), read from the migration so it cannot drift. */
const PRE_PREVIEW=src.slice(a,b).replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION');
/** Idempotent. Emulates a database at 0069 (0071 first, so the registry stays a prefix): drops the two 0070 functions and removes the registry row. Test fixture only. */
export const REWIND_0070_SQL=`${REWIND_0071_SQL}
${PRE_PREVIEW}
DROP FUNCTION IF EXISTS pole_booking_out(uuid);DROP FUNCTION IF EXISTS pole_pool_adjust(date,date,uuid);DROP FUNCTION IF EXISTS pole_group_out(uuid);DELETE FROM foundation_migrations WHERE id='0070';`;
export async function rewind0070(pool:Pick<Pool,'query'>){await pool.query(REWIND_0070_SQL);}
