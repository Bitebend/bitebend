CREATE TABLE IF NOT EXISTS "messaging_hotel_stay_threads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL REFERENCES "messaging_conversations"("id") ON DELETE cascade,
	"restaurant_id" integer NOT NULL,
	"stay_session_id" integer NOT NULL,
	"room_id" integer NOT NULL,
	"room_number" text NOT NULL,
	"floor_name" text,
	"hotel_name" text NOT NULL,
	"hotel_slug" text,
	"guest_account_id" uuid NOT NULL REFERENCES "messaging_accounts"("id") ON DELETE cascade,
	"pin_status" text DEFAULT 'linked' NOT NULL,
	"pin_version" integer DEFAULT 1 NOT NULL,
	"stay_status" text DEFAULT 'active' NOT NULL,
	"last_event_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_mhs_threads_rest_stay" ON "messaging_hotel_stay_threads" ("restaurant_id", "stay_session_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_mhs_threads_conv" ON "messaging_hotel_stay_threads" ("conversation_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_mhs_threads_guest_account" ON "messaging_hotel_stay_threads" ("guest_account_id");
--> statement-breakpoint
DO $$
BEGIN
  INSERT INTO "messaging_accounts" (
    "id", "username", "username_lower", "display_name", "login_phone_hmac", "identity_status", "account_type"
  ) VALUES (
    '00000000-0000-4000-8000-000000000003',
    'bitebend.hotel_desk',
    'bitebend.hotel_desk',
    'Bitebend Hotel Concierge',
    NULL,
    'active',
    'system_security'
  ) ON CONFLICT ("id") DO NOTHING;

  INSERT INTO "messaging_devices" (
    "id", "account_id", "device_label", "matrix_device_id", "identity_key_ed25519", "identity_key_curve25519", "device_keys_json", "status"
  ) VALUES (
    '00000000-0000-4000-8000-000000000004',
    '00000000-0000-4000-8000-000000000003',
    'Bitebend Hotel Concierge Service',
    'SYSTEM_HOTEL_DESK_V1',
    'system_hotel_desk_ed25519',
    'system_hotel_desk_no_e2ee',
    '{"system":true,"purpose":"hotel_guest_pin_official_chat"}'::jsonb,
    'active'
  ) ON CONFLICT ("id") DO NOTHING;
END $$;
