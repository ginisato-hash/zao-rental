-- 0069: a group part may be lent when its only unlent items are untracked poles (Issue #47, Owner/TD policy B: poles are not inventory-managed).
--
-- 0065's group_custody_stage_ok moved PREPARATION_FIXED -> RENTAL_FIXED only when the number of OUT loans equalled the number of ALL non-wear items of the hold. A pole that is not
-- inventory-managed has no claim and can never be lent, so a part holding one (a SKI_SET accessory pole with no pole catalog, or a kid's explicit pole under policy B) could be prepared
-- but never lent. This replaces ONLY that owner-owned function body: an item is excluded from the count when it is a POLE and either names no variant (virtual / v1.3 accessory)
-- or carries an active pole exemption witness for exactly that requirement; loans of such an excluded pole (should one ever exist) are not counted either, so they can never stand in for an unlent tracked item. Every other condition is byte-identical to 0065; ordinary bookings (rental_stage_guard branch for bookings)
-- are untouched. No table, role, trigger or ACL change (CREATE OR REPLACE keeps owner and privileges).
CREATE OR REPLACE FUNCTION group_custody_stage_ok(o inventory_holds,n inventory_holds) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE gp record;go record;
BEGIN
 SELECT * INTO gp FROM group_order_parts WHERE hold_id=o.id;IF NOT FOUND THEN RETURN false;END IF;
 SELECT * INTO go FROM group_orders WHERE id=gp.group_id;
 IF NOT gp.active OR go.status<>'CONFIRMED' OR go.confirmation_basis IS DISTINCT FROM 'GROUP_ADMIN_APPROVED' OR o.payment_state<>'NONE' OR o.state<>'ACTIVE' OR o.transfer_attention IS NOT NULL THEN RETURN false;END IF;
 IF o.allocation_stage='GROUP_RESERVED' AND n.allocation_stage='PREPARATION_FIXED' THEN RETURN EXISTS(SELECT 1 FROM group_part_preparations WHERE id=gp.id AND prepared_at IS NOT NULL);END IF;
 IF o.allocation_stage='PREPARATION_FIXED' AND n.allocation_stage='RENTAL_FIXED' THEN RETURN (SELECT count(*) FROM rental_loan_items l WHERE l.group_part_id=gp.id AND l.state='OUT' AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(o.conditions->'members') m2 CROSS JOIN LATERAL jsonb_array_elements(m2->'items') i2 WHERE i2->>'family'='POLE' AND l.requirement_key=(m2->>'key')||':POLE' AND (jsonb_array_length(coalesce(i2->'variantIds','[]'::jsonb))=0 OR EXISTS(SELECT 1 FROM inventory_pole_exemptions e2 WHERE e2.hold_id=o.id AND e2.requirement_key=l.requirement_key AND e2.active))))=(SELECT count(*) FROM jsonb_array_elements(o.conditions->'members') m CROSS JOIN LATERAL jsonb_array_elements(m->'items') i
   WHERE i->>'family' NOT IN ('WEAR_JACKET','WEAR_PANTS')
   AND NOT (i->>'family'='POLE' AND (jsonb_array_length(coalesce(i->'variantIds','[]'::jsonb))=0 OR EXISTS(SELECT 1 FROM inventory_pole_exemptions e WHERE e.hold_id=o.id AND e.requirement_key=(m->>'key')||':POLE' AND e.active))));END IF;
 RETURN false;
END$$;
