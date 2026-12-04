-- 0071: accommodation name of a group order (Issue #47, TD #7370809999).
-- One nullable text column on group_orders: the group's representative enters the accommodation once per group (never per member). Every new
-- group application requires it in the service (trimmed, 1-120 characters, no control/line/bidi-override characters, same rule as the
-- normal booking's contact.accommodationName); rows created before this migration keep NULL and are shown as "not recorded" — nothing is
-- back-filled or guessed. Nullable with a CHECK only: no default, no rewrite of existing rows, no role, grant, trigger or function change, so
-- table-level grants carry over unchanged. Ordinary bookings store the name inside rental_bookings.contact (no schema change).
ALTER TABLE group_orders ADD COLUMN accommodation_name text
 CHECK(accommodation_name IS NULL OR (char_length(accommodation_name) BETWEEN 1 AND 120 AND accommodation_name=btrim(accommodation_name) AND accommodation_name !~ '[[:cntrl:]]'));
