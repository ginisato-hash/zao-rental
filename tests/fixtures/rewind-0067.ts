import type {Pool} from 'pg';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {REWIND_0068_SQL} from './rewind-0068';
const mig=(file:string)=>readFileSync(resolve(process.cwd(),'packages/db/migrations',file),'utf8');
const between=(text:string,from:string,to:string)=>{const a=text.indexOf(from),b=text.indexOf(to,a);if(a<0||b<0)throw new Error('REWIND_SOURCE_NOT_FOUND '+from);return text.slice(a,b);};
const asReplace=(sql:string)=>sql.replace(/^CREATE FUNCTION/m,'CREATE OR REPLACE FUNCTION');
const core=mig('0064_group_order_core.sql');
/** The exact pre-0067 definitions that 0067 replaces, read from 0064 (so they cannot drift). */
const PRE_0067_DEFINITIONS=[
 asReplace(between(core,'CREATE FUNCTION group_payment_guard()','CREATE TRIGGER group_payment_guard')),
 asReplace(between(core,'CREATE FUNCTION group_event_outbox()','CREATE TRIGGER group_event_outbox')),
].join('\n');
/** Idempotent (a database that never had 0067 is left as it is). Emulates a database at 0066 (no arranger commission, no invoice notice): removes exactly what 0067 added (0068, which sits on top of it, is rewound first). Test fixture only: the invoice notices (a type the older constraint does not know) are removed first. */
export const REWIND_0067_SQL=`
${REWIND_0068_SQL}
${PRE_0067_DEFINITIONS}
ALTER TABLE group_notification_outbox DISABLE TRIGGER USER;
DELETE FROM group_notification_outbox WHERE event_type='GROUP_INVOICE_ISSUED';
ALTER TABLE group_notification_outbox ENABLE TRIGGER USER;
ALTER TABLE group_notification_outbox DROP CONSTRAINT IF EXISTS group_notification_outbox_event_type_check;
ALTER TABLE group_notification_outbox ADD CONSTRAINT group_notification_outbox_event_type_check CHECK(event_type IN ('GROUP_REVIEW_HELD','GROUP_CONFIRMED','GROUP_CHANGES_REQUESTED','GROUP_RELEASED','GROUP_CANCELLED'));
ALTER TABLE group_quotes DROP CONSTRAINT IF EXISTS group_quotes_billing_reconciles;
ALTER TABLE group_quotes DROP CONSTRAINT IF EXISTS group_quotes_commission_bound;
ALTER TABLE group_quotes DROP COLUMN IF EXISTS billing,DROP COLUMN IF EXISTS commission_jpy;
DELETE FROM foundation_migrations WHERE id='0067';`;
export async function rewind0067(pool:Pick<Pool,'query'>){await pool.query(REWIND_0067_SQL);}
