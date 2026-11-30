-- 0068: a group hold that is protected ONLY by provisional (bucketed) capacity is a valid protected promise (Issue #47, Owner/TD emergency fix #7279893258).
--
-- Production stock is registered as provisional capacity buckets (migration 0041, families SKI/SNOWBOARD/SKI_BOOT/SNOWBOARD_BOOT/POLE/WEAR_*), not as individual assets, so the joint plan of a
-- group reserves it with `provisional_capacity_claims` rows (state ACTIVE) and writes NO inventory_claims row at all. 0066's group_consistency() counted only inventory_claims and wear_claims
-- as protection, so every such group was refused at commit with GROUP_HOLD_NOT_PROTECTED (and a released/cancelled group could have left an active provisional claim unnoticed).
-- This replaces ONLY the owner-owned function body: an active provisional claim now counts as protection exactly like an inventory/wear claim, and a released or cancelled part may leave
-- none. No table, trigger, role or ACL changes (CREATE OR REPLACE keeps the owner and the privileges), so the ACL lines of the target do not move.
CREATE OR REPLACE FUNCTION group_consistency() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE g group_orders;n integer;m integer;bad integer;
BEGIN
 SELECT * INTO g FROM group_orders WHERE id=NEW.id;
 IF g.status IN ('REVIEW_HELD','CHANGES_REQUESTED','CONFIRMED') THEN
  SELECT coalesce(sum(member_count),0) INTO n FROM group_order_parts WHERE group_id=g.id AND active;
  SELECT count(*) INTO m FROM group_members WHERE group_id=g.id;
  IF g.member_count<1 OR n<>g.member_count OR m<>g.member_count THEN RAISE EXCEPTION 'GROUP_PARTS_INCOMPLETE' USING ERRCODE='23514';END IF;
  SELECT count(*) INTO bad FROM group_order_parts p JOIN inventory_holds h ON h.id=p.hold_id WHERE p.group_id=g.id AND p.active
   AND (h.state<>'ACTIVE' OR h.allocation_stage<>ALL(CASE WHEN g.status='CONFIRMED' THEN ARRAY['GROUP_RESERVED','PREPARATION_FIXED','RENTAL_FIXED'] ELSE ARRAY['GROUP_RESERVED'] END) OR h.expires_at IS NOT NULL OR h.payment_state<>'NONE' OR h.confirmed_at IS NOT NULL
        OR ((SELECT count(*) FROM inventory_claims c WHERE c.hold_id=h.id AND c.active)+(SELECT count(*) FROM wear_claims wc WHERE wc.hold_id=h.id AND wc.active)+(SELECT count(*) FROM provisional_capacity_claims pc WHERE pc.hold_id=h.id AND pc.state='ACTIVE')=0 AND NOT (g.status='CONFIRMED' AND (EXISTS(SELECT 1 FROM rental_loan_items l WHERE l.group_part_id=p.id) OR EXISTS(SELECT 1 FROM wear_loans wl WHERE wl.group_part_id=p.id)))));
  IF bad>0 OR (SELECT count(*) FROM group_order_parts WHERE group_id=g.id AND active)<>(SELECT count(*) FROM group_order_parts p JOIN inventory_holds h ON h.id=p.hold_id WHERE p.group_id=g.id AND p.active) THEN RAISE EXCEPTION 'GROUP_HOLD_NOT_PROTECTED' USING ERRCODE='23514';END IF;
 ELSIF g.status IN ('RELEASED','CANCELLED') THEN
  IF EXISTS(SELECT 1 FROM group_order_parts p JOIN inventory_holds h ON h.id=p.hold_id WHERE p.group_id=g.id AND p.active AND (h.state='ACTIVE' OR EXISTS(SELECT 1 FROM inventory_claims c WHERE c.hold_id=h.id AND c.active) OR EXISTS(SELECT 1 FROM wear_claims wc WHERE wc.hold_id=h.id AND wc.active) OR EXISTS(SELECT 1 FROM provisional_capacity_claims pc WHERE pc.hold_id=h.id AND pc.state='ACTIVE'))) THEN RAISE EXCEPTION 'GROUP_RELEASE_PARTIAL' USING ERRCODE='23514';END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM group_order_parts WHERE group_id=g.id AND active) THEN RAISE EXCEPTION 'GROUP_PARTS_UNEXPECTED' USING ERRCODE='23514';END IF;
 END IF;
 RETURN NULL;
END$$;
