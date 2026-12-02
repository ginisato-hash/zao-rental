-- 0070: quantity protection for poles (Issue #47, TD #7332229813 / #7334436254).
-- A pole is a quantity pool with no loan row; its hand-over / return is recorded inside the preparation evidence (fit_evidence.poleHandover). The allocation roles must not read the preparation rows (body
-- measurements, staff ids), so the two facts the pool and the group cancellation need are exposed ONLY as aggregate-returning, owner-owned SECURITY DEFINER functions (default ACL: callable by every role, returning
-- counts and a boolean, never a row of evidence). No table, role, grant or constraint changes; nothing executor-owned is touched.
--  pole_pool_adjust(from,to,ignore): per day, +1 for every pole still OUT after its due time (until it is received) on the days after its hold's last occupied day, and -1 for every pole already RETURNED on the days
--    after its return day (an actual return restores the quantity for the rest of the contract). The hold id in `ignore` (a re-check of the same promise) is left out.
--  pole_group_out(group): true while any pole of any part of the group is still OUT (a group with a pole out cannot be cancelled away).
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
  SELECT d,1 AS x FROM ent CROSS JOIN LATERAL generate_series(greatest(ent.occupancy_end+1,p_from),p_to,interval '1 day') d
   WHERE ent.st='OUT' AND ent.due_at<=inventory_clock() AND (p_ignore IS NULL OR ent.hold_id<>p_ignore)
  UNION ALL
  SELECT d,-1 FROM ent CROSS JOIN LATERAL generate_series(greatest(ent.ret+1,ent.occupancy_start,p_from),least(ent.occupancy_end,p_to),interval '1 day') d
   WHERE ent.st='RETURNED' AND ent.state='ACTIVE' AND ent.ret IS NOT NULL AND (p_ignore IS NULL OR ent.hold_id<>p_ignore)
 ) s GROUP BY s.d
$$;
CREATE FUNCTION pole_group_out(p_group uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM group_part_preparations p JOIN group_order_parts g ON g.id=p.id
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p.fit_evidence->'poleHandover')='array' THEN p.fit_evidence->'poleHandover' ELSE '[]'::jsonb END) e
  WHERE g.group_id=p_group AND e->>'state'='OUT')
$$;
