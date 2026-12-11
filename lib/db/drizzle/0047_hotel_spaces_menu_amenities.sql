-- Migration 0047: Hotel Spaces & QR, Service-Specific Menu Flags, and Complimentary Amenities
-- Additive & idempotent across PostgreSQL and PGlite.

ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "available_for_room_service" boolean NOT NULL DEFAULT true;
--> statement-breakpoint
ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "available_for_dine_in" boolean NOT NULL DEFAULT true;
--> statement-breakpoint
ALTER TABLE "restaurant_tables" ADD COLUMN IF NOT EXISTS "is_active" boolean NOT NULL DEFAULT true;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hotel_complimentary_amenities" (
  "id" serial PRIMARY KEY NOT NULL,
  "restaurant_id" integer NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "description" text,
  "image_url" text,
  "max_quantity" integer NOT NULL DEFAULT 2,
  "is_active" boolean NOT NULL DEFAULT true,
  "display_order" integer NOT NULL DEFAULT 0,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "uq_hca_rest_id" UNIQUE ("restaurant_id", "id"),
  CONSTRAINT "chk_hca_max_quantity" CHECK ("max_quantity" >= 1 AND "max_quantity" <= 20)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hca_rest_active_order" ON "hotel_complimentary_amenities" ("restaurant_id", "is_active", "display_order");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hotel_amenity_requests" (
  "id" serial PRIMARY KEY NOT NULL,
  "restaurant_id" integer NOT NULL REFERENCES "restaurants"("id") ON DELETE CASCADE,
  "hotel_stay_session_id" integer NOT NULL REFERENCES "hotel_stay_sessions"("id") ON DELETE RESTRICT,
  "room_id" integer NOT NULL REFERENCES "hotel_rooms"("id") ON DELETE RESTRICT,
  "floor_id" integer NOT NULL REFERENCES "hotel_floors"("id") ON DELETE RESTRICT,
  "room_number_snapshot" text NOT NULL,
  "floor_name_snapshot" text NOT NULL,
  "customer_name" text NOT NULL,
  "customer_phone" text NOT NULL,
  "amenity_id" integer NOT NULL REFERENCES "hotel_complimentary_amenities"("id") ON DELETE RESTRICT,
  "amenity_name_snapshot" text NOT NULL,
  "quantity" integer NOT NULL DEFAULT 1,
  "status" text NOT NULL DEFAULT 'pending',
  "notes" text,
  "handled_by_staff_id" integer REFERENCES "restaurant_staff"("id") ON DELETE SET NULL,
  "handled_by_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "requested_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "fk_har_rest_stay" FOREIGN KEY ("restaurant_id", "hotel_stay_session_id") REFERENCES "hotel_stay_sessions"("restaurant_id", "id") ON DELETE RESTRICT,
  CONSTRAINT "fk_har_rest_room" FOREIGN KEY ("restaurant_id", "room_id") REFERENCES "hotel_rooms"("restaurant_id", "id") ON DELETE RESTRICT,
  CONSTRAINT "fk_har_rest_floor" FOREIGN KEY ("restaurant_id", "floor_id") REFERENCES "hotel_floors"("restaurant_id", "id") ON DELETE RESTRICT,
  CONSTRAINT "fk_har_rest_amenity" FOREIGN KEY ("restaurant_id", "amenity_id") REFERENCES "hotel_complimentary_amenities"("restaurant_id", "id") ON DELETE RESTRICT,
  CONSTRAINT "chk_har_quantity" CHECK ("quantity" >= 1 AND "quantity" <= 20),
  CONSTRAINT "chk_har_status" CHECK ("status" IN ('pending', 'processing', 'delivered', 'cancelled'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_har_rest_status_req" ON "hotel_amenity_requests" ("restaurant_id", "status", "requested_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_har_rest_stay_req" ON "hotel_amenity_requests" ("restaurant_id", "hotel_stay_session_id", "requested_at");
