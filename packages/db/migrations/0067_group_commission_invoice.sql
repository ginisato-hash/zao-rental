-- 0067 Group arranger commission (net billing) and Invoice notice (Issue #47, Owner requirement 2026-11-29, TD #7256373251 / #7256427617).
-- Forward-only and additive on top of 0066: 0001-0066 are unchanged.
--
-- OWNER-ONLY BY CONSTRUCTION: this file adds columns/constraints to tables the database owner already owns (group_quotes, group_notification_outbox constraint) and does
-- CREATE OR REPLACE of two owner-owned functions (group_payment_guard, group_event_outbox). It creates no table, no function and no role grant, touches NO executor-owned object,
-- so it applies to neondb_v65 (0001-0066) with the owner alone and leaves the privilege sets unchanged (new columns inherit the table-level ACL; replaced functions keep theirs).
--
-- G = confirmed_total_jpy (the customer-facing tax-inclusive total after every discount, unchanged). C = commission_jpy, N = G - C = what is invoiced and collected.
-- The snapshot is written once with the CONFIRMED quote (group_quotes is append-only), so an invoice is always produced from it and never recomputed.
ALTER TABLE group_quotes ADD COLUMN commission_jpy bigint NOT NULL DEFAULT 0;
ALTER TABLE group_quotes ADD COLUMN billing jsonb;
ALTER TABLE group_quotes ADD CONSTRAINT group_quotes_commission_bound CHECK(commission_jpy>=0 AND commission_jpy<=total_jpy);
-- A commission only exists together with its snapshot, and the snapshot (CONFIRMED rows only) must reconcile with the row: G, C and N = G - C.
ALTER TABLE group_quotes ADD CONSTRAINT group_quotes_billing_reconciles CHECK(
 (commission_jpy=0 OR billing IS NOT NULL)
 AND (billing IS NULL OR (kind='CONFIRMED' AND jsonb_typeof(billing)='object' AND billing->>'version'='GROUP_BILLING_V1'
  AND (billing->>'grossJpy')::bigint=total_jpy AND (billing->>'commissionJpy')::bigint=commission_jpy AND (billing->>'netJpy')::bigint=total_jpy-commission_jpy)));

-- On-site settlement is against N (what the arranger is invoiced), never against G: receipts cannot exceed N, and a correction is still a full reversal.
CREATE OR REPLACE FUNCTION group_payment_guard() RETURNS trigger LANGUAGE plpgsql AS $$DECLARE g group_orders;net bigint;r group_payments;due bigint;BEGIN
 IF TG_OP IN ('UPDATE','DELETE') OR NOT group_op_allowed() THEN RAISE EXCEPTION 'GROUP_APPEND_ONLY' USING ERRCODE='23514';END IF;
 SELECT * INTO g FROM group_orders WHERE id=NEW.group_id FOR UPDATE;
 IF g.status<>'CONFIRMED' THEN RAISE EXCEPTION 'GROUP_NOT_CONFIRMED_FOR_PAYMENT' USING ERRCODE='23514';END IF;
 IF NEW.recorded_by IS DISTINCT FROM current_setting('zao.actor',true) OR NOT group_staff_can(NEW.recorded_by,'GROUP_PAYMENT_RECORD',ARRAY[g.pickup_store,g.return_store]) THEN RAISE EXCEPTION 'GROUP_NOT_AUTHORIZED' USING ERRCODE='42501';END IF;
 SELECT coalesce(sum(CASE kind WHEN 'RECEIPT' THEN amount_jpy ELSE -amount_jpy END),0) INTO net FROM group_payments WHERE group_id=NEW.group_id;
 due:=g.confirmed_total_jpy-coalesce((SELECT commission_jpy FROM group_quotes WHERE id=g.confirmed_quote_id),0);
 IF NEW.kind='RECEIPT' AND net+NEW.amount_jpy>due THEN RAISE EXCEPTION 'GROUP_OVERPAYMENT' USING ERRCODE='23514';END IF;
 IF NEW.kind='REVERSAL' THEN
  SELECT * INTO r FROM group_payments WHERE id=NEW.reverses_id;
  IF NOT FOUND OR r.kind<>'RECEIPT' OR r.group_id<>NEW.group_id OR r.amount_jpy<>NEW.amount_jpy THEN RAISE EXCEPTION 'GROUP_REVERSAL_INVALID' USING ERRCODE='23514';END IF;
 END IF;
 RETURN NEW;
END$$;

-- The Invoice notice: a sixth notice type. It goes to the BILLING recipient only (resolved by the worker from the confirmed snapshot) and is its own lane:
-- a newer customer notice supersedes it (a cancelled group must not receive an invoice), but it never supersedes a customer notice, and a resend (payload.resend) is a new notice
-- with its own dedupe key that supersedes only older invoice notices.
ALTER TABLE group_notification_outbox DROP CONSTRAINT group_notification_outbox_event_type_check;
ALTER TABLE group_notification_outbox ADD CONSTRAINT group_notification_outbox_event_type_check CHECK(event_type IN ('GROUP_REVIEW_HELD','GROUP_CONFIRMED','GROUP_CHANGES_REQUESTED','GROUP_RELEASED','GROUP_CANCELLED','GROUP_INVOICE_ISSUED'));
CREATE OR REPLACE FUNCTION group_event_outbox() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$DECLARE g group_orders;BEGIN
 IF NEW.event_type NOT IN ('GROUP_REVIEW_HELD','GROUP_CONFIRMED','GROUP_CHANGES_REQUESTED','GROUP_RELEASED','GROUP_CANCELLED','GROUP_INVOICE_ISSUED') THEN RETURN NULL;END IF;
 SELECT * INTO g FROM group_orders WHERE id=NEW.group_id;
 IF NEW.event_type='GROUP_INVOICE_ISSUED' THEN
  UPDATE group_notification_outbox SET status='SUPPRESSED' WHERE group_id=NEW.group_id AND event_type='GROUP_INVOICE_ISSUED' AND status IN ('PENDING','RETRYABLE_FAILURE') AND event_id<NEW.id;
 ELSE
  -- A newer state makes every not-yet-delivered older notice stale: it is suppressed, never delivered late (no "currently held" after a release).
  UPDATE group_notification_outbox SET status='SUPPRESSED' WHERE group_id=NEW.group_id AND status IN ('PENDING','RETRYABLE_FAILURE') AND event_id<NEW.id;
 END IF;
 INSERT INTO group_notification_outbox(group_id,event_id,event_type,dedupe_key,locale,template_version,admin_message,next_attempt_at)
 VALUES(NEW.group_id,NEW.id,NEW.event_type,NEW.group_id||':'||NEW.event_type||':'||NEW.revision||coalesce(':'||(NEW.payload->>'resend'),''),g.locale,'GROUP_NOTIFICATION_V1',NEW.payload->>'message',clock_timestamp())
 ON CONFLICT(dedupe_key) DO NOTHING;
 RETURN NULL;
END$$;
