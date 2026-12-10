-- Migration 0046: PostgreSQL Concurrency Safety & Parent-Child Hotel Stay Parity Hardening
-- Fixes READ COMMITTED race in trg_table_sessions_stay_immutable_with_children and
-- enforces consistent parent-first FOR SHARE lock ordering across hotel_stay_sessions,
-- table_sessions, session_bills, orders, hotel_checkout_settlements, and
-- hotel_checkout_settlement_items.
-- Additive & idempotent across PostgreSQL and PGlite.

-- 1. Parent-first stay parity for table_sessions -> hotel_stay_sessions
CREATE OR REPLACE FUNCTION enforce_table_session_hotel_stay_parity()
RETURNS TRIGGER AS $$
DECLARE
  v_stay_rest_id integer;
BEGIN
  IF NEW."hotel_stay_session_id" IS NOT NULL THEN
    SELECT "restaurant_id"
      INTO v_stay_rest_id
    FROM "hotel_stay_sessions"
    WHERE "id" = NEW."hotel_stay_session_id"
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23503',
        MESSAGE = format('Parent hotel_stay_session %s does not exist', NEW."hotel_stay_session_id");
    END IF;

    IF NEW."restaurant_id" IS DISTINCT FROM v_stay_rest_id THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format(
          'Table session stay tenant parity violation: table_session (rest=%s) must match hotel_stay_session %s (rest=%s)',
          NEW."restaurant_id", NEW."hotel_stay_session_id", v_stay_rest_id
        );
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_table_sessions_hotel_stay_parity" ON "table_sessions";
--> statement-breakpoint
CREATE TRIGGER trg_table_sessions_hotel_stay_parity
BEFORE INSERT OR UPDATE OF "restaurant_id", "hotel_stay_session_id" ON "table_sessions"
FOR EACH ROW EXECUTE FUNCTION enforce_table_session_hotel_stay_parity();
--> statement-breakpoint

-- 2. Upgrade order stay parity trigger: parent-first FOR SHARE lock order
--    (hotel_stay_sessions -> table_sessions) + NULL-safe IS DISTINCT FROM checks.
CREATE OR REPLACE FUNCTION enforce_order_stay_parity()
RETURNS TRIGGER AS $$
DECLARE
  v_stay_rest_id integer;
  v_parent_rest_id integer;
  v_parent_stay_id integer;
BEGIN
  IF NEW."hotel_stay_session_id" IS NOT NULL THEN
    SELECT "restaurant_id"
      INTO v_stay_rest_id
    FROM "hotel_stay_sessions"
    WHERE "id" = NEW."hotel_stay_session_id"
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23503',
        MESSAGE = format('Parent hotel_stay_session %s does not exist', NEW."hotel_stay_session_id");
    END IF;

    IF NEW."restaurant_id" IS DISTINCT FROM v_stay_rest_id THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format(
          'Order stay tenant parity violation: order (rest=%s) must match hotel_stay_session %s (rest=%s)',
          NEW."restaurant_id", NEW."hotel_stay_session_id", v_stay_rest_id
        );
    END IF;
  END IF;

  IF NEW."session_id" IS NOT NULL THEN
    SELECT "restaurant_id", "hotel_stay_session_id"
      INTO v_parent_rest_id, v_parent_stay_id
    FROM "table_sessions"
    WHERE "id" = NEW."session_id"
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23503',
        MESSAGE = format('Parent table_session %s does not exist', NEW."session_id");
    END IF;

    IF NEW."restaurant_id" IS DISTINCT FROM v_parent_rest_id
       OR NEW."hotel_stay_session_id" IS DISTINCT FROM v_parent_stay_id THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format(
          'Order stay parity violation: order (rest=%s, stay=%s) must match table_session %s (rest=%s, stay=%s)',
          NEW."restaurant_id", NEW."hotel_stay_session_id", NEW."session_id", v_parent_rest_id, v_parent_stay_id
        );
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

-- 3. Upgrade session_bill stay parity trigger: parent-first FOR SHARE lock order
--    (hotel_stay_sessions -> table_sessions) + NULL-safe IS DISTINCT FROM checks.
CREATE OR REPLACE FUNCTION enforce_session_bill_stay_parity()
RETURNS TRIGGER AS $$
DECLARE
  v_stay_rest_id integer;
  v_parent_rest_id integer;
  v_parent_stay_id integer;
BEGIN
  IF NEW."hotel_stay_session_id" IS NOT NULL THEN
    SELECT "restaurant_id"
      INTO v_stay_rest_id
    FROM "hotel_stay_sessions"
    WHERE "id" = NEW."hotel_stay_session_id"
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23503',
        MESSAGE = format('Parent hotel_stay_session %s does not exist', NEW."hotel_stay_session_id");
    END IF;

    IF NEW."restaurant_id" IS DISTINCT FROM v_stay_rest_id THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format(
          'Session bill stay tenant parity violation: bill (rest=%s) must match hotel_stay_session %s (rest=%s)',
          NEW."restaurant_id", NEW."hotel_stay_session_id", v_stay_rest_id
        );
    END IF;
  END IF;

  SELECT "restaurant_id", "hotel_stay_session_id"
    INTO v_parent_rest_id, v_parent_stay_id
  FROM "table_sessions"
  WHERE "id" = NEW."session_id"
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503',
      MESSAGE = format('Parent table_session %s does not exist', NEW."session_id");
  END IF;

  IF NEW."restaurant_id" IS DISTINCT FROM v_parent_rest_id
     OR NEW."hotel_stay_session_id" IS DISTINCT FROM v_parent_stay_id THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = format(
        'Session bill stay parity violation: bill (rest=%s, stay=%s) must match table_session %s (rest=%s, stay=%s)',
        NEW."restaurant_id", NEW."hotel_stay_session_id", NEW."session_id", v_parent_rest_id, v_parent_stay_id
      );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint

-- 4. Parity trigger on hotel_checkout_settlements -> hotel_stay_sessions (FOR SHARE)
CREATE OR REPLACE FUNCTION enforce_hcs_stay_parity()
RETURNS TRIGGER AS $$
DECLARE
  v_stay_rest_id integer;
BEGIN
  SELECT "restaurant_id"
    INTO v_stay_rest_id
  FROM "hotel_stay_sessions"
  WHERE "id" = NEW."stay_session_id"
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503',
      MESSAGE = format('Parent hotel_stay_session %s does not exist', NEW."stay_session_id");
  END IF;

  IF NEW."restaurant_id" IS DISTINCT FROM v_stay_rest_id THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = format(
        'Checkout settlement tenant parity violation: settlement (rest=%s) must match hotel_stay_session %s (rest=%s)',
        NEW."restaurant_id", NEW."stay_session_id", v_stay_rest_id
      );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_hcs_stay_parity" ON "hotel_checkout_settlements";
--> statement-breakpoint
CREATE TRIGGER trg_hcs_stay_parity
BEFORE INSERT OR UPDATE OF "restaurant_id", "stay_session_id" ON "hotel_checkout_settlements"
FOR EACH ROW EXECUTE FUNCTION enforce_hcs_stay_parity();
--> statement-breakpoint

-- 5. Upgrade hotel_checkout_settlement_items parity trigger:
--    Locks parents in consistent global order:
--    hotel_stay_sessions -> table_sessions -> session_bills -> orders -> hotel_checkout_settlements
CREATE OR REPLACE FUNCTION enforce_hcsi_order_stay_parity()
RETURNS TRIGGER AS $$
DECLARE
  v_stay_rest_id integer;
  v_sess_rest_id integer;
  v_sess_stay_id integer;
  v_bill_rest_id integer;
  v_bill_sess_id integer;
  v_bill_stay_id integer;
  v_order_rest_id integer;
  v_order_sess_id integer;
  v_order_stay_id integer;
  v_hcs_rest_id integer;
  v_hcs_stay_id integer;
BEGIN
  SELECT "restaurant_id"
    INTO v_stay_rest_id
  FROM "hotel_stay_sessions"
  WHERE "id" = NEW."stay_session_id"
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503',
      MESSAGE = format('Parent hotel_stay_session %s does not exist', NEW."stay_session_id");
  END IF;

  IF NEW."restaurant_id" IS DISTINCT FROM v_stay_rest_id THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = format(
        'Checkout settlement item parity violation (tenant): item (rest=%s) must match stay %s (rest=%s)',
        NEW."restaurant_id", NEW."stay_session_id", v_stay_rest_id
      );
  END IF;

  SELECT "restaurant_id", "hotel_stay_session_id"
    INTO v_sess_rest_id, v_sess_stay_id
  FROM "table_sessions"
  WHERE "id" = NEW."session_id"
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503',
      MESSAGE = format('Parent table_session %s does not exist', NEW."session_id");
  END IF;

  IF NEW."restaurant_id" IS DISTINCT FROM v_sess_rest_id
     OR NEW."stay_session_id" IS DISTINCT FROM v_sess_stay_id
     OR v_sess_stay_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = format(
        'Checkout settlement item parity violation (session): item (rest=%s, stay=%s) must match stay-linked table_session %s (rest=%s, stay=%s)',
        NEW."restaurant_id", NEW."stay_session_id", NEW."session_id", v_sess_rest_id, v_sess_stay_id
      );
  END IF;

  IF NEW."bill_id" IS NOT NULL THEN
    SELECT "restaurant_id", "session_id", "hotel_stay_session_id"
      INTO v_bill_rest_id, v_bill_sess_id, v_bill_stay_id
    FROM "session_bills"
    WHERE "id" = NEW."bill_id"
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23503',
        MESSAGE = format('Parent session_bill %s does not exist', NEW."bill_id");
    END IF;

    IF NEW."restaurant_id" IS DISTINCT FROM v_bill_rest_id
       OR NEW."session_id" IS DISTINCT FROM v_bill_sess_id
       OR NEW."stay_session_id" IS DISTINCT FROM v_bill_stay_id
       OR v_bill_stay_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format(
          'Checkout settlement item parity violation (bill): item (rest=%s, sess=%s, stay=%s) must match stay-linked bill %s (rest=%s, sess=%s, stay=%s)',
          NEW."restaurant_id", NEW."session_id", NEW."stay_session_id", NEW."bill_id", v_bill_rest_id, v_bill_sess_id, v_bill_stay_id
        );
    END IF;
  END IF;

  IF NEW."order_id" IS NOT NULL THEN
    SELECT "restaurant_id", "session_id", "hotel_stay_session_id"
      INTO v_order_rest_id, v_order_sess_id, v_order_stay_id
    FROM "orders"
    WHERE "id" = NEW."order_id"
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23503',
        MESSAGE = format('Parent order %s does not exist', NEW."order_id");
    END IF;

    IF NEW."restaurant_id" IS DISTINCT FROM v_order_rest_id
       OR NEW."session_id" IS DISTINCT FROM v_order_sess_id
       OR NEW."stay_session_id" IS DISTINCT FROM v_order_stay_id
       OR v_order_stay_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format(
          'Checkout settlement item parity violation: item (rest=%s, sess=%s, stay=%s) must match stay-linked order %s (rest=%s, sess=%s, stay=%s)',
          NEW."restaurant_id", NEW."session_id", NEW."stay_session_id", NEW."order_id", v_order_rest_id, v_order_sess_id, v_order_stay_id
        );
    END IF;
  END IF;

  SELECT "restaurant_id", "stay_session_id"
    INTO v_hcs_rest_id, v_hcs_stay_id
  FROM "hotel_checkout_settlements"
  WHERE "id" = NEW."checkout_settlement_id"
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503',
      MESSAGE = format('Parent hotel_checkout_settlement %s does not exist', NEW."checkout_settlement_id");
  END IF;

  IF NEW."restaurant_id" IS DISTINCT FROM v_hcs_rest_id
     OR NEW."stay_session_id" IS DISTINCT FROM v_hcs_stay_id THEN
    RAISE EXCEPTION USING ERRCODE = '23514',
      MESSAGE = format(
        'Checkout settlement item parity violation (settlement): item (rest=%s, stay=%s) must match settlement %s (rest=%s, stay=%s)',
        NEW."restaurant_id", NEW."stay_session_id", NEW."checkout_settlement_id", v_hcs_rest_id, v_hcs_stay_id
      );
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_hcsi_order_stay_parity" ON "hotel_checkout_settlement_items";
--> statement-breakpoint
CREATE TRIGGER trg_hcsi_order_stay_parity
BEFORE INSERT OR UPDATE OF "checkout_settlement_id", "order_id", "bill_id", "restaurant_id", "session_id", "stay_session_id" ON "hotel_checkout_settlement_items"
FOR EACH ROW EXECUTE FUNCTION enforce_hcsi_order_stay_parity();
--> statement-breakpoint

-- 6. Replace BEFORE UPDATE trg_table_sessions_stay_immutable_with_children
--    with AFTER UPDATE so parent UPDATE waits for any in-flight child FOR SHARE locks
--    and checks EXISTS against a fresh post-lock READ COMMITTED snapshot.
CREATE OR REPLACE FUNCTION prevent_table_session_stay_drift_with_children()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."hotel_stay_session_id" IS DISTINCT FROM OLD."hotel_stay_session_id"
     OR NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id" THEN
    IF EXISTS (SELECT 1 FROM "orders" WHERE "session_id" = OLD."id")
       OR EXISTS (SELECT 1 FROM "session_bills" WHERE "session_id" = OLD."id")
       OR EXISTS (SELECT 1 FROM "hotel_checkout_settlement_items" WHERE "session_id" = OLD."id") THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format('Cannot modify stay/restaurant link on table_session %s once child orders, bills, or settlement items exist', OLD."id");
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_table_sessions_stay_immutable_with_children" ON "table_sessions";
--> statement-breakpoint
CREATE TRIGGER trg_table_sessions_stay_immutable_with_children
AFTER UPDATE OF "hotel_stay_session_id", "restaurant_id" ON "table_sessions"
FOR EACH ROW EXECUTE FUNCTION prevent_table_session_stay_drift_with_children();
--> statement-breakpoint

-- 7. AFTER UPDATE immutability guard on hotel_stay_sessions.restaurant_id once children exist
CREATE OR REPLACE FUNCTION prevent_hotel_stay_tenant_drift_with_children()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id" THEN
    IF EXISTS (SELECT 1 FROM "table_sessions" WHERE "hotel_stay_session_id" = OLD."id")
       OR EXISTS (SELECT 1 FROM "orders" WHERE "hotel_stay_session_id" = OLD."id")
       OR EXISTS (SELECT 1 FROM "session_bills" WHERE "hotel_stay_session_id" = OLD."id")
       OR EXISTS (SELECT 1 FROM "hotel_checkout_settlements" WHERE "stay_session_id" = OLD."id") THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format('Cannot modify restaurant_id on hotel_stay_session %s once child records exist', OLD."id");
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_hotel_stay_sessions_immutable_with_children" ON "hotel_stay_sessions";
--> statement-breakpoint
CREATE TRIGGER trg_hotel_stay_sessions_immutable_with_children
AFTER UPDATE OF "restaurant_id" ON "hotel_stay_sessions"
FOR EACH ROW EXECUTE FUNCTION prevent_hotel_stay_tenant_drift_with_children();
--> statement-breakpoint

-- 8. AFTER UPDATE immutability guard on orders once referenced by settlement items
CREATE OR REPLACE FUNCTION prevent_order_drift_with_settlement_items()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."session_id" IS DISTINCT FROM OLD."session_id"
     OR NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id"
     OR NEW."hotel_stay_session_id" IS DISTINCT FROM OLD."hotel_stay_session_id" THEN
    IF EXISTS (SELECT 1 FROM "hotel_checkout_settlement_items" WHERE "order_id" = OLD."id") THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format('Cannot modify session/restaurant/stay link on order %s once settlement items exist', OLD."id");
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_orders_immutable_with_settlement_items" ON "orders";
--> statement-breakpoint
CREATE TRIGGER trg_orders_immutable_with_settlement_items
AFTER UPDATE OF "session_id", "restaurant_id", "hotel_stay_session_id" ON "orders"
FOR EACH ROW EXECUTE FUNCTION prevent_order_drift_with_settlement_items();
--> statement-breakpoint

-- 9. AFTER UPDATE immutability guard on session_bills once referenced by settlement items
CREATE OR REPLACE FUNCTION prevent_session_bill_drift_with_settlement_items()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."session_id" IS DISTINCT FROM OLD."session_id"
     OR NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id"
     OR NEW."hotel_stay_session_id" IS DISTINCT FROM OLD."hotel_stay_session_id" THEN
    IF EXISTS (SELECT 1 FROM "hotel_checkout_settlement_items" WHERE "bill_id" = OLD."id") THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format('Cannot modify session/restaurant/stay link on session_bill %s once settlement items exist', OLD."id");
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_session_bills_immutable_with_settlement_items" ON "session_bills";
--> statement-breakpoint
CREATE TRIGGER trg_session_bills_immutable_with_settlement_items
AFTER UPDATE OF "session_id", "restaurant_id", "hotel_stay_session_id" ON "session_bills"
FOR EACH ROW EXECUTE FUNCTION prevent_session_bill_drift_with_settlement_items();
