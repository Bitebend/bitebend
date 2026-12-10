-- Migration 0045: Single Consolidated Hotel Checkout (Order-Level Reconciliation & Final Bill Number)
-- Additive & idempotent across PostgreSQL and PGlite.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_orders_composite_stay'
  ) THEN
    ALTER TABLE "orders"
      ADD CONSTRAINT "uq_orders_composite_stay"
      UNIQUE ("id", "restaurant_id", "session_id", "hotel_stay_session_id");
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlements" ADD COLUMN IF NOT EXISTS "final_bill_number" text;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlements" ADD COLUMN IF NOT EXISTS "subtotal_amount" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlements" ADD COLUMN IF NOT EXISTS "tax_amount" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlements" ADD COLUMN IF NOT EXISTS "total_payable_amount" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlements" ADD COLUMN IF NOT EXISTS "room_service_total" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlements" ADD COLUMN IF NOT EXISTS "room_service_paid_amount" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlements" ADD COLUMN IF NOT EXISTS "dine_in_total" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlements" ADD COLUMN IF NOT EXISTS "dine_in_paid_amount" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlements" ADD COLUMN IF NOT EXISTS "verified_by" integer REFERENCES "users"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlements" ADD COLUMN IF NOT EXISTS "verified_at" timestamp with time zone;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_hcs_final_bill_number"
  ON "hotel_checkout_settlements" ("final_bill_number")
  WHERE "final_bill_number" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlement_items" ALTER COLUMN "bill_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlement_items" ALTER COLUMN "bill_number" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlement_items" ADD COLUMN IF NOT EXISTS "order_id" integer REFERENCES "orders"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlement_items" ADD COLUMN IF NOT EXISTS "order_mode" text;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlement_items" ADD COLUMN IF NOT EXISTS "order_subtotal" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlement_items" ADD COLUMN IF NOT EXISTS "order_tax" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlement_items" ADD COLUMN IF NOT EXISTS "order_total" double precision DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_checkout_settlement_items" ADD COLUMN IF NOT EXISTS "original_payment_status" text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_hcsi_bill_or_order'
  ) THEN
    ALTER TABLE "hotel_checkout_settlement_items"
      ADD CONSTRAINT "chk_hcsi_bill_or_order"
      CHECK ("bill_id" IS NOT NULL OR "order_id" IS NOT NULL);
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_hcsi_order_mode'
  ) THEN
    ALTER TABLE "hotel_checkout_settlement_items"
      ADD CONSTRAINT "chk_hcsi_order_mode"
      CHECK ("order_mode" IS NULL OR "order_mode" IN ('room_service', 'dine_in'));
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_hcsi_settlement_order'
  ) THEN
    ALTER TABLE "hotel_checkout_settlement_items"
      ADD CONSTRAINT "uq_hcsi_settlement_order"
      UNIQUE ("checkout_settlement_id", "order_id");
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_hcsi_order_stay'
  ) THEN
    ALTER TABLE "hotel_checkout_settlement_items"
      ADD CONSTRAINT "fk_hcsi_order_stay"
      FOREIGN KEY ("order_id", "restaurant_id", "session_id", "stay_session_id")
      REFERENCES "orders"("id", "restaurant_id", "session_id", "hotel_stay_session_id") ON DELETE RESTRICT;
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_hcsi_one_paid_order"
  ON "hotel_checkout_settlement_items" ("order_id")
  WHERE "settlement_status" = 'paid' AND "order_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hcsi_order_id"
  ON "hotel_checkout_settlement_items" ("order_id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_hcsi_order_stay_parity()
RETURNS TRIGGER AS $$
DECLARE
  v_order_rest_id integer;
  v_order_session_id integer;
  v_order_stay_id integer;
BEGIN
  IF NEW."order_id" IS NOT NULL THEN
    SELECT "restaurant_id", "session_id", "hotel_stay_session_id"
      INTO v_order_rest_id, v_order_session_id, v_order_stay_id
    FROM "orders"
    WHERE "id" = NEW."order_id"
    FOR KEY SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23503',
        MESSAGE = format('Parent order %s does not exist', NEW."order_id");
    END IF;

    IF NEW."restaurant_id" IS DISTINCT FROM v_order_rest_id
       OR NEW."session_id" IS DISTINCT FROM v_order_session_id
       OR NEW."stay_session_id" IS DISTINCT FROM v_order_stay_id
       OR v_order_stay_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514',
        MESSAGE = format(
          'Checkout settlement item parity violation: item (rest=%s, sess=%s, stay=%s) must match stay-linked order %s (rest=%s, sess=%s, stay=%s)',
          NEW."restaurant_id", NEW."session_id", NEW."stay_session_id", NEW."order_id", v_order_rest_id, v_order_session_id, v_order_stay_id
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
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_hcsi_order_stay_parity'
  ) THEN
    CREATE TRIGGER trg_hcsi_order_stay_parity
    BEFORE INSERT OR UPDATE OF "order_id", "restaurant_id", "session_id", "stay_session_id" ON "hotel_checkout_settlement_items"
    FOR EACH ROW EXECUTE FUNCTION enforce_hcsi_order_stay_parity();
  END IF;
END $$;
