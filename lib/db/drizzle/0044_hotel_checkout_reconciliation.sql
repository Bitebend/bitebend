-- Migration 0044: Hotel Checkout Reconciliation, Parent-Child Stay Parity & Fast Phone Search
-- Additive & idempotent across PostgreSQL and PGlite.

ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "customer_phone_digits" text;
--> statement-breakpoint
UPDATE "orders"
SET "customer_phone_digits" = regexp_replace(coalesce("customer_phone", ''), '[^0-9]', '', 'g')
WHERE "customer_phone_digits" IS NULL
   OR "customer_phone_digits" <> regexp_replace(coalesce("customer_phone", ''), '[^0-9]', '', 'g');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION sync_order_customer_phone_digits()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."customer_phone_digits" IS NULL
     OR TG_OP = 'INSERT'
     OR NEW."customer_phone" IS DISTINCT FROM OLD."customer_phone" THEN
    NEW."customer_phone_digits" := regexp_replace(coalesce(NEW."customer_phone", ''), '[^0-9]', '', 'g');
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_orders_sync_phone_digits'
  ) THEN
    CREATE TRIGGER trg_orders_sync_phone_digits
    BEFORE INSERT OR UPDATE OF "customer_phone", "customer_phone_digits" ON "orders"
    FOR EACH ROW EXECUTE FUNCTION sync_order_customer_phone_digits();
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_orders_rest_phone_digits_created"
  ON "orders" ("restaurant_id", "customer_phone_digits", "created_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_orders_rest_rev_phone_digits_created"
  ON "orders" ("restaurant_id", (reverse("customer_phone_digits")) text_pattern_ops, "created_at" DESC);
--> statement-breakpoint
ALTER TABLE "session_bills" ADD COLUMN IF NOT EXISTS "hotel_stay_session_id" integer;
--> statement-breakpoint
UPDATE "session_bills" sb
SET "hotel_stay_session_id" = ts."hotel_stay_session_id"
FROM "table_sessions" ts
WHERE sb."session_id" = ts."id"
  AND sb."hotel_stay_session_id" IS DISTINCT FROM ts."hotel_stay_session_id";
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_session_bills_hotel_stay"
  ON "session_bills" ("restaurant_id", "hotel_stay_session_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_session_bills_one_active_per_session"
  ON "session_bills" ("session_id")
  WHERE "status" <> 'cancelled';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_table_sessions_id_rest_stay'
  ) THEN
    ALTER TABLE "table_sessions"
      ADD CONSTRAINT "uq_table_sessions_id_rest_stay"
      UNIQUE ("id", "restaurant_id", "hotel_stay_session_id");
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_session_bills_composite_stay'
  ) THEN
    ALTER TABLE "session_bills"
      ADD CONSTRAINT "uq_session_bills_composite_stay"
      UNIQUE ("id", "restaurant_id", "session_id", "hotel_stay_session_id");
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_table_sessions_type_stay'
  ) THEN
    ALTER TABLE "table_sessions"
      ADD CONSTRAINT "chk_table_sessions_type_stay"
      CHECK (
        ("session_type" = 'room_service' AND "hotel_stay_session_id" IS NOT NULL)
        OR ("session_type" = 'takeaway' AND "hotel_stay_session_id" IS NULL)
        OR ("session_type" = 'dine_in')
      );
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_orders_mode_stay'
  ) THEN
    ALTER TABLE "orders"
      ADD CONSTRAINT "chk_orders_mode_stay"
      CHECK (
        ("order_mode" = 'room_service' AND "hotel_stay_session_id" IS NOT NULL)
        OR ("order_mode" = 'takeaway' AND "hotel_stay_session_id" IS NULL)
        OR ("order_mode" IS NULL OR "order_mode" = 'dine_in')
      );
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_table_sessions_hotel_stay'
  ) THEN
    ALTER TABLE "table_sessions"
      ADD CONSTRAINT "fk_table_sessions_hotel_stay"
      FOREIGN KEY ("restaurant_id", "hotel_stay_session_id")
      REFERENCES "hotel_stay_sessions"("restaurant_id", "id") ON DELETE RESTRICT;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_orders_hotel_stay'
  ) THEN
    ALTER TABLE "orders"
      ADD CONSTRAINT "fk_orders_hotel_stay"
      FOREIGN KEY ("restaurant_id", "hotel_stay_session_id")
      REFERENCES "hotel_stay_sessions"("restaurant_id", "id") ON DELETE RESTRICT;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_orders_session_stay'
  ) THEN
    ALTER TABLE "orders"
      ADD CONSTRAINT "fk_orders_session_stay"
      FOREIGN KEY ("session_id", "restaurant_id", "hotel_stay_session_id")
      REFERENCES "table_sessions"("id", "restaurant_id", "hotel_stay_session_id") ON DELETE RESTRICT;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_session_bills_hotel_stay'
  ) THEN
    ALTER TABLE "session_bills"
      ADD CONSTRAINT "fk_session_bills_hotel_stay"
      FOREIGN KEY ("restaurant_id", "hotel_stay_session_id")
      REFERENCES "hotel_stay_sessions"("restaurant_id", "id") ON DELETE RESTRICT;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_session_bills_session_stay'
  ) THEN
    ALTER TABLE "session_bills"
      ADD CONSTRAINT "fk_session_bills_session_stay"
      FOREIGN KEY ("session_id", "restaurant_id", "hotel_stay_session_id")
      REFERENCES "table_sessions"("id", "restaurant_id", "hotel_stay_session_id") ON DELETE RESTRICT;
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_order_stay_parity()
RETURNS TRIGGER AS $$
DECLARE
  v_parent_rest_id integer;
  v_parent_stay_id integer;
BEGIN
  IF NEW."session_id" IS NOT NULL THEN
    SELECT "restaurant_id", "hotel_stay_session_id"
      INTO v_parent_rest_id, v_parent_stay_id
    FROM "table_sessions"
    WHERE "id" = NEW."session_id"
    FOR KEY SHARE;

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
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_orders_stay_parity'
  ) THEN
    CREATE TRIGGER trg_orders_stay_parity
    BEFORE INSERT OR UPDATE OF "session_id", "restaurant_id", "hotel_stay_session_id" ON "orders"
    FOR EACH ROW EXECUTE FUNCTION enforce_order_stay_parity();
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_session_bill_stay_parity()
RETURNS TRIGGER AS $$
DECLARE
  v_parent_rest_id integer;
  v_parent_stay_id integer;
BEGIN
  SELECT "restaurant_id", "hotel_stay_session_id"
    INTO v_parent_rest_id, v_parent_stay_id
  FROM "table_sessions"
  WHERE "id" = NEW."session_id"
  FOR KEY SHARE;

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
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_session_bills_stay_parity'
  ) THEN
    CREATE TRIGGER trg_session_bills_stay_parity
    BEFORE INSERT OR UPDATE OF "session_id", "restaurant_id", "hotel_stay_session_id" ON "session_bills"
    FOR EACH ROW EXECUTE FUNCTION enforce_session_bill_stay_parity();
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_table_session_stay_drift_with_children()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW."hotel_stay_session_id" IS DISTINCT FROM OLD."hotel_stay_session_id"
     OR NEW."restaurant_id" IS DISTINCT FROM OLD."restaurant_id" THEN
    IF EXISTS (SELECT 1 FROM "orders" WHERE "session_id" = OLD."id")
       OR EXISTS (SELECT 1 FROM "session_bills" WHERE "session_id" = OLD."id") THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format('Cannot modify stay/restaurant link on table_session %s once child orders or bills exist', OLD."id");
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_table_sessions_stay_immutable_with_children'
  ) THEN
    CREATE TRIGGER trg_table_sessions_stay_immutable_with_children
    BEFORE UPDATE OF "hotel_stay_session_id", "restaurant_id" ON "table_sessions"
    FOR EACH ROW EXECUTE FUNCTION prevent_table_session_stay_drift_with_children();
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hotel_checkout_settlements" (
  "id" serial PRIMARY KEY NOT NULL,
  "restaurant_id" integer NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "stay_session_id" integer NOT NULL REFERENCES "hotel_stay_sessions"("id") ON DELETE RESTRICT,
  "idempotency_key" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "payment_method" text,
  "room_service_bills_total" double precision DEFAULT 0 NOT NULL,
  "dine_in_bills_total" double precision DEFAULT 0 NOT NULL,
  "settled_amount" double precision DEFAULT 0 NOT NULL,
  "previously_paid_amount" double precision DEFAULT 0 NOT NULL,
  "payment_reference" text,
  "notes" text,
  "settled_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "settled_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "uq_hcs_id_rest_stay" UNIQUE ("id", "restaurant_id", "stay_session_id"),
  CONSTRAINT "uq_hcs_composite_status" UNIQUE ("restaurant_id", "id", "stay_session_id", "status"),
  CONSTRAINT "uq_hcs_stay_idempotency" UNIQUE ("stay_session_id", "idempotency_key"),
  CONSTRAINT "fk_hcs_rest_stay" FOREIGN KEY ("restaurant_id", "stay_session_id")
    REFERENCES "hotel_stay_sessions"("restaurant_id", "id") ON DELETE RESTRICT,
  CONSTRAINT "chk_hcs_status" CHECK ("status" IN ('pending', 'awaiting_verification', 'paid', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_hcs_one_paid_per_stay"
  ON "hotel_checkout_settlements" ("stay_session_id")
  WHERE "status" = 'paid';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_hcs_one_pending_per_stay"
  ON "hotel_checkout_settlements" ("stay_session_id")
  WHERE "status" IN ('pending', 'awaiting_verification');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hcs_rest_stay_created"
  ON "hotel_checkout_settlements" ("restaurant_id", "stay_session_id", "created_at" DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hotel_checkout_settlement_items" (
  "id" serial PRIMARY KEY NOT NULL,
  "restaurant_id" integer NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "checkout_settlement_id" integer NOT NULL REFERENCES "hotel_checkout_settlements"("id") ON DELETE CASCADE,
  "stay_session_id" integer NOT NULL REFERENCES "hotel_stay_sessions"("id") ON DELETE RESTRICT,
  "session_id" integer NOT NULL REFERENCES "table_sessions"("id") ON DELETE RESTRICT,
  "bill_id" integer NOT NULL REFERENCES "session_bills"("id") ON DELETE RESTRICT,
  "session_type" text NOT NULL,
  "bill_number" text NOT NULL,
  "original_bill_total" double precision NOT NULL,
  "settled_amount" double precision NOT NULL,
  "settlement_status" text DEFAULT 'pending' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "uq_hcsi_settlement_bill" UNIQUE ("checkout_settlement_id", "bill_id"),
  CONSTRAINT "fk_hcsi_settlement" FOREIGN KEY ("checkout_settlement_id", "restaurant_id", "stay_session_id")
    REFERENCES "hotel_checkout_settlements"("id", "restaurant_id", "stay_session_id") ON DELETE CASCADE,
  CONSTRAINT "fk_hcsi_session_stay" FOREIGN KEY ("session_id", "restaurant_id", "stay_session_id")
    REFERENCES "table_sessions"("id", "restaurant_id", "hotel_stay_session_id") ON DELETE RESTRICT,
  CONSTRAINT "fk_hcsi_bill_stay" FOREIGN KEY ("bill_id", "restaurant_id", "session_id", "stay_session_id")
    REFERENCES "session_bills"("id", "restaurant_id", "session_id", "hotel_stay_session_id") ON DELETE RESTRICT,
  CONSTRAINT "chk_hcsi_session_type" CHECK ("session_type" IN ('room_service', 'dine_in')),
  CONSTRAINT "chk_hcsi_status" CHECK ("settlement_status" IN ('pending', 'paid', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_hcsi_one_paid_bill"
  ON "hotel_checkout_settlement_items" ("bill_id")
  WHERE "settlement_status" = 'paid';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hcsi_settlement"
  ON "hotel_checkout_settlement_items" ("checkout_settlement_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hcsi_rest_stay"
  ON "hotel_checkout_settlement_items" ("restaurant_id", "stay_session_id");
