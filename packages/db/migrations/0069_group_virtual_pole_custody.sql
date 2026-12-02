-- 0069: poles are never inventory-managed (Issue #47, Owner spec TD #7301974292: stock has no count, no claim, no sales stop; the length is chosen in the store).
--
-- One CHECK is relaxed and two owner-owned function bodies are replaced (CREATE OR REPLACE keeps owner, ACL and settings; no role, trigger or ACL change):
-- 0) group_order_parts.claim_count may be 0: a part that holds only poles has no claim (0064 required claim_count>0).
-- 1) group_consistency(): an active group part is protected when it has a claim (inventory / wear / provisional) OR when it holds nothing but poles (every item of every member is a POLE: there is
--    nothing to claim). Everything else is byte-identical to 0068; released/cancelled parts still may not leave any claim.
-- 2) group_custody_stage_ok(): 0065 moved PREPARATION_FIXED -> RENTAL_FIXED only when the number of OUT loans equalled the number of ALL non-wear items. Poles are untracked (no claim, no loan), so every
--    POLE item is left out of that count, and so are loans of a POLE (a legacy tracked pole), so they can never stand in for an unlent ski/board/boot. Every other condition is byte-identical to 0065.
ALTER TABLE group_order_parts DROP CONSTRAINT group_order_parts_claim_count_check;
ALTER TABLE group_order_parts ADD CONSTRAINT group_order_parts_claim_count_check CHECK(claim_count>=0);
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
        OR ((SELECT count(*) FROM inventory_claims c WHERE c.hold_id=h.id AND c.active)+(SELECT count(*) FROM wear_claims wc WHERE wc.hold_id=h.id AND wc.active)+(SELECT count(*) FROM provisional_capacity_claims pc WHERE pc.hold_id=h.id AND pc.state='ACTIVE')=0 AND NOT (NOT EXISTS(SELECT 1 FROM jsonb_array_elements(h.conditions->'members') pm CROSS JOIN LATERAL jsonb_array_elements(pm->'items') pi WHERE pi->>'family'<>'POLE')) AND NOT (g.status='CONFIRMED' AND (EXISTS(SELECT 1 FROM rental_loan_items l WHERE l.group_part_id=p.id) OR EXISTS(SELECT 1 FROM wear_loans wl WHERE wl.group_part_id=p.id)))));
  IF bad>0 OR (SELECT count(*) FROM group_order_parts WHERE group_id=g.id AND active)<>(SELECT count(*) FROM group_order_parts p JOIN inventory_holds h ON h.id=p.hold_id WHERE p.group_id=g.id AND p.active) THEN RAISE EXCEPTION 'GROUP_HOLD_NOT_PROTECTED' USING ERRCODE='23514';END IF;
 ELSIF g.status IN ('RELEASED','CANCELLED') THEN
  IF EXISTS(SELECT 1 FROM group_order_parts p JOIN inventory_holds h ON h.id=p.hold_id WHERE p.group_id=g.id AND p.active AND (h.state='ACTIVE' OR EXISTS(SELECT 1 FROM inventory_claims c WHERE c.hold_id=h.id AND c.active) OR EXISTS(SELECT 1 FROM wear_claims wc WHERE wc.hold_id=h.id AND wc.active) OR EXISTS(SELECT 1 FROM provisional_capacity_claims pc WHERE pc.hold_id=h.id AND pc.state='ACTIVE'))) THEN RAISE EXCEPTION 'GROUP_RELEASE_PARTIAL' USING ERRCODE='23514';END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM group_order_parts WHERE group_id=g.id AND active) THEN RAISE EXCEPTION 'GROUP_PARTS_UNEXPECTED' USING ERRCODE='23514';END IF;
 END IF;
 RETURN NULL;
END$$;

CREATE OR REPLACE FUNCTION group_custody_stage_ok(o inventory_holds,n inventory_holds) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE gp record;go record;
BEGIN
 SELECT * INTO gp FROM group_order_parts WHERE hold_id=o.id;IF NOT FOUND THEN RETURN false;END IF;
 SELECT * INTO go FROM group_orders WHERE id=gp.group_id;
 IF NOT gp.active OR go.status<>'CONFIRMED' OR go.confirmation_basis IS DISTINCT FROM 'GROUP_ADMIN_APPROVED' OR o.payment_state<>'NONE' OR o.state<>'ACTIVE' OR o.transfer_attention IS NOT NULL THEN RETURN false;END IF;
 IF o.allocation_stage='GROUP_RESERVED' AND n.allocation_stage='PREPARATION_FIXED' THEN RETURN EXISTS(SELECT 1 FROM group_part_preparations WHERE id=gp.id AND prepared_at IS NOT NULL);END IF;
 IF o.allocation_stage='PREPARATION_FIXED' AND n.allocation_stage='RENTAL_FIXED' THEN RETURN (SELECT count(*) FROM rental_loan_items l WHERE l.group_part_id=gp.id AND l.state='OUT' AND l.family<>'POLE')=(SELECT count(*) FROM jsonb_array_elements(o.conditions->'members') m CROSS JOIN LATERAL jsonb_array_elements(m->'items') i
   WHERE i->>'family' NOT IN ('WEAR_JACKET','WEAR_PANTS','POLE'));END IF;
 RETURN false;
END$$;
-- 3) inventory_sync_pole_exemptions(): 0058 body, except that the absence witness of a SKI_SET pole is ALWAYS written (a pole is a quantity pool: it is never claimed, whatever pole stock or catalogue exists) and a pole
--    without a length variant is never refused (POLE_CATALOG_SELECTION_REQUIRED removed: the length is chosen in the store). Owner-owned; CREATE OR REPLACE keeps owner and ACL.
CREATE OR REPLACE FUNCTION inventory_sync_pole_exemptions(p_hold uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE h inventory_holds; m jsonb; i jsonb; variants uuid[]; k text;
BEGIN
 PERFORM pg_advisory_xact_lock(71820600);
 SELECT * INTO STRICT h FROM inventory_holds WHERE id=p_hold FOR UPDATE;
 UPDATE inventory_pole_exemptions SET active=false WHERE hold_id=p_hold AND active;
 IF h.state<>'ACTIVE' THEN RETURN;END IF;
 FOR m IN SELECT value FROM jsonb_array_elements(h.conditions->'members') WHERE value->>'product'='SKI_SET' LOOP
  FOR i IN SELECT value FROM jsonb_array_elements(m->'items') WHERE value->>'family'='POLE' LOOP
   SELECT coalesce(array_agg(value::uuid),'{}'::uuid[]) INTO variants FROM jsonb_array_elements_text(i->'variantIds');
   k:=(m->>'key')||':POLE';
   -- Poles are a quantity pool and never a unit claim: the absence witness is written for every SKI_SET pole, whatever pole stock or catalogue exists.
   INSERT INTO inventory_pole_exemptions(hold_id,requirement_key,day,store_id,variant_ids)
   SELECT h.id,k,d::date,h.pickup_store,variants FROM generate_series(h.occupancy_start,h.occupancy_end,interval '1 day') d
   WHERE NOT EXISTS(SELECT 1 FROM inventory_claims c WHERE c.hold_id=h.id AND c.requirement_key=k AND c.day=d::date AND c.active);
  END LOOP;
 END LOOP;
END $$;
