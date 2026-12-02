-- 0070: quantity protection for poles (Issue #47, TD #7332229813 / #7334436254).
-- A pole is a quantity pool with no loan row; its hand-over / return is recorded inside the preparation evidence (fit_evidence.poleHandover). The allocation roles must not read the preparation rows (body
-- measurements, staff ids), so the two facts the pool and the group cancellation need are exposed ONLY as aggregate-returning, owner-owned SECURITY DEFINER functions (default ACL: callable by every role, returning
-- counts and a boolean, never a row of evidence). No table, role, grant or constraint changes; nothing executor-owned is touched.
--  pole_pool_adjust(from,to,ignore): per day, +1 for every pole still OUT after its due time (until it is received) on the days after its hold's last occupied day, and -1 for every pole already RETURNED on the days
--    after its return day (an actual return restores the quantity for the rest of the contract). The hold id in `ignore` (a re-check of the same promise) is left out.
--  pole_booking_out(booking) / pole_group_out(group): true while a pole of the booking / of any part of the group is still OUT (such a booking or group cannot be cancelled away; booking_cancellation_preview, owner-owned (0045), is replaced to ask).
CREATE FUNCTION pole_pool_adjust(p_from date,p_to date,p_ignore uuid) RETURNS TABLE(day date,delta integer) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 WITH ent AS (
  SELECT h.id AS hold_id,h.state,h.occupancy_start,h.occupancy_end,h.due_at,e->>'state' AS st,((e->>'returnedAt')::timestamptz AT TIME ZONE 'Asia/Tokyo')::date AS ret
   FROM rental_preparations p JOIN rental_bookings b ON b.id=p.id JOIN inventory_holds h ON h.id=b.hold_id
   CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.fit_evidence->'poleHandover')='array' THEN p.fit_evidence->'poleHandover' ELSE '[]'::jsonb END) e
  UNION ALL
  SELECT h.id,h.state,h.occupancy_start,h.occupancy_end,h.due_at,e->>'state',((e->>'returnedAt')::timestamptz AT TIME ZONE 'Asia/Tokyo')::date
   FROM group_part_preparations p JOIN group_order_parts g ON g.id=p.id JOIN inventory_holds h ON h.id=g.hold_id
   CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.fit_evidence->'poleHandover')='array' THEN p.fit_evidence->'poleHandover' ELSE '[]'::jsonb END) e
 )
 SELECT s.d::date,sum(s.x)::integer FROM (
  SELECT d,1 AS x FROM ent CROSS JOIN LATERAL generate_series(greatest(ent.occupancy_end+1,p_from),least(p_to,p_from+400),interval '1 day') d
   WHERE ent.st='OUT' AND ent.due_at<=inventory_clock() AND (p_ignore IS NULL OR ent.hold_id<>p_ignore)
  UNION ALL
  SELECT d,-1 FROM ent CROSS JOIN LATERAL generate_series(greatest(ent.ret+1,ent.occupancy_start,p_from),least(ent.occupancy_end,p_to,p_from+400),interval '1 day') d
   WHERE ent.st='RETURNED' AND ent.state='ACTIVE' AND ent.ret IS NOT NULL AND (p_ignore IS NULL OR ent.hold_id<>p_ignore)
 ) s GROUP BY s.d
$$;
CREATE FUNCTION pole_group_out(p_group uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM group_part_preparations p JOIN group_order_parts g ON g.id=p.id
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.fit_evidence->'poleHandover')='array' THEN p.fit_evidence->'poleHandover' ELSE '[]'::jsonb END) e
  WHERE g.group_id=p_group AND e->>'state'='OUT')
$$;
CREATE FUNCTION pole_booking_out(p_booking uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM rental_preparations p
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.fit_evidence->'poleHandover')='array' THEN p.fit_evidence->'poleHandover' ELSE '[]'::jsonb END) e
  WHERE p.id=p_booking AND e->>'state'='OUT')
$$;
CREATE OR REPLACE FUNCTION booking_cancellation_preview(p_booking uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE b rental_bookings;p booking_cancellation_policies;amount bigint;uncertain boolean;
BEGIN
 SELECT * INTO STRICT b FROM rental_bookings WHERE id=p_booking;
 IF b.owner_id IS DISTINCT FROM current_setting('zao.actor',true) THEN RAISE EXCEPTION 'CANCELLATION_OWNER_REQUIRED' USING ERRCODE='42501';END IF;
 SELECT * INTO STRICT p FROM booking_cancellation_policies WHERE booking_id=b.id;
 IF NOT booking_state_valid(b.mode,b.state) OR booking_is_completed(b.mode,b.state) OR EXISTS(SELECT 1 FROM rental_loan_items WHERE booking_id=b.id AND state='OUT') OR EXISTS(SELECT 1 FROM wear_loans WHERE booking_id=b.id AND returned<quantity) OR pole_booking_out(b.id) THEN RAISE EXCEPTION 'CANCELLATION_REQUIRES_STAFF' USING ERRCODE='23514';END IF;
 SELECT coalesce(sum(greatest(0,a.amount_jpy-coalesce((SELECT sum(r.amount_jpy) FROM ops_refund_requests r WHERE r.payment_id=a.id AND r.payment_kind=a.kind AND r.state<>'FAILED'),0))),0),coalesce(bool_or(a.state<>'COMPLETED'),false) INTO amount,uncertain FROM (
  SELECT id,amount_jpy,state,'ORIGINAL' AS kind FROM rental_payment_attempts WHERE booking_id=b.id AND state<>'FAILED'
  UNION ALL SELECT id,amount_jpy,state,'ADDITIONAL' FROM ops_charge_requests WHERE booking_id=b.id AND state<>'FAILED' AND dispatched_at IS NOT NULL
 ) a;
 RETURN jsonb_build_object('bookingId',b.id,'version',b.version,'policyVersion',p.policy_version,'freeCancellationUntil',p.free_cancellation_until,'refundAmountJpy',CASE WHEN inventory_clock()<=p.free_cancellation_until THEN amount ELSE 0 END,'paymentUncertain',uncertain);
END $$;
