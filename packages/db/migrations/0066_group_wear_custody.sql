-- 0066 Group wear custody (Issue #47 B4 follow-up: wear quantity loans / returns for a CONFIRMED group part).
-- Forward-only and additive on top of 0065: 0001-0065 are unchanged. Before this migration a group part's wear (WEAR_JACKET / WEAR_PANTS) could be
-- promised (wear_claims) but never lent or returned, because wear_loans.booking_id was NOT NULL.
--
-- OWNER-ONLY BY CONSTRUCTION: this file creates/changes only objects the database owner already owns (wear_loans, its indexes/constraints, new owner
-- functions/triggers, and CREATE OR REPLACE of owner-owned functions wear_pool_guard / wear_claim_guard / provisional_receipt_claim_guard /
-- group_order_guard). It touches NO executor-owned object (rental_validate_loan, rental_validate_group_loan, rental_apply_receipt,
-- rental_stage_guard, rental_complete_no_pickup, ops_* executor functions) and adds NO role grant (wear_loans keeps its table-level ACL; the
-- new columns inherit it). It therefore applies to neondb_v65 (0001-0065) with the owner alone.
--
-- Subject: a wear loan belongs to EXACTLY ONE of (an ordinary booking) or (a group part). A group loan carries the part's promise (hold_id), exactly like
-- rental_loan_items (0065). No booking, no payment_state=SUCCESS, no provider row is ever invented for it.
ALTER TABLE wear_loans ADD COLUMN group_part_id uuid REFERENCES group_order_parts(id);
ALTER TABLE wear_loans ADD COLUMN hold_id uuid REFERENCES inventory_holds(id);
ALTER TABLE wear_loans ALTER COLUMN booking_id DROP NOT NULL;
ALTER TABLE wear_loans ADD CONSTRAINT wear_loan_subject CHECK((booking_id IS NULL)<>(group_part_id IS NULL) AND (group_part_id IS NULL)=(hold_id IS NULL) AND (group_part_id IS NULL OR amendment_id IS NULL));
-- One loan per (group part, requirement): the same uniqueness 0033 gives bookings (wear_initial_requirement).
CREATE UNIQUE INDEX wear_group_requirement ON wear_loans(group_part_id,requirement_key) WHERE group_part_id IS NOT NULL;
CREATE INDEX wear_loan_hold ON wear_loans(hold_id) WHERE hold_id IS NOT NULL;

-- ------------------------------------------------------------------ the group wear loan gate (database-side, independent of the service)
-- Same gate idea as rental_validate_group_loan (0065) for the physical rules, plus the wear rules of an ordinary wear checkout:
-- confirmed by the administrator (GROUP_ADMIN_APPROVED), part active, hold ACTIVE / payment_state NONE (never SUCCESS) / no transfer_attention,
-- the part prepared (group_part_preparations) at the pickup store, promise + exact full-period claim match, pickup store and time window.
CREATE FUNCTION wear_validate_group_loan() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE gp group_order_parts;go group_orders;h inventory_holds;now_at timestamptz;m jsonb;it jsonb;p wear_pools;
BEGIN
 PERFORM pg_advisory_xact_lock(71820600);
 PERFORM ops_assert_actor('RENTAL_CHECKOUT',ARRAY[NEW.actual_pickup_store],NEW.actor);
 SELECT * INTO STRICT gp FROM group_order_parts WHERE id=NEW.group_part_id;
 SELECT * INTO STRICT go FROM group_orders WHERE id=gp.group_id;
 SELECT * INTO STRICT h FROM inventory_holds WHERE id=gp.hold_id;
 now_at:=inventory_clock();
 IF NOT gp.active OR go.status<>'CONFIRMED' OR go.confirmation_basis IS DISTINCT FROM 'GROUP_ADMIN_APPROVED' OR go.confirmed_at IS NULL OR NEW.booking_id IS NOT NULL OR NEW.amendment_id IS NOT NULL
  OR h.payment_state<>'NONE' OR h.confirmed_at IS NOT NULL OR h.state<>'ACTIVE' OR h.allocation_stage NOT IN ('PREPARATION_FIXED','RENTAL_FIXED') OR h.transfer_attention IS NOT NULL
  OR NEW.hold_id IS DISTINCT FROM gp.hold_id OR NEW.cycle_id<>gp.id OR NEW.quantity<>1 OR NEW.returned<>0 OR NEW.checked_out_at>now_at
  OR NEW.planned_pickup_store<>h.pickup_store OR NEW.actual_pickup_store<>h.pickup_store OR NEW.planned_return_store<>h.return_store
  OR ((now_at AT TIME ZONE 'Asia/Tokyo')::date<>h.occupancy_start AND (h.conditions->'period'->>'slot'<>'MULTIDAY' OR (now_at AT TIME ZONE 'Asia/Tokyo')::date<h.occupancy_start OR (now_at AT TIME ZONE 'Asia/Tokyo')::date>h.occupancy_end))
  OR (now_at AT TIME ZONE 'Asia/Tokyo')::time<time '08:30' OR now_at<h.starts_at OR now_at>=h.due_at OR (now_at AT TIME ZONE 'Asia/Tokyo')::time>=time '17:00' THEN RAISE EXCEPTION 'WEAR_GROUP_CHECKOUT_INVALID' USING ERRCODE='23514';END IF;
 IF NOT EXISTS(SELECT 1 FROM group_part_preparations x WHERE x.id=gp.id AND x.store_id=h.pickup_store AND x.prepared_at IS NOT NULL) THEN RAISE EXCEPTION 'WEAR_GROUP_PREPARATION_REQUIRED' USING ERRCODE='23514';END IF;
 SELECT member,item INTO m,it FROM jsonb_array_elements(h.conditions->'members') member CROSS JOIN LATERAL jsonb_array_elements(member->'items') item WHERE (member->>'key')||':'||(item->>'family')=NEW.requirement_key;
 IF m IS NULL OR it IS NULL OR it->>'family' NOT IN ('WEAR_JACKET','WEAR_PANTS') OR (m->>'key')<>NEW.member_key OR (it->'variantIds'->>0) IS DISTINCT FROM NEW.variant_id::text THEN RAISE EXCEPTION 'WEAR_GROUP_PROMISE_MISMATCH' USING ERRCODE='23514';END IF;
 SELECT * INTO p FROM wear_pools WHERE id=NEW.pool_id;
 IF NOT FOUND OR p.store_id<>h.pickup_store OR p.variant_id<>NEW.variant_id OR p.ready<1 THEN RAISE EXCEPTION 'WEAR_GROUP_POOL_NOT_READY' USING ERRCODE='23514';END IF;
 IF (SELECT count(*) FROM wear_claims WHERE hold_id=h.id AND requirement_key=NEW.requirement_key AND pool_id=NEW.pool_id AND active AND quantity=1 AND day>=h.occupancy_start AND day<=h.occupancy_end)<>h.occupancy_end-h.occupancy_start+1 THEN RAISE EXCEPTION 'WEAR_GROUP_CLAIMS_MISMATCH' USING ERRCODE='23514';END IF;
 NEW.checked_out_at:=now_at;RETURN NEW;
END$$;
REVOKE ALL ON FUNCTION wear_validate_group_loan() FROM PUBLIC;
CREATE TRIGGER wear_validate_group_loan BEFORE INSERT ON wear_loans FOR EACH ROW WHEN (NEW.group_part_id IS NOT NULL) EXECUTE FUNCTION wear_validate_group_loan();

-- All wear lines of a part are lent in the same transaction (as for a booking): a part cannot be left half lent, because the capacity exclusion
-- (a lent line stops counting as a logical claim) is per requirement and would otherwise be silently inconsistent.
CREATE FUNCTION wear_group_loan_complete() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE h inventory_holds;wanted integer;lent integer;
BEGIN
 SELECT i.* INTO STRICT h FROM inventory_holds i WHERE i.id=NEW.hold_id;
 SELECT count(*) INTO wanted FROM jsonb_array_elements(h.conditions->'members') m CROSS JOIN LATERAL jsonb_array_elements(m->'items') i WHERE i->>'family' IN ('WEAR_JACKET','WEAR_PANTS');
 SELECT count(*) INTO lent FROM wear_loans WHERE group_part_id=NEW.group_part_id;
 IF lent<>wanted THEN RAISE EXCEPTION 'WEAR_GROUP_PARTIAL_CHECKOUT' USING ERRCODE='23514';END IF;
 RETURN NULL;
END$$;
REVOKE ALL ON FUNCTION wear_group_loan_complete() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER wear_group_loan_complete AFTER INSERT ON wear_loans DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.group_part_id IS NOT NULL) EXECUTE FUNCTION wear_group_loan_complete();

-- ------------------------------------------------------------------ one subject test everywhere a lent wear line stops counting as a logical claim
-- Ordinary booking: unchanged (any loan of the booking excludes the booking's claims). Group part: the loan of that exact requirement on that hold.
CREATE OR REPLACE FUNCTION wear_pool_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE planned integer;
BEGIN
 -- Ready-only edits (including plan validation) must preserve every promise.
 -- Actual checkout/receipt moves conserved physical buckets. A later promise may
 -- need care/relocation; never reject a factual receipt or restore origin stock.
 IF TG_OP='UPDATE' AND (NEW.on_loan,NEW.returned_pending,NEW.cleaning,NEW.today_blocked,NEW.in_transit,NEW.unavailable) IS DISTINCT FROM (OLD.on_loan,OLD.returned_pending,OLD.cleaning,OLD.today_blocked,OLD.in_transit,OLD.unavailable) THEN
  IF NEW.variant_id<>OLD.variant_id OR NEW.store_id<>OLD.store_id THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Immutable wear pool dimensions';END IF;
  IF NEW.on_loan<>OLD.on_loan AND NEW.on_loan<>(SELECT coalesce(sum(quantity-returned),0) FROM wear_loans WHERE pool_id=NEW.id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Wear loan quantity evidence mismatch';END IF;
  IF NEW.in_transit<>OLD.in_transit AND NEW.in_transit<>(SELECT coalesce(sum(quantity-received),0) FROM wear_transfers WHERE source_pool_id=NEW.id AND state='IN_TRANSIT') THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Wear transfer quantity evidence mismatch';END IF;
  IF NEW.returned_pending<>OLD.returned_pending AND NEW.returned_pending<>((SELECT coalesce(sum(quantity),0) FROM wear_receipts WHERE pool_id=NEW.id AND state='RETURNED_PENDING')+(SELECT coalesce(sum(quantity),0) FROM wear_transfer_receipts WHERE pool_id=NEW.id AND state='RETURNED_PENDING')) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Wear pending quantity evidence mismatch';END IF;
  IF NEW.cleaning<>OLD.cleaning AND NEW.cleaning<>(SELECT coalesce(sum(quantity),0) FROM wear_receipts WHERE pool_id=NEW.id AND state='CLEANING') THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Wear care quantity evidence mismatch';END IF;
  IF NEW.today_blocked<>OLD.today_blocked AND NEW.today_blocked<>(SELECT coalesce(sum(quantity),0) FROM wear_receipts WHERE pool_id=NEW.id AND state='TODAY_BLOCKED') THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Wear same-day quantity evidence mismatch';END IF;
  RETURN NEW;
 END IF;
 SELECT coalesce(sum(quantity),0) INTO planned FROM wear_transfers WHERE source_pool_id=NEW.id AND state='PLANNED';
 IF planned>NEW.ready THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Planned wear transfer protection';END IF;
 IF TG_OP='UPDATE' AND (NEW.variant_id<>OLD.variant_id OR NEW.store_id<>OLD.store_id) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Immutable wear pool dimensions';END IF;
 IF NOT EXISTS(SELECT 1 FROM ledger_variants WHERE id=NEW.variant_id AND family IN ('WEAR_JACKET','WEAR_PANTS') AND tier='STANDARD') THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Wear part variant required'; END IF;
 IF EXISTS(SELECT 1 FROM wear_claims c JOIN inventory_holds h ON h.id=c.hold_id WHERE c.active AND c.pool_id=NEW.id AND h.state='ACTIVE' AND (h.expires_at>inventory_clock() OR h.payment_state IN ('PENDING','UNKNOWN','SUCCESS') OR h.allocation_stage<>'PROVISIONAL') AND NOT EXISTS(SELECT 1 FROM wear_loans l WHERE l.booking_id=h.reservation_id OR (l.hold_id=h.id AND l.requirement_key=c.requirement_key)) GROUP BY c.day HAVING sum(c.quantity)+planned>NEW.ready) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Protected wear capacity';END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION wear_claim_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE h inventory_holds;p wear_pools;used integer;planned integer;
BEGIN
 IF NOT NEW.active THEN RETURN NEW;END IF;
 SELECT * INTO STRICT h FROM inventory_holds WHERE id=NEW.hold_id;SELECT * INTO STRICT p FROM wear_pools WHERE id=NEW.pool_id;
 IF h.state<>'ACTIVE' OR p.store_id<>h.pickup_store OR NEW.day<h.occupancy_start OR NEW.day>h.occupancy_end THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Invalid wear capacity claim'; END IF;
 IF EXISTS(SELECT 1 FROM wear_loans l WHERE (l.booking_id=h.reservation_id OR l.hold_id=h.id) AND l.requirement_key=NEW.requirement_key AND l.pool_id=NEW.pool_id AND l.quantity-l.returned=NEW.quantity) THEN RETURN NEW;END IF;
 SELECT coalesce(sum(c.quantity),0) INTO used FROM wear_claims c JOIN inventory_holds x ON x.id=c.hold_id WHERE c.active AND c.pool_id=p.id AND c.day=NEW.day AND c.id<>NEW.id AND x.state='ACTIVE' AND (x.expires_at>inventory_clock() OR x.payment_state IN ('PENDING','UNKNOWN','SUCCESS') OR x.allocation_stage<>'PROVISIONAL') AND NOT EXISTS(SELECT 1 FROM wear_loans l WHERE l.booking_id=x.reservation_id OR (l.hold_id=x.id AND l.requirement_key=c.requirement_key));
 SELECT coalesce(sum(quantity),0) INTO planned FROM wear_transfers WHERE source_pool_id=p.id AND state='PLANNED';
 IF used+NEW.quantity+planned>p.ready THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Wear capacity exceeded';END IF;RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION provisional_receipt_claim_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE f text;a text;s text;t text;k text;capacity bigint;used_all bigint;used_public bigint;
BEGIN
 IF TG_TABLE_NAME='provisional_capacity_claims' THEN
  IF NEW.state<>'ACTIVE' THEN RETURN NEW;END IF;
  SELECT family,age,booking_size INTO f,a,s FROM provisional_capacity_buckets WHERE id=NEW.bucket_id;
 ELSIF TG_TABLE_NAME='inventory_claims' THEN
  IF NOT NEW.active OR NEW.asset_id IS NULL THEN RETURN NEW;END IF;
  SELECT v.family,v.age,v.size,v.tier INTO f,a,s,t FROM ledger_assets x JOIN ledger_variants v ON v.id=x.variant_id WHERE x.id=NEW.asset_id;
  IF t<>'REGULAR' THEN RETURN NEW;END IF;
 ELSE
  IF NOT NEW.active THEN RETURN NEW;END IF;
  SELECT v.family,v.age,v.size INTO f,a,s FROM wear_pools p JOIN ledger_variants v ON v.id=p.variant_id WHERE p.id=NEW.pool_id;
 END IF;
 k:=provisional_size_key(f,s);
 IF NOT EXISTS(SELECT 1 FROM provisional_capacity_receipts r JOIN provisional_capacity_buckets b ON b.id=r.bucket_id WHERE b.family=f AND b.age=a AND provisional_size_key(b.family,b.booking_size)=k) THEN RETURN NEW;END IF;
 PERFORM pg_advisory_xact_lock(71820600);
 SELECT coalesce(sum(q),0) INTO capacity FROM (
  SELECT provisional_capacity_effective_quantity(b.id)::bigint q FROM provisional_capacity_buckets b JOIN provisional_capacity_sources p ON p.id=b.source_id
   WHERE b.active AND b.size_mapping_status='MAPPED' AND p.status='ACTIVE' AND b.family=f AND b.age=a AND provisional_size_key(b.family,b.booking_size)=k
  UNION ALL SELECT count(*) FROM ledger_assets x JOIN ledger_variants v ON v.id=x.variant_id WHERE x.status='AVAILABLE' AND v.tier='REGULAR' AND v.family=f AND v.age=a AND provisional_size_key(v.family,v.size)=k
  UNION ALL SELECT coalesce(sum(p.ready),0) FROM wear_pools p JOIN ledger_variants v ON v.id=p.variant_id WHERE v.family=f AND v.age=a AND provisional_size_key(v.family,v.size)=k
 ) supply;
 SELECT coalesce(sum(q),0),coalesce(sum(q) FILTER(WHERE NOT buffer_override),0) INTO used_all,used_public FROM (
  SELECT c.hold_id,c.quantity::bigint q FROM provisional_capacity_claims c JOIN provisional_capacity_buckets b ON b.id=c.bucket_id
   WHERE c.state='ACTIVE' AND c.day=NEW.day AND b.family=f AND b.age=a AND provisional_size_key(b.family,b.booking_size)=k
  UNION ALL SELECT c.hold_id,1 FROM inventory_claims c JOIN ledger_assets x ON x.id=c.asset_id JOIN ledger_variants v ON v.id=x.variant_id
   WHERE c.active AND c.day=NEW.day AND v.tier='REGULAR' AND v.family=f AND v.age=a AND provisional_size_key(v.family,v.size)=k
  UNION ALL SELECT c.hold_id,c.quantity FROM wear_claims c JOIN wear_pools p ON p.id=c.pool_id JOIN ledger_variants v ON v.id=p.variant_id
   WHERE c.active AND c.day=NEW.day AND v.family=f AND v.age=a AND provisional_size_key(v.family,v.size)=k
    AND NOT EXISTS(SELECT 1 FROM wear_loans l LEFT JOIN rental_bookings b ON b.id=l.booking_id WHERE b.hold_id=c.hold_id OR (l.hold_id=c.hold_id AND l.requirement_key=c.requirement_key))
 ) claims JOIN inventory_holds h ON h.id=claims.hold_id
 WHERE h.state='ACTIVE' AND (h.expires_at>inventory_clock() OR h.payment_state IN ('PENDING','UNKNOWN','SUCCESS') OR h.allocation_stage<>'PROVISIONAL');
 IF used_all>capacity OR used_public>floor(capacity*.95) THEN
  RAISE EXCEPTION 'PROVISIONAL_RECEIPT_CAPACITY_RESERVED' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END$$;

-- A group with a wear line not yet returned cannot be cancelled either (same rule as an item OUT; bookings: 0045).
CREATE OR REPLACE FUNCTION group_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor text:=current_setting('zao.actor',true);perm text;admin boolean:=true;ev text:=NEW.last_action->>'event';
BEGIN
 IF TG_OP='DELETE' OR NOT group_op_allowed() THEN RAISE EXCEPTION 'GROUP_DIRECT_WRITE' USING ERRCODE='23514';END IF;
 IF TG_OP='INSERT' THEN
  IF NEW.status<>'DRAFT' OR NEW.revision<>1 THEN RAISE EXCEPTION 'GROUP_INVALID_CREATE' USING ERRCODE='23514';END IF;
  RETURN NEW;
 END IF;
 IF OLD.status IN ('RELEASED','CANCELLED') THEN RAISE EXCEPTION 'GROUP_TERMINAL' USING ERRCODE='23514';END IF;
 IF NEW.revision<>OLD.revision+1 THEN RAISE EXCEPTION 'GROUP_REVISION' USING ERRCODE='23514';END IF;
 IF (NEW.id,NEW.group_number,NEW.owner_secret_sha256,NEW.created_at,NEW.payment_method) IS DISTINCT FROM (OLD.id,OLD.group_number,OLD.owner_secret_sha256,OLD.created_at,OLD.payment_method) THEN RAISE EXCEPTION 'GROUP_IMMUTABLE' USING ERRCODE='23514';END IF;
 IF OLD.status NOT IN ('DRAFT','QUOTED') AND (NEW.pickup_store,NEW.return_store,NEW.period,NEW.contract_version) IS DISTINCT FROM (OLD.pickup_store,OLD.return_store,OLD.period,OLD.contract_version) THEN RAISE EXCEPTION 'GROUP_IMMUTABLE' USING ERRCODE='23514';END IF;
 IF OLD.confirmed_at IS NOT NULL AND (NEW.confirmed_at,NEW.confirmed_by,NEW.confirmed_quote_id,NEW.confirmed_total_jpy,NEW.confirmation_basis) IS DISTINCT FROM (OLD.confirmed_at,OLD.confirmed_by,OLD.confirmed_quote_id,OLD.confirmed_total_jpy,OLD.confirmation_basis) THEN RAISE EXCEPTION 'GROUP_IMMUTABLE' USING ERRCODE='23514';END IF;
 IF NEW.status=OLD.status THEN
  IF NEW.status IN ('DRAFT','QUOTED') THEN admin:=false;
  ELSIF ev='GROUP_DISCOUNTED' THEN perm:='GROUP_DISCOUNT';
  ELSIF NEW.status='CONFIRMED' THEN
   -- A confirmed group changes only by explicit, audited events (on-site payment bookkeeping has its own table).
   RAISE EXCEPTION 'GROUP_CONFIRMED_IMMUTABLE' USING ERRCODE='23514';
  ELSE perm:='GROUP_APPROVE';END IF;
 ELSE
  IF (OLD.status,NEW.status) IN (('DRAFT','QUOTED'),('QUOTED','DRAFT'),('QUOTED','REVIEW_HELD')) THEN admin:=false;
  ELSIF (OLD.status,NEW.status) IN (('REVIEW_HELD','CONFIRMED'),('REVIEW_HELD','CHANGES_REQUESTED'),('CHANGES_REQUESTED','REVIEW_HELD')) THEN perm:='GROUP_APPROVE';
  ELSIF (OLD.status,NEW.status) IN (('REVIEW_HELD','RELEASED'),('CHANGES_REQUESTED','RELEASED')) THEN perm:='GROUP_RELEASE';
  ELSIF (OLD.status,NEW.status)=('CONFIRMED','CANCELLED') THEN perm:='GROUP_CANCEL';
   -- Custody: a group with an item still out cannot be cancelled (same rule as an ordinary booking): return it first.
   IF EXISTS(SELECT 1 FROM rental_loan_items l JOIN group_order_parts gp ON gp.id=l.group_part_id WHERE gp.group_id=OLD.id AND l.state='OUT') OR EXISTS(SELECT 1 FROM wear_loans w JOIN group_order_parts gp ON gp.id=w.group_part_id WHERE gp.group_id=OLD.id AND w.returned<w.quantity) THEN RAISE EXCEPTION 'GROUP_LOANS_OUT' USING ERRCODE='23514';END IF;
  ELSE RAISE EXCEPTION 'GROUP_ILLEGAL_TRANSITION %->%',OLD.status,NEW.status USING ERRCODE='23514';END IF;
 END IF;
 IF admin THEN
  IF actor IS NULL OR NOT group_staff_can(actor,perm,ARRAY[NEW.pickup_store,NEW.return_store]) THEN RAISE EXCEPTION 'GROUP_NOT_AUTHORIZED' USING ERRCODE='42501';END IF;
  IF NEW.status='CONFIRMED' AND OLD.status<>'CONFIRMED' AND NEW.confirmed_by IS DISTINCT FROM actor THEN RAISE EXCEPTION 'GROUP_NOT_AUTHORIZED' USING ERRCODE='42501';END IF;
  IF NEW.status='RELEASED' AND NEW.released_by IS DISTINCT FROM actor THEN RAISE EXCEPTION 'GROUP_NOT_AUTHORIZED' USING ERRCODE='42501';END IF;
  IF NEW.status='CANCELLED' AND NEW.cancelled_by IS DISTINCT FROM actor THEN RAISE EXCEPTION 'GROUP_NOT_AUTHORIZED' USING ERRCODE='42501';END IF;
 ELSIF actor IS DISTINCT FROM 'group:'||NEW.id THEN RAISE EXCEPTION 'GROUP_NOT_AUTHORIZED' USING ERRCODE='42501';END IF;
 NEW.updated_at:=clock_timestamp();
 RETURN NEW;
END$$;

-- A part that holds ONLY wear (no equipment claim) is a valid protected promise: its wear claims (and, once lent, its wear loans) count as protection
-- exactly like inventory claims / equipment loans (0064/0065 counted equipment claims only, so a wear-only part could never be held). Released /
-- cancelled parts must leave no active wear claim either.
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
        OR ((SELECT count(*) FROM inventory_claims c WHERE c.hold_id=h.id AND c.active)+(SELECT count(*) FROM wear_claims wc WHERE wc.hold_id=h.id AND wc.active)=0 AND NOT (g.status='CONFIRMED' AND (EXISTS(SELECT 1 FROM rental_loan_items l WHERE l.group_part_id=p.id) OR EXISTS(SELECT 1 FROM wear_loans wl WHERE wl.group_part_id=p.id)))));
  IF bad>0 OR (SELECT count(*) FROM group_order_parts WHERE group_id=g.id AND active)<>(SELECT count(*) FROM group_order_parts p JOIN inventory_holds h ON h.id=p.hold_id WHERE p.group_id=g.id AND p.active) THEN RAISE EXCEPTION 'GROUP_HOLD_NOT_PROTECTED' USING ERRCODE='23514';END IF;
 ELSIF g.status IN ('RELEASED','CANCELLED') THEN
  IF EXISTS(SELECT 1 FROM group_order_parts p JOIN inventory_holds h ON h.id=p.hold_id WHERE p.group_id=g.id AND p.active AND (h.state='ACTIVE' OR EXISTS(SELECT 1 FROM inventory_claims c WHERE c.hold_id=h.id AND c.active) OR EXISTS(SELECT 1 FROM wear_claims wc WHERE wc.hold_id=h.id AND wc.active))) THEN RAISE EXCEPTION 'GROUP_RELEASE_PARTIAL' USING ERRCODE='23514';END IF;
 ELSE
  IF EXISTS(SELECT 1 FROM group_order_parts WHERE group_id=g.id AND active) THEN RAISE EXCEPTION 'GROUP_PARTS_UNEXPECTED' USING ERRCODE='23514';END IF;
 END IF;
 RETURN NULL;
END$$;
