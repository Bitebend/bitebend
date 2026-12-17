ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_status" text DEFAULT 'not_linked' NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_hash" text;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_pepper_version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_set_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_failed_attempts" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_lockout_level" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_locked_until" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_last_failed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "linked_chat_account_id" text;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_linked_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_reset_requested_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "pin_reset_completed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "hotel_stay_sessions" ADD COLUMN IF NOT EXISTS "last_pin_action_at" timestamp with time zone;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_hotel_stays_pin_status'
  ) THEN
    ALTER TABLE "hotel_stay_sessions"
      ADD CONSTRAINT "chk_hotel_stays_pin_status"
      CHECK ("pin_status" IN (
        'not_linked',
        'invitation_pending',
        'linked',
        'reset_requested',
        'reset_link_sent',
        'reset_pending',
        'reset_completed',
        'reset_link_expired',
        'reset_link_revoked',
        'expired',
        'revoked'
      ));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hotel_stays_rest_status_pin" ON "hotel_stay_sessions" ("restaurant_id", "status", "pin_status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hotel_stays_linked_chat" ON "hotel_stay_sessions" ("linked_chat_account_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "hotel_stay_invitations" (
	"id" serial PRIMARY KEY NOT NULL,
	"restaurant_id" integer NOT NULL REFERENCES "restaurants"("id") ON DELETE cascade,
	"stay_session_id" integer NOT NULL REFERENCES "hotel_stay_sessions"("id") ON DELETE cascade,
	"room_id" integer NOT NULL REFERENCES "hotel_rooms"("id") ON DELETE restrict,
	"invitation_type" text NOT NULL,
	"token_hash" text NOT NULL,
	"customer_phone" text NOT NULL,
	"intended_chat_account_id" text,
	"claimed_by_chat_account_id" text,
	"expected_pin_version" integer,
	"status" text DEFAULT 'pending' NOT NULL,
	"delivery_channel" text NOT NULL,
	"created_by_user_id" integer REFERENCES "users"("id") ON DELETE set null,
	"revoked_by_user_id" integer REFERENCES "users"("id") ON DELETE set null,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fk_hsi_rest_stay" FOREIGN KEY ("restaurant_id", "stay_session_id") REFERENCES "hotel_stay_sessions"("restaurant_id", "id") ON DELETE cascade,
	CONSTRAINT "chk_hsi_type" CHECK ("invitation_type" IN ('activation', 'reset')),
	CONSTRAINT "chk_hsi_status" CHECK ("status" IN ('pending', 'sent', 'consumed', 'expired', 'revoked')),
	CONSTRAINT "chk_hsi_channel" CHECK ("delivery_channel" IN ('whatsapp_share', 'whatsapp_bridge', 'bitebend_messaging'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_hsi_token_hash" ON "hotel_stay_invitations" ("token_hash");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_hsi_one_open_per_stay_type" ON "hotel_stay_invitations" ("stay_session_id", "invitation_type") WHERE "status" IN ('pending', 'sent');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_hsi_rest_stay_type" ON "hotel_stay_invitations" ("restaurant_id", "stay_session_id", "invitation_type", "created_at");
