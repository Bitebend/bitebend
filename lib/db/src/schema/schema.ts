import {
  bigserial,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// ── Admin Sensitive Auth (migration 0024) ─────────────────────────────────────
// Stores the Sensitive Action Password hash for each super_admin.
// Completely independent of the login password (users.password_hash).
// One row per admin; ON DELETE CASCADE cleans up when the user is deleted.
export const adminSensitiveAuth = pgTable("admin_sensitive_auth", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  passwordHash: text("password_hash").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// ── Rate-limit windows (migration 0023) ───────────────────────────────────────
// Backing store for the PostgreSQL-backed per-IP fixed-window rate limiter.
// See artifacts/api-server/src/lib/rateLimiter.ts for usage.
export const rateLimitWindows = pgTable("rate_limit_windows", {
  key: text("key").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  count: integer("count").notNull().default(1),
}, (t) => [
  index("idx_rate_limit_windows_expires").on(t.expiresAt),
]);

export const subscriptionPlans = pgTable("subscription_plans", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  price: doublePrecision("price").notNull().default(0),
  customerLimit: integer("customer_limit").notNull().default(0),
  description: text("description"),
  isActive: boolean("is_active").notNull().default(true),
  displayOrder: integer("display_order").notNull().default(0),
  validityType: text("validity_type", { enum: ["days", "months"] }).notNull().default("days"),
  validityValue: integer("validity_value").notNull().default(30),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const users = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    name: text("name").notNull(),
    role: text("role", { enum: ["super_admin", "owner", "partner"] })
      .notNull()
      .default("owner"),
    restaurantId: integer("restaurant_id"),
    tempPassword: text("temp_password"),
    registrationPhone: text("registration_phone"),
    registrationPhoneNorm: text("registration_phone_norm"),
    registrationPhoneSource: text("registration_phone_source", {
      enum: ["registration", "legacy_restaurant_phone", "admin_rebind"],
    }),
    registrationPhoneVerified: boolean("registration_phone_verified").notNull().default(false),
    registrationPhoneCapturedAt: timestamp("registration_phone_captured_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    check(
      "chk_users_registration_phone_source",
      sql`${t.registrationPhoneSource} IS NULL OR ${t.registrationPhoneSource} IN ('registration', 'legacy_restaurant_phone', 'admin_rebind')`,
    ),
    index("idx_users_registration_phone_norm").on(t.registrationPhoneNorm),
  ],
);

export const restaurants = pgTable("restaurants", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  description: text("description"),
  cuisineType: text("cuisine_type").notNull(),
  logoUrl: text("logo_url"),
  address: text("address"),
  locality: text("locality"),
  city: text("city").notNull(),
  state: text("state"),
  district: text("district"),
  latitude: doublePrecision("latitude"),
  longitude: doublePrecision("longitude"),
  phone: text("phone").notNull(),
  email: text("email").notNull(),
  ownerId: integer("owner_id"),
  partnerId: integer("partner_id").references(() => partners.id, { onDelete: "set null" }),
  qrStandsCount: integer("qr_stands_count").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
  upiId: text("upi_id"),
  upiName: text("upi_name"),
  personalUpiEnabled: boolean("personal_upi_enabled").notNull().default(false),
  upiVerified: boolean("upi_verified").notNull().default(false),
  verifiedAt: timestamp("verified_at"),
  qrImageData: text("qr_image_data"),
  qrDecodedPayload: text("qr_decoded_payload"),
  qrMerchantName: text("qr_merchant_name"),
  qrExtractedUpiId: text("qr_extracted_upi_id"),
  paymentQrEnabled: boolean("payment_qr_enabled").notNull().default(false),
  whatsappNumber: text("whatsapp_number"),
  taxPercent: integer("tax_percent").notNull().default(5),
  seatingLabel: text("seating_label"),
  /** @deprecated — Restaurant Razorpay removed. Columns retained for historical data only. Do not write new values. */
  razorpayKeyId: text("razorpay_key_id"),
  /** @deprecated — see razorpayKeyId */
  razorpayKeySecret: text("razorpay_key_secret"),
  /** @deprecated — see razorpayKeyId */
  razorpayWebhookSecret: text("razorpay_webhook_secret"),
  approvalStatus: text("approval_status", { enum: ["pending", "approved", "rejected"] }).notNull().default("approved"),
  approvalNote: text("approval_note"),
  subscriptionPlan: text("subscription_plan", { enum: ["free", "basic", "premium"] }).notNull().default("free"),
  subscriptionFee: doublePrecision("subscription_fee").notNull().default(0),
  subscriptionExpiresAt: timestamp("subscription_expires_at"),
  planId: integer("plan_id").references(() => subscriptionPlans.id),
  customersUsed: integer("customers_used").notNull().default(0),
  customerLimit: integer("customer_limit").notNull().default(0),
  subscriptionStatus: text("subscription_status", { enum: ["active", "exhausted", "suspended", "expired"] }).notNull().default("active"),
  subscriptionStartedAt: timestamp("subscription_started_at"),
  termsAccepted: boolean("terms_accepted").notNull().default(false),
  privacyAccepted: boolean("privacy_accepted").notNull().default(false),
  acceptedAt: timestamp("accepted_at"),
  whatsappStatus: text("whatsapp_status").notNull().default("disconnected"),
  whatsappPhone: text("whatsapp_phone"),
  chefDashboardEnabled: boolean("chef_dashboard_enabled").notNull().default(false),
  businessType: text("business_type", { enum: ["restaurant", "hotel"] })
    .notNull()
    .default("restaurant"),
  hotelOrderHandlingMode: text("hotel_order_handling_mode", {
    enum: ["combined", "separate"],
  })
    .notNull()
    .default("combined"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  check(
    "restaurants_business_type_check",
    sql`${t.businessType} IN ('restaurant', 'hotel')`,
  ),
  check(
    "restaurants_hotel_order_handling_mode_check",
    sql`${t.hotelOrderHandlingMode} IN ('combined', 'separate')`,
  ),
]);

export const subscriptionTransactions = pgTable("subscription_transactions", {
  id: serial("id").primaryKey(),
  restaurantId: integer("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
  planId: integer("plan_id").notNull().references(() => subscriptionPlans.id),
  amount: doublePrecision("amount").notNull(),
  originalAmount: doublePrecision("original_amount"),
  discountAmount: doublePrecision("discount_amount").notNull().default(0),
  discountReason: text("discount_reason"),
  paymentMethod: text("payment_method").notNull().default("razorpay"),
  razorpayOrderId: text("razorpay_order_id"),
  razorpayPaymentId: text("razorpay_payment_id"),
  status: text("status", { enum: ["pending", "paid", "failed"] }).notNull().default("pending"),
  customersAdded: integer("customers_added").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const notifications = pgTable("notifications", {
  id: serial("id").primaryKey(),
  restaurantId: integer("restaurant_id").references(() => restaurants.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  message: text("message").notNull(),
  type: text("type", { enum: ["info", "warning", "success", "error"] }).notNull().default("info"),
  isRead: boolean("is_read").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const menuCategories = pgTable("menu_categories", {
  id: serial("id").primaryKey(),
  restaurantId: integer("restaurant_id")
    .notNull()
    .references(() => restaurants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  displayOrder: integer("display_order").notNull().default(0),
  isActive: boolean("is_active").notNull().default(true),
});

export const menuItems = pgTable("menu_items", {
  id: serial("id").primaryKey(),
  restaurantId: integer("restaurant_id")
    .notNull()
    .references(() => restaurants.id, { onDelete: "cascade" }),
  categoryId: integer("category_id")
    .notNull()
    .references(() => menuCategories.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description"),
  price: doublePrecision("price").notNull(),
  imageUrl: text("image_url"),
  isAvailable: boolean("is_available").notNull().default(true),
  isVeg: boolean("is_veg").notNull().default(true),
  displayOrder: integer("display_order").notNull().default(0),
  availableForRoomService: boolean("available_for_room_service").notNull().default(true),
  availableForDineIn: boolean("available_for_dine_in").notNull().default(true),
});

export const restaurantTables = pgTable("restaurant_tables", {
  id: serial("id").primaryKey(),
  restaurantId: integer("restaurant_id")
    .notNull()
    .references(() => restaurants.id, { onDelete: "cascade" }),
  tableNumber: text("table_number").notNull(),
  area: text("area"),
  qrCodeUrl: text("qr_code_url"),
  isOccupied: boolean("is_occupied").notNull().default(false),
  isActive: boolean("is_active").notNull().default(true),
});

export const restaurantStaff = pgTable(
  "restaurant_staff",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    phone: text("phone"),
    role: text("role", { enum: ["waiter", "chef"] }).notNull(),
    pinHash: text("pin_hash"),
    connectionPinDigest: text("connection_pin_digest"),
    connectionPinExpiresAt: timestamp("connection_pin_expires_at", { withTimezone: true }),
    connectionPinCreatedAt: timestamp("connection_pin_created_at", { withTimezone: true }),
    tokenVersion: integer("token_version").notNull().default(1),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    unique("restaurant_staff_restaurant_id_unique").on(t.restaurantId, t.id),
    index("idx_restaurant_staff_restaurant").on(t.restaurantId),
    index("idx_restaurant_staff_role").on(t.role),
    index("idx_restaurant_staff_is_active").on(t.isActive),
    index("idx_restaurant_staff_pin_digest").on(t.connectionPinDigest),
  ],
);

export const tableSessions = pgTable(
  "table_sessions",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    /** Null for takeaway sessions (no physical table) */
    tableNumber: text("table_number"),
    status: text("status", {
      enum: ["active", "awaiting_payment", "awaiting_verification", "paid", "closed"],
    })
      .notNull()
      .default("active"),
    /** Discriminator: 'dine_in' (default) | 'takeaway' | 'room_service' */
    sessionType: text("session_type", { enum: ["dine_in", "takeaway", "room_service"] })
      .notNull()
      .default("dine_in"),
    /**
     * Normalized phone for session ownership (e.g. "919876543210").
     * Always stored for all session types (dine_in + takeaway + room_service).
     * Used for:
     *  - Phone-first session reuse across tables (Rule 1)
     *  - Table ownership conflict detection (Rule 3)
     *  - Bill-lock guard (Rule 4)
     *  - WhatsApp screenshot matching unambiguity
     */
    customerPhone: text("customer_phone"),
    assignedWaiterId: integer("assigned_waiter_id"),
    /** Optional hotel linkage (set for room_service or stay-linked hotel dine_in sessions) */
    hotelStaySessionId: integer("hotel_stay_session_id"),
    hotelRoomId: integer("hotel_room_id"),
    hotelFloorId: integer("hotel_floor_id"),
    roomNumber: text("room_number"),
    floorName: text("floor_name"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    unique("table_sessions_restaurant_id_id_unique").on(t.restaurantId, t.id),
    unique("uq_table_sessions_id_rest_stay").on(t.id, t.restaurantId, t.hotelStaySessionId),
    index("idx_table_sessions_restaurant_id").on(t.restaurantId),
    index("idx_table_sessions_status").on(t.status),
    index("idx_table_sessions_restaurant_status").on(t.restaurantId, t.status),
    index("idx_table_sessions_assigned_waiter").on(t.restaurantId, t.assignedWaiterId),
    index("idx_table_sessions_hotel_stay").on(t.restaurantId, t.hotelStaySessionId),
    // Partial index: fast dine-in session lookup by phone (Rule 1 & Rule 3)
    index("idx_table_sessions_dine_in_phone").on(t.restaurantId, t.customerPhone, t.status).where(sql`${t.sessionType} = 'dine_in'`),
    // Partial index: fast takeaway session lookup by phone
    index("idx_table_sessions_takeaway_phone").on(t.restaurantId, t.customerPhone, t.status).where(sql`${t.sessionType} = 'takeaway'`),
    // Partial index: fast room_service session lookup by hotel stay
    index("idx_table_sessions_room_service_stay").on(t.restaurantId, t.hotelStaySessionId, t.status).where(sql`${t.sessionType} = 'room_service'`),
    foreignKey({
      columns: [t.restaurantId, t.assignedWaiterId],
      foreignColumns: [restaurantStaff.restaurantId, restaurantStaff.id],
      name: "fk_table_sessions_staff",
    }).onDelete("restrict"),
    check(
      "table_sessions_status_check",
      sql`${t.status} IN ('active','awaiting_payment','awaiting_verification','paid','closed')`,
    ),
    check(
      "table_sessions_session_type_check",
      sql`${t.sessionType} IN ('dine_in','takeaway','room_service')`,
    ),
    check(
      "chk_table_sessions_type_stay",
      sql`(${t.sessionType} = 'room_service' AND ${t.hotelStaySessionId} IS NOT NULL) OR (${t.sessionType} = 'takeaway' AND ${t.hotelStaySessionId} IS NULL) OR (${t.sessionType} = 'dine_in')`,
    ),
  ],
);

export const orders = pgTable(
  "orders",
  {
  id: serial("id").primaryKey(),
  restaurantId: integer("restaurant_id")
    .notNull()
    .references(() => restaurants.id),
  tableId: integer("table_id"),
  tableNumber: text("table_number"),
  sessionId: integer("session_id").references(() => tableSessions.id, { onDelete: "set null" }),
  assignedWaiterId: integer("assigned_waiter_id"),
  assignmentSource: text("assignment_source", { enum: ["inherited", "manual_override"] }),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone").notNull(),
  customerPhoneDigits: text("customer_phone_digits"),
  status: text("status", {
    enum: [
      "ordered",
      "pending_payment",
      "awaiting_confirmation",
      "pending",
      "confirmed",
      "preparing",
      "ready",
      "completed",
      "cancelled",
      "payment_failed",
    ],
  })
    .notNull()
    .default("ordered"),
  subtotal: doublePrecision("subtotal").notNull(),
  tax: doublePrecision("tax").notNull().default(0),
  total: doublePrecision("total").notNull(),
  paymentStatus: text("payment_status", { enum: ["unpaid", "paid", "manual_review", "awaiting_verification"] })
    .notNull()
    .default("unpaid"),
  paymentMethod: text("payment_method"),
  notes: text("notes"),
  paymentScreenshotUrl: text("payment_screenshot_url"),
  paymentOcrData: text("payment_ocr_data"),
  paymentVerificationStatus: text("payment_verification_status"),
  /** Audit trail: how payment was confirmed — ocr_ai | manual_staff | cash | legacy */
  verificationMethod: text("verification_method"),
  /** Audit trail: owner user ID who manually confirmed payment */
  verifiedBy: integer("verified_by"),
  /** Audit trail: timestamp of payment confirmation */
  verifiedAt: timestamp("verified_at"),
  razorpayOrderId: text("razorpay_order_id"),
  razorpayPaymentId: text("razorpay_payment_id"),
  paidAt: timestamp("paid_at"),
  /** Additive hotel / order-mode attribution (nullable for legacy restaurant orders) */
  orderMode: text("order_mode", { enum: ["dine_in", "takeaway", "room_service"] }),
  hotelStaySessionId: integer("hotel_stay_session_id"),
  hotelRoomId: integer("hotel_room_id"),
  hotelFloorId: integer("hotel_floor_id"),
  roomNumber: text("room_number"),
  floorName: text("floor_name"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    unique("orders_restaurant_id_id_unique").on(t.restaurantId, t.id),
    unique("uq_orders_composite_stay").on(t.id, t.restaurantId, t.sessionId, t.hotelStaySessionId),
    index("idx_orders_session_id").on(t.sessionId),
    index("idx_orders_assigned_waiter").on(t.restaurantId, t.assignedWaiterId),
    index("idx_orders_hotel_stay").on(t.restaurantId, t.hotelStaySessionId),
    index("idx_orders_order_mode").on(t.restaurantId, t.orderMode),
    index("idx_orders_rest_phone_digits_created").on(t.restaurantId, t.customerPhoneDigits, t.createdAt),
    foreignKey({
      columns: [t.restaurantId, t.assignedWaiterId],
      foreignColumns: [restaurantStaff.restaurantId, restaurantStaff.id],
      name: "fk_orders_staff",
    }).onDelete("restrict"),
    check(
      "orders_order_mode_check",
      sql`${t.orderMode} IS NULL OR ${t.orderMode} IN ('dine_in', 'takeaway', 'room_service')`,
    ),
    check(
      "chk_orders_mode_stay",
      sql`(${t.orderMode} = 'room_service' AND ${t.hotelStaySessionId} IS NOT NULL) OR (${t.orderMode} = 'takeaway' AND ${t.hotelStaySessionId} IS NULL) OR (${t.orderMode} IS NULL OR ${t.orderMode} = 'dine_in')`,
    ),
  ],
);

export const sessionActivityLogs = pgTable(
  "session_activity_logs",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    sessionId: integer("session_id")
      .notNull()
      .references(() => tableSessions.id, { onDelete: "restrict" }),
    action: text("action").notNull(),
    actorType: text("actor_type", { enum: ["owner", "admin", "waiter", "chef", "system"] }).notNull(),
    userActorId: integer("user_actor_id").references(() => users.id, { onDelete: "restrict" }),
    staffActorId: integer("staff_actor_id"),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_session_activity_session").on(t.sessionId),
    index("idx_session_activity_restaurant").on(t.restaurantId),
    index("idx_session_activity_created_at").on(t.createdAt),
    foreignKey({
      columns: [t.restaurantId, t.sessionId],
      foreignColumns: [tableSessions.restaurantId, tableSessions.id],
      name: "fk_session_activity_table_sessions",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.restaurantId, t.staffActorId],
      foreignColumns: [restaurantStaff.restaurantId, restaurantStaff.id],
      name: "fk_session_activity_restaurant_staff",
    }).onDelete("restrict"),
    check(
      "session_activity_actor_check",
      sql`(${t.userActorId} IS NOT NULL AND ${t.staffActorId} IS NULL) OR (${t.userActorId} IS NULL AND ${t.staffActorId} IS NOT NULL) OR (${t.userActorId} IS NULL AND ${t.staffActorId} IS NULL AND ${t.actorType} = 'system')`,
    ),
  ],
);

export const orderActivityLogs = pgTable(
  "order_activity_logs",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    sessionId: integer("session_id").references(() => tableSessions.id, { onDelete: "restrict" }),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "restrict" }),
    action: text("action").notNull(),
    previousStatus: text("previous_status"),
    newStatus: text("new_status"),
    actorType: text("actor_type", { enum: ["owner", "admin", "waiter", "chef", "system"] }).notNull(),
    userActorId: integer("user_actor_id").references(() => users.id, { onDelete: "restrict" }),
    staffActorId: integer("staff_actor_id"),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_order_activity_order").on(t.orderId),
    index("idx_order_activity_restaurant").on(t.restaurantId),
    index("idx_order_activity_session").on(t.sessionId),
    index("idx_order_activity_created_at").on(t.createdAt),
    foreignKey({
      columns: [t.restaurantId, t.orderId],
      foreignColumns: [orders.restaurantId, orders.id],
      name: "fk_order_activity_orders",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.restaurantId, t.staffActorId],
      foreignColumns: [restaurantStaff.restaurantId, restaurantStaff.id],
      name: "fk_order_activity_restaurant_staff",
    }).onDelete("restrict"),
    check(
      "order_activity_actor_check",
      sql`(${t.userActorId} IS NOT NULL AND ${t.staffActorId} IS NULL) OR (${t.userActorId} IS NULL AND ${t.staffActorId} IS NOT NULL) OR (${t.userActorId} IS NULL AND ${t.staffActorId} IS NULL AND ${t.actorType} = 'system')`,
    ),
  ],
);

export const platformSettings = pgTable("platform_settings", {
  key: text("key").primaryKey(),
  value: text("value"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const orderItems = pgTable("order_items", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id")
    .notNull()
    .references(() => orders.id, { onDelete: "cascade" }),
  menuItemId: integer("menu_item_id")
    .references(() => menuItems.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  quantity: integer("quantity").notNull(),
  unitPrice: doublePrecision("unit_price").notNull(),
  isVeg: boolean("is_veg").notNull().default(true),
  notes: text("notes"),
});

export const adminPasswordResetTokens = pgTable("admin_password_reset_tokens", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const ownerPasswordResetTokens = pgTable("owner_password_reset_tokens", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const imageBlobs = pgTable("image_blobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  data: text("data").notNull(),
  contentType: text("content_type").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const billLinks = pgTable("bill_links", {
  id: uuid("id").primaryKey(),
  orderId: integer("order_id")
    .notNull()
    .references(() => orders.id, { onDelete: "cascade" }),
  imageBlobId: uuid("image_blob_id")
    .notNull()
    .references(() => imageBlobs.id, { onDelete: "cascade" }),
  hmacSignature: text("hmac_signature").notNull(),
  shortId: text("short_id").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  openedAt: timestamp("opened_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const sessionBills = pgTable(
  "session_bills",
  {
    id: serial("id").primaryKey(),
    sessionId: integer("session_id")
      .notNull()
      .references(() => tableSessions.id, { onDelete: "cascade" }),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    billNumber: text("bill_number").notNull().unique(),
    subtotal: doublePrecision("subtotal").notNull(),
    tax: doublePrecision("tax").notNull().default(0),
    total: doublePrecision("total").notNull(),
    status: text("status", {
      enum: ["generated", "sent", "awaiting_verification", "paid", "cancelled"],
    })
      .notNull()
      .default("generated"),
    /** Deterministic screenshot matching: phone stored at send-time */
    customerPhone: text("customer_phone"),
    /** When bill was delivered via WhatsApp */
    sentAt: timestamp("sent_at"),
    /** Payment proof screenshot (base64 data URL) — owned by session bill, not orders */
    screenshotUrl: text("screenshot_url"),
    /** When the screenshot arrived from the customer */
    screenshotReceivedAt: timestamp("screenshot_received_at"),
    /** When staff approved or rejected */
    verifiedAt: timestamp("verified_at"),
    /** User ID of staff who approved/rejected */
    verifiedBy: integer("verified_by").references(() => users.id, { onDelete: "set null" }),
    /** When the bill was last resent (null if never resent) */
    resentAt: timestamp("resent_at"),
    /** How many times the bill was resent (0 = never resent, first send is not counted) */
    resentCount: integer("resent_count").notNull().default(0),
    /** WhatsApp sender phone — stored at screenshot receipt; may differ from customer_phone */
    senderPhone: text("sender_phone"),
    /** True when the screenshot was sent from a different phone than customer_phone */
    phoneMismatch: boolean("phone_mismatch").notNull().default(false),
    /**
     * WhatsApp-server-assigned JID for this conversation, captured from
     * sentMsg.id.remote._serialized when the bill is sent.
     *
     * This is identical to msg.from on every subsequent inbound message in the
     * same conversation, regardless of whether the customer's device uses the
     * standard @c.us JID or a multi-device @lid JID.  Storing it enables
     * Priority 0 (deterministic) matching in the screenshot webhook without
     * relying on the number of concurrent pending bills.
     *
     * NULL for bills sent before migration 0027 — those fall through to the
     * existing phone-match and LID-fallback strategies unchanged.
     */
    chatJid: text("chat_jid"),
    hotelStaySessionId: integer("hotel_stay_session_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    unique("uq_session_bills_composite_stay").on(t.id, t.restaurantId, t.sessionId, t.hotelStaySessionId),
    uniqueIndex("uq_session_bills_one_active_per_session")
      .on(t.sessionId)
      .where(sql`${t.status} <> 'cancelled'`),
    index("idx_session_bills_session_id").on(t.sessionId),
    index("idx_session_bills_restaurant_id").on(t.restaurantId),
    index("idx_session_bills_chat_jid").on(t.restaurantId, t.chatJid),
    index("idx_session_bills_hotel_stay").on(t.restaurantId, t.hotelStaySessionId),
    check(
      "session_bills_status_check",
      sql`${t.status} IN ('generated','sent','awaiting_verification','paid','cancelled')`,
    ),
  ],
);

// ── Payment Screenshot Inbox (migration 0028) ─────────────────────────────────
// Captures every incoming WhatsApp payment screenshot BEFORE matching runs.
// Ensures no screenshot is silently discarded when the automatic matching
// engine fails (wrong phone, @lid sender, ambiguous candidates, etc.).
// After matching, the row is updated with match_status + matched IDs.
// screenshot_data is nullable so the 30-day cleanup job can null it out
// (same policy as orders.payment_screenshot_url) while keeping audit metadata.
export const paymentScreenshotInbox = pgTable(
  "payment_screenshot_inbox",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id").notNull().references(() => restaurants.id, { onDelete: "cascade" }),
    receivedAt: timestamp("received_at").notNull(),
    senderJid: text("sender_jid"),
    senderPhone: text("sender_phone"),
    screenshotData: text("screenshot_data"),
    source: text("source").notNull().default("whatsapp"),
    matchStatus: text("match_status", { enum: ["matched", "unmatched", "ambiguous"] }).notNull().default("unmatched"),
    matchedSessionId: integer("matched_session_id").references(() => tableSessions.id, { onDelete: "set null" }),
    matchedBillId: integer("matched_bill_id").references(() => sessionBills.id, { onDelete: "set null" }),
    matchingStrategy: text("matching_strategy"),
    imageHash: text("image_hash"),
    isDuplicate: boolean("is_duplicate").notNull().default(false),
    duplicateOfId: integer("duplicate_of_id"),
    archivedAt: timestamp("archived_at"),
    attachedAt: timestamp("attached_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_psi_restaurant_status").on(t.restaurantId, t.matchStatus),
    index("idx_psi_restaurant_received").on(t.restaurantId, t.receivedAt),
    index("idx_psi_restaurant_archived").on(t.restaurantId, t.archivedAt),
    index("idx_psi_restaurant_attached").on(t.restaurantId, t.attachedAt),
    index("idx_psi_image_hash").on(t.restaurantId, t.imageHash),
    check(
      "psi_match_status_check",
      sql`${t.matchStatus} IN ('matched','unmatched','ambiguous')`,
    ),
  ],
);

// ── Visitor Analytics (migration 0029) ────────────────────────────────────────
// Platform-level visitor tracking for Bitebend pages (initially /login).
export const visitorSessions = pgTable(
  "visitor_sessions",
  {
    id: serial("id").primaryKey(),
    visitorId: text("visitor_id").notNull(),
    sessionId: text("session_id").notNull(),
    firstVisit: timestamp("first_visit").defaultNow().notNull(),
    lastVisit: timestamp("last_visit").defaultNow().notNull(),
    visitCount: integer("visit_count").notNull().default(1),
    isNew: boolean("is_new").notNull().default(true),
    isBot: boolean("is_bot").notNull().default(false),
    country: text("country"),
    state: text("state"),
    city: text("city"),
    browser: text("browser"),
    os: text("os"),
    device: text("device"),
    language: text("language"),
    timezone: text("timezone"),
    hashedIp: text("hashed_ip"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_vs_visitor_id").on(t.visitorId),
    index("idx_vs_last_visit").on(t.lastVisit),
    index("idx_vs_is_new").on(t.isNew),
  ],
);

export const pageViews = pgTable(
  "page_views",
  {
    id: serial("id").primaryKey(),
    visitorSessionId: integer("visitor_session_id").notNull().references(() => visitorSessions.id, { onDelete: "cascade" }),
    page: text("page").notNull(),
    referrer: text("referrer"),
    utmSource: text("utm_source"),
    utmMedium: text("utm_medium"),
    utmCampaign: text("utm_campaign"),
    utmContent: text("utm_content"),
    screenWidth: integer("screen_width"),
    screenHeight: integer("screen_height"),
    userAgent: text("user_agent"),
    isBot: boolean("is_bot").notNull().default(false),
    durationSeconds: integer("duration_seconds"),
    referrerDomain: text("referrer_domain"),
    trafficSource: text("traffic_source"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_pv_visitor_session_id").on(t.visitorSessionId),
    index("idx_pv_created_at").on(t.createdAt),
    index("idx_pv_utm_source").on(t.utmSource),
    index("idx_pv_utm_campaign").on(t.utmCampaign),
    index("idx_pv_page").on(t.page),
  ],
);

export const analyticsEvents = pgTable(
  "analytics_events",
  {
    id: serial("id").primaryKey(),
    visitorSessionId: integer("visitor_session_id").references(() => visitorSessions.id, { onDelete: "set null" }),
    sessionId: text("session_id").notNull(),
    eventName: text("event_name").notNull(),
    page: text("page"),
    properties: jsonb("properties"),
    isBot: boolean("is_bot").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_ae_event_name").on(t.eventName),
    index("idx_ae_session_id").on(t.sessionId),
    index("idx_ae_created_at").on(t.createdAt),
    index("idx_ae_visitor_session").on(t.visitorSessionId),
  ],
);
export const resources = pgTable("resources", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  description: text("description"),
  type: text("type", { enum: ["video", "pdf", "link", "plan", "faq"] }).notNull(),
  category: text("category"),
  thumbnail: text("thumbnail"),
  url: text("url"),
  fileUrl: text("file_url"),
  tags: text("tags").array().notNull().default([]),
  featured: boolean("featured").notNull().default(false),
  displayOrder: integer("display_order").notNull().default(0),
  status: text("status", { enum: ["draft", "active", "archived"] }).notNull().default("draft"),
  approvalStatus: text("approval_status", { enum: ["pending", "approved", "rejected"] }).notNull().default("pending"),
  visibleTo: text("visible_to", { enum: ["public", "restaurant", "admin", "all"] }).notNull().default("all"),
  createdBy: integer("created_by").references(() => users.id, { onDelete: "set null" }),
  approvedBy: integer("approved_by").references(() => users.id, { onDelete: "set null" }),
  publishAt: timestamp("publish_at"),
  expireAt: timestamp("expire_at"),
  duration: text("duration"),
  videoSource: text("video_source", { enum: ["youtube", "external", "self-hosted"] }),
  sizeLabel: text("size_label"),
  planName: text("plan_name"),
  planPrice: text("plan_price"),
  planPeriod: text("plan_period"),
  planFeatures: text("plan_features").array().default([]),
  planHighlight: boolean("plan_highlight").default(false),
  planBadge: text("plan_badge"),
  planCta: text("plan_cta", { enum: ["trial", "contact"] }),
  iconName: text("icon_name"),
  iconColor: text("icon_color"),
  question: text("question"),
  answer: text("answer"),
  updatedBy: integer("updated_by").references(() => users.id, { onDelete: "set null" }),
  reviewNotes: text("review_notes"),
  rejectionReason: text("rejection_reason"),
  deletedAt: timestamp("deleted_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ── Partner System (migration 0031, 0032, 0033) ──────────────────────────────
export const partners = pgTable("partners", {
  id: serial("id").primaryKey(),
  userId: integer("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  phone: text("phone").notNull(),
  state: text("state"),
  city: text("city"),
  referralCode: text("referral_code").unique(), // nullable for pending applicants until approved
  commissionPercentage: doublePrecision("commission_percentage").notNull().default(10.0),
  status: text("status", { enum: ["pending", "active", "suspended", "rejected"] }).notNull().default("pending"),
  payoutDetails: jsonb("payout_details"), // e.g. { upiId, accountName, accountNumber, ifsc, bankName }
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const partnerCommissions = pgTable(
  "partner_commissions",
  {
    id: serial("id").primaryKey(),
    partnerId: integer("partner_id")
      .notNull()
      .references(() => partners.id, { onDelete: "cascade" }),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    subscriptionTransactionId: integer("subscription_transaction_id")
      .notNull()
      .unique()
      .references(() => subscriptionTransactions.id, { onDelete: "cascade" }),
    transactionAmount: doublePrecision("transaction_amount").notNull(),
    commissionRate: doublePrecision("commission_rate").notNull(), // Snapshot percentage at time of transaction
    commissionAmount: doublePrecision("commission_amount").notNull(),
    currency: text("currency").notNull().default("INR"),
    status: text("status", { enum: ["pending", "approved", "paid", "cancelled"] })
      .notNull()
      .default("pending"),
    payoutReference: text("payout_reference"),
    paidAt: timestamp("paid_at"),
    notes: text("notes"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_partner_commissions_partner_id").on(t.partnerId),
    index("idx_partner_commissions_restaurant_id").on(t.restaurantId),
  ],
);

export const partnerAuditLogs = pgTable("partner_audit_logs", {
  id: serial("id").primaryKey(),
  partnerId: integer("partner_id").references(() => partners.id, { onDelete: "set null" }),
  restaurantId: integer("restaurant_id").references(() => restaurants.id, { onDelete: "set null" }),
  action: text("action").notNull(),
  performedBy: integer("performed_by")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  details: jsonb("details"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const restaurantHardwareOrders = pgTable(
  "restaurant_hardware_orders",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    partnerId: integer("partner_id").references(() => partners.id, { onDelete: "set null" }),
    standQuantity: integer("stand_quantity").notNull(),
    unitPrice: doublePrecision("unit_price").notNull(),
    totalAmount: doublePrecision("total_amount").notNull(),
    collectionStatus: text("collection_status", {
      enum: ["pending", "collected", "waived", "not_applicable"],
    })
      .notNull()
      .default("pending"),
    collectedAt: timestamp("collected_at"),
    collectedByPartnerId: integer("collected_by_partner_id").references(() => partners.id, {
      onDelete: "set null",
    }),
    waivedAt: timestamp("waived_at"),
    waivedByUserId: integer("waived_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    waiveReason: text("waive_reason"),
    notes: text("notes"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("idx_hardware_orders_restaurant").on(t.restaurantId),
    index("idx_hardware_orders_partner").on(t.partnerId),
    index("idx_hardware_orders_status").on(t.collectionStatus),
  ],
);

// ── Minimal QR-to-Messaging Handoff Bridge (migration 0040) ───────────────────
// Stores only hashed, short-lived (20 min), single-use QR order handoff tokens
// and S2S replay nonces. All Messaging identity, E2EE, and chat tables live in
// the isolated bitebend_chat database owned by @workspace/chat-api.
export const messagingHandoffTokens = pgTable(
  "messaging_handoff_tokens",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    browserBindHash: text("browser_bind_hash").notNull(),
    orderId: integer("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    customerName: text("customer_name").notNull(),
    customerPhone: text("customer_phone").notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_msg_handoff_browser_bind").on(t.browserBindHash),
    index("idx_msg_handoff_expires_at").on(t.expiresAt),
    index("idx_msg_handoff_order_id").on(t.orderId),
  ],
);

export const internalRequestNonces = pgTable(
  "internal_request_nonces",
  {
    nonceHash: text("nonce_hash").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_internal_nonces_expires_at").on(t.expiresAt),
  ],
);

// ── Profile 4-Digit PIN & Messaging OTP Recovery (migration 0041) ─────────────
export const restaurantProfilePins = pgTable(
  "restaurant_profile_pins",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .unique()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    ownerUserId: integer("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pinHash: text("pin_hash"),
    pepperVersion: integer("pepper_version").notNull().default(1),
    pinVersion: integer("pin_version").notNull().default(1),
    failedAttempts: integer("failed_attempts").notNull().default(0),
    lockoutLevel: integer("lockout_level").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    lastFailedAt: timestamp("last_failed_at", { withTimezone: true }),
    pinSetAt: timestamp("pin_set_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_restaurant_profile_pins_owner").on(t.ownerUserId),
    check(
      "chk_restaurant_profile_pins_tombstone_consistency",
      sql`(${t.pinHash} IS NULL AND ${t.pinSetAt} IS NULL AND ${t.failedAttempts} = 0 AND ${t.lockoutLevel} = 0 AND ${t.lockedUntil} IS NULL AND ${t.lastFailedAt} IS NULL) OR (${t.pinHash} IS NOT NULL AND ${t.pinSetAt} IS NOT NULL AND length(btrim(${t.pinHash})) > 0)`,
    ),
    check(
      "chk_restaurant_profile_pins_versions_positive",
      sql`${t.pinVersion} >= 1 AND ${t.pepperVersion} >= 1`,
    ),
    check(
      "chk_restaurant_profile_pins_counters_non_negative",
      sql`${t.failedAttempts} >= 0 AND ${t.lockoutLevel} >= 0`,
    ),
  ],
);

export const profilePinOtpChallenges = pgTable(
  "profile_pin_otp_challenges",
  {
    id: uuid("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    ownerUserId: integer("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    otpHmac: text("otp_hmac").notNull(),
    otpPepperVersion: integer("otp_pepper_version").notNull().default(1),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    deliveryStatus: text("delivery_status", {
      enum: ["pending", "uncertain", "delivered", "failed", "cancelled"],
    })
      .notNull()
      .default("pending"),
    failureCode: text("failure_code"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    chatCommittedAt: timestamp("chat_committed_at", { withTimezone: true }),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    invalidationReason: text("invalidation_reason"),
    cancelSyncStatus: text("cancel_sync_status", {
      enum: [
        "not_required",
        "pending",
        "confirmed_cancelled",
        "confirmed_failed",
        "confirmed_already_delivered",
      ],
    })
      .notNull()
      .default("not_required"),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check(
      "chk_otp_challenges_delivery_status",
      sql`${t.deliveryStatus} IN ('pending', 'uncertain', 'delivered', 'failed', 'cancelled')`,
    ),
    check(
      "chk_otp_challenges_cancel_sync_status",
      sql`${t.cancelSyncStatus} IN ('not_required', 'pending', 'confirmed_cancelled', 'confirmed_failed', 'confirmed_already_delivered')`,
    ),
    index("idx_otp_challenges_owner_rest_created").on(t.ownerUserId, t.restaurantId, t.createdAt),
    index("idx_otp_challenges_expires_at").on(t.expiresAt),
    index("idx_otp_challenges_cancel_sync").on(t.cancelSyncStatus),
    uniqueIndex("uq_otp_challenges_one_active_per_owner_rest")
      .on(t.ownerUserId, t.restaurantId)
      .where(sql`${t.invalidatedAt} IS NULL AND ${t.consumedAt} IS NULL`),
  ],
);

export const ownerSecurityAuditLogs = pgTable(
  "owner_security_audit_logs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    restaurantIdSnapshot: integer("restaurant_id_snapshot"),
    ownerUserIdSnapshot: integer("owner_user_id_snapshot"),
    actorUserIdSnapshot: integer("actor_user_id_snapshot"),
    actorRole: text("actor_role").notNull(),
    eventType: text("event_type").notNull(),
    challengeId: uuid("challenge_id"),
    metaJson: jsonb("meta_json").$type<Record<string, unknown>>().notNull().default({}),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_owner_sec_audit_rest_created").on(t.restaurantIdSnapshot, t.createdAt),
    index("idx_owner_sec_audit_owner_created").on(t.ownerUserIdSnapshot, t.createdAt),
    index("idx_owner_sec_audit_event_created").on(t.eventType, t.createdAt),
  ],
);

// ── Hotel Support: Floors, Rooms, Stays & Customer Phone OTP (migration 0043) ─
export const hotelFloors = pgTable(
  "hotel_floors",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    floorNumber: integer("floor_number").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique("hotel_floors_restaurant_id_id_unique").on(t.restaurantId, t.id),
    uniqueIndex("uq_hotel_floors_rest_name_norm").on(t.restaurantId, sql`lower(btrim(${t.name}))`),
    index("idx_hotel_floors_restaurant").on(t.restaurantId, t.floorNumber),
  ],
);

export const hotelRooms = pgTable(
  "hotel_rooms",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    floorId: integer("floor_id")
      .notNull()
      .references(() => hotelFloors.id, { onDelete: "restrict" }),
    roomNumber: text("room_number").notNull(),
    roomType: text("room_type"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique("hotel_rooms_restaurant_id_id_unique").on(t.restaurantId, t.id),
    uniqueIndex("uq_hotel_rooms_rest_room_norm").on(t.restaurantId, sql`lower(btrim(${t.roomNumber}))`),
    index("idx_hotel_rooms_restaurant_floor").on(t.restaurantId, t.floorId),
    foreignKey({
      columns: [t.restaurantId, t.floorId],
      foreignColumns: [hotelFloors.restaurantId, hotelFloors.id],
      name: "fk_hotel_rooms_rest_floor",
    }).onDelete("restrict"),
  ],
);

export const hotelStaySessions = pgTable(
  "hotel_stay_sessions",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    roomId: integer("room_id")
      .notNull()
      .references(() => hotelRooms.id, { onDelete: "restrict" }),
    floorId: integer("floor_id")
      .notNull()
      .references(() => hotelFloors.id, { onDelete: "restrict" }),
    roomNumberSnapshot: text("room_number_snapshot").notNull(),
    floorNameSnapshot: text("floor_name_snapshot").notNull(),
    guestName: text("guest_name"),
    customerPhone: text("customer_phone").notNull(),
    roomPhoneLock: boolean("room_phone_lock").notNull().default(true),
    status: text("status", { enum: ["active", "checked_out"] })
      .notNull()
      .default("active"),
    pinStatus: text("pin_status", {
      enum: [
        "not_linked",
        "invitation_pending",
        "linked",
        "reset_requested",
        "reset_link_sent",
        "reset_pending",
        "reset_completed",
        "reset_link_expired",
        "reset_link_revoked",
        "expired",
        "revoked",
      ],
    })
      .notNull()
      .default("not_linked"),
    pinHash: text("pin_hash"),
    pinPepperVersion: integer("pin_pepper_version").notNull().default(1),
    pinVersion: integer("pin_version").notNull().default(1),
    pinSetAt: timestamp("pin_set_at", { withTimezone: true }),
    pinFailedAttempts: integer("pin_failed_attempts").notNull().default(0),
    pinLockoutLevel: integer("pin_lockout_level").notNull().default(0),
    pinLockedUntil: timestamp("pin_locked_until", { withTimezone: true }),
    pinLastFailedAt: timestamp("pin_last_failed_at", { withTimezone: true }),
    linkedChatAccountId: text("linked_chat_account_id"),
    pinLinkedAt: timestamp("pin_linked_at", { withTimezone: true }),
    pinResetRequestedAt: timestamp("pin_reset_requested_at", { withTimezone: true }),
    pinResetCompletedAt: timestamp("pin_reset_completed_at", { withTimezone: true }),
    lastPinActionAt: timestamp("last_pin_action_at", { withTimezone: true }),
    notes: text("notes"),
    checkedInBy: integer("checked_in_by").references(() => users.id, { onDelete: "set null" }),
    checkedOutBy: integer("checked_out_by").references(() => users.id, { onDelete: "set null" }),
    checkedInAt: timestamp("checked_in_at", { withTimezone: true }).defaultNow().notNull(),
    checkedOutAt: timestamp("checked_out_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique("hotel_stay_sessions_restaurant_id_id_unique").on(t.restaurantId, t.id),
    uniqueIndex("uq_hotel_stay_active_room")
      .on(t.roomId)
      .where(sql`${t.status} = 'active'`),
    index("idx_hotel_stays_restaurant_status").on(t.restaurantId, t.status),
    index("idx_hotel_stays_rest_status_pin").on(t.restaurantId, t.status, t.pinStatus),
    index("idx_hotel_stays_linked_chat").on(t.linkedChatAccountId),
    index("idx_hotel_stays_restaurant_phone_status").on(t.restaurantId, t.customerPhone, t.status),
    foreignKey({
      columns: [t.restaurantId, t.roomId],
      foreignColumns: [hotelRooms.restaurantId, hotelRooms.id],
      name: "fk_hotel_stays_rest_room",
    }).onDelete("restrict"),
    check(
      "hotel_stay_sessions_status_check",
      sql`${t.status} IN ('active', 'checked_out')`,
    ),
    check(
      "chk_hotel_stays_pin_status",
      sql`${t.pinStatus} IN ('not_linked', 'invitation_pending', 'linked', 'reset_requested', 'reset_link_sent', 'reset_pending', 'reset_completed', 'reset_link_expired', 'reset_link_revoked', 'expired', 'revoked')`,
    ),
  ],
);

export const hotelStayActivityLogs = pgTable(
  "hotel_stay_activity_logs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    staySessionId: integer("stay_session_id")
      .notNull()
      .references(() => hotelStaySessions.id, { onDelete: "restrict" }),
    roomId: integer("room_id")
      .notNull()
      .references(() => hotelRooms.id, { onDelete: "restrict" }),
    action: text("action").notNull(),
    actorUserId: integer("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_hotel_stay_logs_rest_stay").on(t.restaurantId, t.staySessionId, t.createdAt),
    index("idx_hotel_stay_logs_room").on(t.roomId, t.createdAt),
  ],
);

export const customerPhoneOtpChallenges = pgTable(
  "customer_phone_otp_challenges",
  {
    id: uuid("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    customerPhone: text("customer_phone").notNull(),
    roomId: integer("room_id").references(() => hotelRooms.id, { onDelete: "set null" }),
    purpose: text("purpose").notNull().default("hotel_verification"),
    otpHmac: text("otp_hmac").notNull(),
    otpPepperVersion: integer("otp_pepper_version").notNull().default(1),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    deliveryStatus: text("delivery_status", {
      enum: ["pending", "delivered", "failed", "skipped"],
    })
      .notNull()
      .default("pending"),
    failureCode: text("failure_code"),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_cust_otp_rest_phone_created").on(t.restaurantId, t.customerPhone, t.createdAt),
    index("idx_cust_otp_expires_at").on(t.expiresAt),
    check(
      "chk_cust_otp_delivery_status",
      sql`${t.deliveryStatus} IN ('pending', 'delivered', 'failed', 'skipped')`,
    ),
  ],
);

// ── Hotel Checkout Settlements & Order-Level Items (migrations 0044 & 0045) ──
export const hotelCheckoutSettlements = pgTable(
  "hotel_checkout_settlements",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    staySessionId: integer("stay_session_id")
      .notNull()
      .references(() => hotelStaySessions.id, { onDelete: "restrict" }),
    idempotencyKey: text("idempotency_key").notNull(),
    finalBillNumber: text("final_bill_number"),
    status: text("status", {
      enum: ["pending", "awaiting_verification", "paid", "failed", "cancelled"],
    })
      .notNull()
      .default("pending"),
    paymentMethod: text("payment_method"),
    subtotalAmount: doublePrecision("subtotal_amount").notNull().default(0),
    taxAmount: doublePrecision("tax_amount").notNull().default(0),
    totalPayableAmount: doublePrecision("total_payable_amount").notNull().default(0),
    roomServiceTotal: doublePrecision("room_service_total").notNull().default(0),
    roomServicePaidAmount: doublePrecision("room_service_paid_amount").notNull().default(0),
    dineInTotal: doublePrecision("dine_in_total").notNull().default(0),
    dineInPaidAmount: doublePrecision("dine_in_paid_amount").notNull().default(0),
    roomServiceBillsTotal: doublePrecision("room_service_bills_total").notNull().default(0),
    dineInBillsTotal: doublePrecision("dine_in_bills_total").notNull().default(0),
    settledAmount: doublePrecision("settled_amount").notNull().default(0),
    previouslyPaidAmount: doublePrecision("previously_paid_amount").notNull().default(0),
    paymentReference: text("payment_reference"),
    notes: text("notes"),
    settledBy: integer("settled_by").references(() => users.id, { onDelete: "set null" }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    verifiedBy: integer("verified_by").references(() => users.id, { onDelete: "set null" }),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique("uq_hcs_id_rest_stay").on(t.id, t.restaurantId, t.staySessionId),
    unique("uq_hcs_composite_status").on(t.restaurantId, t.id, t.staySessionId, t.status),
    unique("uq_hcs_stay_idempotency").on(t.staySessionId, t.idempotencyKey),
    uniqueIndex("uq_hcs_final_bill_number")
      .on(t.finalBillNumber)
      .where(sql`${t.finalBillNumber} IS NOT NULL`),
    uniqueIndex("uq_hcs_one_paid_per_stay")
      .on(t.staySessionId)
      .where(sql`${t.status} = 'paid'`),
    uniqueIndex("uq_hcs_one_pending_per_stay")
      .on(t.staySessionId)
      .where(sql`${t.status} IN ('pending', 'awaiting_verification')`),
    index("idx_hcs_rest_stay_created").on(t.restaurantId, t.staySessionId, t.createdAt),
    foreignKey({
      columns: [t.restaurantId, t.staySessionId],
      foreignColumns: [hotelStaySessions.restaurantId, hotelStaySessions.id],
      name: "fk_hcs_rest_stay",
    }).onDelete("restrict"),
    check(
      "chk_hcs_status",
      sql`${t.status} IN ('pending', 'awaiting_verification', 'paid', 'failed', 'cancelled')`,
    ),
  ],
);

export const hotelCheckoutSettlementItems = pgTable(
  "hotel_checkout_settlement_items",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    checkoutSettlementId: integer("checkout_settlement_id")
      .notNull()
      .references(() => hotelCheckoutSettlements.id, { onDelete: "cascade" }),
    staySessionId: integer("stay_session_id")
      .notNull()
      .references(() => hotelStaySessions.id, { onDelete: "restrict" }),
    sessionId: integer("session_id")
      .notNull()
      .references(() => tableSessions.id, { onDelete: "restrict" }),
    billId: integer("bill_id").references(() => sessionBills.id, { onDelete: "restrict" }),
    orderId: integer("order_id").references(() => orders.id, { onDelete: "restrict" }),
    sessionType: text("session_type", { enum: ["room_service", "dine_in"] }).notNull(),
    orderMode: text("order_mode", { enum: ["room_service", "dine_in"] }),
    billNumber: text("bill_number"),
    orderSubtotal: doublePrecision("order_subtotal").notNull().default(0),
    orderTax: doublePrecision("order_tax").notNull().default(0),
    orderTotal: doublePrecision("order_total").notNull().default(0),
    originalPaymentStatus: text("original_payment_status"),
    originalBillTotal: doublePrecision("original_bill_total").notNull(),
    settledAmount: doublePrecision("settled_amount").notNull(),
    settlementStatus: text("settlement_status", {
      enum: ["pending", "paid", "failed", "cancelled"],
    })
      .notNull()
      .default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique("uq_hcsi_settlement_bill").on(t.checkoutSettlementId, t.billId),
    unique("uq_hcsi_settlement_order").on(t.checkoutSettlementId, t.orderId),
    uniqueIndex("uq_hcsi_one_paid_bill")
      .on(t.billId)
      .where(sql`${t.settlementStatus} = 'paid'`),
    uniqueIndex("uq_hcsi_one_paid_order")
      .on(t.orderId)
      .where(sql`${t.settlementStatus} = 'paid' AND ${t.orderId} IS NOT NULL`),
    index("idx_hcsi_settlement").on(t.checkoutSettlementId),
    index("idx_hcsi_rest_stay").on(t.restaurantId, t.staySessionId),
    index("idx_hcsi_order_id").on(t.orderId),
    foreignKey({
      columns: [t.checkoutSettlementId, t.restaurantId, t.staySessionId],
      foreignColumns: [
        hotelCheckoutSettlements.id,
        hotelCheckoutSettlements.restaurantId,
        hotelCheckoutSettlements.staySessionId,
      ],
      name: "fk_hcsi_settlement",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sessionId, t.restaurantId, t.staySessionId],
      foreignColumns: [tableSessions.id, tableSessions.restaurantId, tableSessions.hotelStaySessionId],
      name: "fk_hcsi_session_stay",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.billId, t.restaurantId, t.sessionId, t.staySessionId],
      foreignColumns: [
        sessionBills.id,
        sessionBills.restaurantId,
        sessionBills.sessionId,
        sessionBills.hotelStaySessionId,
      ],
      name: "fk_hcsi_bill_stay",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.orderId, t.restaurantId, t.sessionId, t.staySessionId],
      foreignColumns: [
        orders.id,
        orders.restaurantId,
        orders.sessionId,
        orders.hotelStaySessionId,
      ],
      name: "fk_hcsi_order_stay",
    }).onDelete("restrict"),
    check("chk_hcsi_session_type", sql`${t.sessionType} IN ('room_service', 'dine_in')`),
    check(
      "chk_hcsi_order_mode",
      sql`${t.orderMode} IS NULL OR ${t.orderMode} IN ('room_service', 'dine_in')`,
    ),
    check("chk_hcsi_bill_or_order", sql`${t.billId} IS NOT NULL OR ${t.orderId} IS NOT NULL`),
    check(
      "chk_hcsi_status",
      sql`${t.settlementStatus} IN ('pending', 'paid', 'failed', 'cancelled')`,
    ),
  ],
);

// ── Hotel Complimentary Amenities & Guest Service Requests (migration 0047) ───
// Strictly separated from menu_items, orders, session_bills, and checkout settlements.
// Complimentary requests never generate billing charges or revenue rows.
export const hotelComplimentaryAmenities = pgTable(
  "hotel_complimentary_amenities",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    imageUrl: text("image_url"),
    maxQuantity: integer("max_quantity").notNull().default(2),
    isActive: boolean("is_active").notNull().default(true),
    displayOrder: integer("display_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    unique("uq_hca_rest_id").on(t.restaurantId, t.id),
    index("idx_hca_rest_active_order").on(t.restaurantId, t.isActive, t.displayOrder),
    check("chk_hca_max_quantity", sql`${t.maxQuantity} >= 1 AND ${t.maxQuantity} <= 20`),
  ],
);

export const hotelAmenityRequests = pgTable(
  "hotel_amenity_requests",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    hotelStaySessionId: integer("hotel_stay_session_id")
      .notNull()
      .references(() => hotelStaySessions.id, { onDelete: "restrict" }),
    roomId: integer("room_id")
      .notNull()
      .references(() => hotelRooms.id, { onDelete: "restrict" }),
    floorId: integer("floor_id")
      .notNull()
      .references(() => hotelFloors.id, { onDelete: "restrict" }),
    roomNumberSnapshot: text("room_number_snapshot").notNull(),
    floorNameSnapshot: text("floor_name_snapshot").notNull(),
    customerName: text("customer_name").notNull(),
    customerPhone: text("customer_phone").notNull(),
    amenityId: integer("amenity_id")
      .notNull()
      .references(() => hotelComplimentaryAmenities.id, { onDelete: "restrict" }),
    amenityNameSnapshot: text("amenity_name_snapshot").notNull(),
    quantity: integer("quantity").notNull().default(1),
    status: text("status", {
      enum: ["pending", "processing", "delivered", "cancelled"],
    })
      .notNull()
      .default("pending"),
    notes: text("notes"),
    handledByStaffId: integer("handled_by_staff_id").references(() => restaurantStaff.id, {
      onDelete: "set null",
    }),
    handledByUserId: integer("handled_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    requestedAt: timestamp("requested_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("idx_har_rest_status_req").on(t.restaurantId, t.status, t.requestedAt),
    index("idx_har_rest_stay_req").on(t.restaurantId, t.hotelStaySessionId, t.requestedAt),
    foreignKey({
      columns: [t.restaurantId, t.hotelStaySessionId],
      foreignColumns: [hotelStaySessions.restaurantId, hotelStaySessions.id],
      name: "fk_har_rest_stay",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.restaurantId, t.roomId],
      foreignColumns: [hotelRooms.restaurantId, hotelRooms.id],
      name: "fk_har_rest_room",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.restaurantId, t.floorId],
      foreignColumns: [hotelFloors.restaurantId, hotelFloors.id],
      name: "fk_har_rest_floor",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.restaurantId, t.amenityId],
      foreignColumns: [hotelComplimentaryAmenities.restaurantId, hotelComplimentaryAmenities.id],
      name: "fk_har_rest_amenity",
    }).onDelete("restrict"),
    check("chk_har_quantity", sql`${t.quantity} >= 1 AND ${t.quantity} <= 20`),
    check(
      "chk_har_status",
      sql`${t.status} IN ('pending', 'processing', 'delivered', 'cancelled')`,
    ),
  ],
);

// ── Hotel Guest PIN Invitations & Resets (migration 0048) ─────────────────────
// Only SHA-256 tokenHash is stored — raw activation/reset tokens are NEVER persisted.
export const hotelStayInvitations = pgTable(
  "hotel_stay_invitations",
  {
    id: serial("id").primaryKey(),
    restaurantId: integer("restaurant_id")
      .notNull()
      .references(() => restaurants.id, { onDelete: "cascade" }),
    staySessionId: integer("stay_session_id")
      .notNull()
      .references(() => hotelStaySessions.id, { onDelete: "cascade" }),
    roomId: integer("room_id")
      .notNull()
      .references(() => hotelRooms.id, { onDelete: "restrict" }),
    invitationType: text("invitation_type", { enum: ["activation", "reset"] }).notNull(),
    tokenHash: text("token_hash").notNull(),
    customerPhone: text("customer_phone").notNull(),
    intendedChatAccountId: text("intended_chat_account_id"),
    claimedByChatAccountId: text("claimed_by_chat_account_id"),
    expectedPinVersion: integer("expected_pin_version"),
    status: text("status", {
      enum: ["pending", "sent", "consumed", "expired", "revoked"],
    })
      .notNull()
      .default("pending"),
    deliveryChannel: text("delivery_channel", {
      enum: ["whatsapp_share", "whatsapp_bridge", "bitebend_messaging"],
    }).notNull(),
    createdByUserId: integer("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    revokedByUserId: integer("revoked_by_user_id").references(() => users.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("uq_hsi_token_hash").on(t.tokenHash),
    uniqueIndex("uq_hsi_one_open_per_stay_type")
      .on(t.staySessionId, t.invitationType)
      .where(sql`${t.status} IN ('pending', 'sent')`),
    index("idx_hsi_rest_stay_type").on(t.restaurantId, t.staySessionId, t.invitationType, t.createdAt),
    foreignKey({
      columns: [t.restaurantId, t.staySessionId],
      foreignColumns: [hotelStaySessions.restaurantId, hotelStaySessions.id],
      name: "fk_hsi_rest_stay",
    }).onDelete("cascade"),
    check("chk_hsi_type", sql`${t.invitationType} IN ('activation', 'reset')`),
    check(
      "chk_hsi_status",
      sql`${t.status} IN ('pending', 'sent', 'consumed', 'expired', 'revoked')`,
    ),
    check(
      "chk_hsi_channel",
      sql`${t.deliveryChannel} IN ('whatsapp_share', 'whatsapp_bridge', 'bitebend_messaging')`,
    ),
  ],
);
