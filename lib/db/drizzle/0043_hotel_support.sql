ALTER TABLE "restaurants" ADD COLUMN IF NOT EXISTS "business_type" text DEFAULT 'restaurant' NOT NULL;
--> statement-breakpoint
ALTER TABLE "restaurants" ADD COLUMN IF NOT EXISTS "hotel_order_handling_mode" text DEFAULT 'combined' NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'restaurants_business_type_check'
  ) THEN
    ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_business_type_check"
      CHECK ("business_type" IN ('restaurant', 'hotel'));
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'restaurants_hotel_order_handling_mode_check'
  ) THEN
    ALTER TABLE "restaurants" ADD CONSTRAINT "restaurants_hotel_order_handling_mode_check"
      CHECK ("hotel_order_handling_mode" IN ('combined', 'separate'));
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hotel_floors" (
  "id" serial PRIMARY KEY NOT NULL,
  "restaurant_id" integer NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "floor_number" integer DEFAULT 0 NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "hotel_floors_restaurant_id_id_unique" UNIQUE ("restaurant_id", "id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_hotel_floors_rest_name_norm"
  ON "hotel_floors" ("restaurant_id", lower(btrim("name")));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hotel_floors_restaurant"
  ON "hotel_floors" ("restaurant_id", "floor_number");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hotel_rooms" (
  "id" serial PRIMARY KEY NOT NULL,
  "restaurant_id" integer NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "floor_id" integer NOT NULL REFERENCES "hotel_floors"("id") ON DELETE RESTRICT,
  "room_number" text NOT NULL,
  "room_type" text,
  "is_active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "hotel_rooms_restaurant_id_id_unique" UNIQUE ("restaurant_id", "id"),
  CONSTRAINT "fk_hotel_rooms_rest_floor" FOREIGN KEY ("restaurant_id", "floor_id")
    REFERENCES "hotel_floors"("restaurant_id", "id") ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_hotel_rooms_rest_room_norm"
  ON "hotel_rooms" ("restaurant_id", lower(btrim("room_number")));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hotel_rooms_restaurant_floor"
  ON "hotel_rooms" ("restaurant_id", "floor_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hotel_stay_sessions" (
  "id" serial PRIMARY KEY NOT NULL,
  "restaurant_id" integer NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "room_id" integer NOT NULL REFERENCES "hotel_rooms"("id") ON DELETE RESTRICT,
  "floor_id" integer NOT NULL REFERENCES "hotel_floors"("id") ON DELETE RESTRICT,
  "room_number_snapshot" text NOT NULL,
  "floor_name_snapshot" text NOT NULL,
  "guest_name" text,
  "customer_phone" text NOT NULL,
  "room_phone_lock" boolean DEFAULT true NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "notes" text,
  "checked_in_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "checked_out_by" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "checked_in_at" timestamp with time zone DEFAULT now() NOT NULL,
  "checked_out_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "hotel_stay_sessions_restaurant_id_id_unique" UNIQUE ("restaurant_id", "id"),
  CONSTRAINT "fk_hotel_stays_rest_room" FOREIGN KEY ("restaurant_id", "room_id")
    REFERENCES "hotel_rooms"("restaurant_id", "id") ON DELETE RESTRICT,
  CONSTRAINT "hotel_stay_sessions_status_check" CHECK ("status" IN ('active', 'checked_out'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_hotel_stay_active_room"
  ON "hotel_stay_sessions" ("room_id")
  WHERE "status" = 'active';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hotel_stays_restaurant_status"
  ON "hotel_stay_sessions" ("restaurant_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hotel_stays_restaurant_phone_status"
  ON "hotel_stay_sessions" ("restaurant_id", "customer_phone", "status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hotel_stay_activity_logs" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "restaurant_id" integer NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "stay_session_id" integer NOT NULL REFERENCES "hotel_stay_sessions"("id") ON DELETE RESTRICT,
  "room_id" integer NOT NULL REFERENCES "hotel_rooms"("id") ON DELETE RESTRICT,
  "action" text NOT NULL,
  "actor_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hotel_stay_logs_rest_stay"
  ON "hotel_stay_activity_logs" ("restaurant_id", "stay_session_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hotel_stay_logs_room"
  ON "hotel_stay_activity_logs" ("room_id", "created_at");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_audit_log_modification()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are immutable. UPDATE and DELETE operations are prohibited.';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_audit_log_truncate()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are immutable. TRUNCATE operation is prohibited.';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_protect_hotel_stay_activity_logs'
  ) THEN
    CREATE TRIGGER trg_protect_hotel_stay_activity_logs
    BEFORE UPDATE OR DELETE ON "hotel_stay_activity_logs"
    FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_modification();
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'trg_truncate_hotel_stay_activity_logs'
  ) THEN
    CREATE TRIGGER trg_truncate_hotel_stay_activity_logs
    BEFORE TRUNCATE ON "hotel_stay_activity_logs"
    FOR EACH STATEMENT EXECUTE FUNCTION prevent_audit_log_truncate();
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "customer_phone_otp_challenges" (
  "id" uuid PRIMARY KEY NOT NULL,
  "restaurant_id" integer NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "customer_phone" text NOT NULL,
  "room_id" integer REFERENCES "hotel_rooms"("id") ON DELETE SET NULL,
  "purpose" text DEFAULT 'hotel_verification' NOT NULL,
  "otp_hmac" text NOT NULL,
  "otp_pepper_version" integer DEFAULT 1 NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "max_attempts" integer DEFAULT 5 NOT NULL,
  "delivery_status" text DEFAULT 'pending' NOT NULL,
  "failure_code" text,
  "consumed_at" timestamp with time zone,
  "invalidated_at" timestamp with time zone,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chk_cust_otp_delivery_status" CHECK ("delivery_status" IN ('pending', 'delivered', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_cust_otp_rest_phone_created"
  ON "customer_phone_otp_challenges" ("restaurant_id", "customer_phone", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_cust_otp_expires_at"
  ON "customer_phone_otp_challenges" ("expires_at");
--> statement-breakpoint
ALTER TABLE "table_sessions" DROP CONSTRAINT IF EXISTS "table_sessions_session_type_check";
--> statement-breakpoint
ALTER TABLE "table_sessions" ADD CONSTRAINT "table_sessions_session_type_check"
  CHECK ("session_type" IN ('dine_in', 'takeaway', 'room_service'));
--> statement-breakpoint
ALTER TABLE "table_sessions" ADD COLUMN IF NOT EXISTS "hotel_stay_session_id" integer;
--> statement-breakpoint
ALTER TABLE "table_sessions" ADD COLUMN IF NOT EXISTS "hotel_room_id" integer;
--> statement-breakpoint
ALTER TABLE "table_sessions" ADD COLUMN IF NOT EXISTS "hotel_floor_id" integer;
--> statement-breakpoint
ALTER TABLE "table_sessions" ADD COLUMN IF NOT EXISTS "room_number" text;
--> statement-breakpoint
ALTER TABLE "table_sessions" ADD COLUMN IF NOT EXISTS "floor_name" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_table_sessions_hotel_stay"
  ON "table_sessions" ("restaurant_id", "hotel_stay_session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_table_sessions_room_service_stay"
  ON "table_sessions" ("restaurant_id", "hotel_stay_session_id", "status")
  WHERE "session_type" = 'room_service';
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "order_mode" text;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "hotel_stay_session_id" integer;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "hotel_room_id" integer;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "hotel_floor_id" integer;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "room_number" text;
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "floor_name" text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_order_mode_check'
  ) THEN
    ALTER TABLE "orders" ADD CONSTRAINT "orders_order_mode_check"
      CHECK ("order_mode" IS NULL OR "order_mode" IN ('dine_in', 'takeaway', 'room_service'));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_orders_hotel_stay"
  ON "orders" ("restaurant_id", "hotel_stay_session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_orders_order_mode"
  ON "orders" ("restaurant_id", "order_mode");
