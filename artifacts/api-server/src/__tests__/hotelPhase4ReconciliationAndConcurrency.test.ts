import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import type { PGlite as PGliteType } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import pg from "pg";
import * as schema from "@workspace/db/schema";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { memClient, memPool } = await vi.hoisted(async () => {
  process.env["SESSION_SECRET"] = "test-phase4-reconcile-secret-0123456789";
  process.env["PROFILE_PIN_PEPPER"] = "test-pin-pepper-v1";
  process.env["PROFILE_PIN_PEPPER_VERSION"] = "1";
  process.env["PROFILE_PIN_OTP_PEPPER"] = "test-otp-pepper-v1";
  process.env["PROFILE_PIN_OTP_PEPPER_VERSION"] = "1";
  process.env["PROFILE_PIN_TOKEN_SECRET"] = "test-profile-pin-token-secret";

  const { PGlite } = await import("@electric-sql/pglite");
  const client: PGliteType = new PGlite();
  const poolAdapter = {
    async query(textOrConfig: any, paramsOrCallback?: any, callback?: any): Promise<any> {
      const text = typeof textOrConfig === "string" ? textOrConfig : textOrConfig?.text;
      const params = Array.isArray(paramsOrCallback) ? paramsOrCallback : textOrConfig?.values || [];
      const cb = typeof paramsOrCallback === "function" ? paramsOrCallback : callback;
      try {
        const res = await client.query(text, params);
        const result = { rows: res.rows, rowCount: res.rows.length, command: "", fields: res.fields || [] };
        if (cb) cb(null, result);
        return result;
      } catch (err) {
        if (cb) {
          cb(err);
          return { rows: [], rowCount: 0, command: "", fields: [] };
        }
        throw err;
      }
    },
    on: () => {},
    connect: async () => ({ query: (...args: any[]) => poolAdapter.query(args[0], args[1], args[2]), release: () => {} }),
    end: async () => {},
  };
  return { memClient: client, memPool: poolAdapter };
});

vi.mock("@workspace/db", async () => {
  const realSchema = await import("@workspace/db/schema");
  const { drizzle: dPglite } = await import("drizzle-orm/pglite");
  return {
    ...realSchema,
    db: dPglite(memClient, { schema: realSchema }),
    pool: memPool,
    pgliteInstance: memClient,
    ensureDbReady: async () => {},
  };
});

vi.mock("@workspace/db/schema", async () => {
  return await import("@workspace/db/schema");
});

vi.mock("../lib/whatsapp", () => ({
  sendWhatsAppMessage: vi.fn().mockResolvedValue({ success: true }),
  sendWhatsAppImage: vi.fn().mockResolvedValue({ success: true }),
  buildStatusMessage: vi.fn().mockReturnValue("mock-msg"),
  buildBillImageCaption: vi.fn().mockReturnValue("mock-bill"),
  sanitizeWhatsappNumber: vi.fn((p: string) => p),
  sendNewOrderPushToOwner: vi.fn().mockResolvedValue({ success: true }),
}));

import app from "../app";

async function reqJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-proto": "https",
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // non-json response
  }
  return { status: res.status, body: parsed };
}

async function expectPgConstraintError(promise: Promise<unknown>, matchPattern: RegExp) {
  let caught: any = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeTruthy();
  const causeMsg = String(caught?.cause?.message ?? caught?.message ?? "");
  const causeCode = String(caught?.cause?.code ?? caught?.code ?? "");
  expect(`${causeCode} ${causeMsg}`).toMatch(matchPattern);
}

describe("Phase 4A: Hotel Parity Triggers (0046) & Payment Reporting Reconciliation", () => {
  let server: http.Server;
  let baseUrl = "";
  let db: ReturnType<typeof drizzle<typeof schema>>;

  let ownerToken = "";
  let restaurantId = 0;
  let itemId = 0;
  let floorId = 0;
  let roomId = 0;
  let tableId = 0;

  let owner2Token = "";
  let restaurant2Id = 0;
  let floor2Id = 0;
  let room2Id = 0;

  beforeAll(async () => {
    await memClient.waitReady;
    await memClient.exec(`
      CREATE TABLE IF NOT EXISTS "sessions" (
        "sid" varchar NOT NULL COLLATE "default",
        "sess" json NOT NULL,
        "expire" timestamp(6) NOT NULL,
        CONSTRAINT "session_pkey" PRIMARY KEY ("sid")
      );
      CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "sessions" ("expire");
    `);

    const migrationsDir = path.resolve(__dirname, "../../../../lib/db/drizzle");
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const sqlContent = fs.readFileSync(path.join(migrationsDir, file), "utf-8");
      const statements = sqlContent.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
      for (const stmt of statements) {
        try {
          await memClient.exec(stmt);
        } catch {
          // Ignore idempotent migration re-runs
        }
      }
    }

    db = drizzle(memClient, { schema });

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    const reg1 = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Hotel Owner P4",
      email: "owner-p4@test.com",
      password: "Password123!",
      restaurantName: "Grand Phase 4 Hotel",
      restaurantPhone: "9811111100",
      restaurantAddress: "1 Palace Road",
      restaurantCity: "Jaipur",
      businessType: "hotel",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(reg1.status).toBe(201);
    ownerToken = reg1.body.token;
    restaurantId = reg1.body.user.restaurantId;

    await db
      .update(schema.restaurants)
      .set({ subscriptionStatus: "active", customerLimit: 1000, isActive: true, approvalStatus: "approved", taxPercent: 0, seatingLabel: "Table" })
      .where(eq(schema.restaurants.id, restaurantId));

    const [cat] = await db.insert(schema.menuCategories).values({ restaurantId, name: "All", displayOrder: 1, isActive: true }).returning();
    const [it] = await db.insert(schema.menuItems).values({ restaurantId, categoryId: cat.id, name: "Thali", price: 250, isVeg: true, isAvailable: true }).returning();
    itemId = it.id;

    const [tbl] = await db.insert(schema.restaurantTables).values({ restaurantId, tableNumber: "T9", isOccupied: false }).returning();
    tableId = tbl.id;

    const fl = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "F1", floorNumber: 1 }, { Authorization: `Bearer ${ownerToken}` });
    floorId = fl.body.id;
    const rm = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId, roomNumber: "401" }, { Authorization: `Bearer ${ownerToken}` });
    roomId = rm.body.id;

    // Tenant 2
    const reg2 = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Hotel Owner 2 P4",
      email: "owner2-p4@test.com",
      password: "Password123!",
      restaurantName: "Other Hotel P4",
      restaurantPhone: "9822222200",
      restaurantAddress: "2 Lake Road",
      restaurantCity: "Udaipur",
      businessType: "hotel",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(reg2.status).toBe(201);
    owner2Token = reg2.body.token;
    restaurant2Id = reg2.body.user.restaurantId;
    await db
      .update(schema.restaurants)
      .set({ subscriptionStatus: "active", customerLimit: 1000, isActive: true, approvalStatus: "approved", taxPercent: 0 })
      .where(eq(schema.restaurants.id, restaurant2Id));
    const fl2 = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "F1", floorNumber: 1 }, { Authorization: `Bearer ${owner2Token}` });
    floor2Id = fl2.body.id;
    const rm2 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: floor2Id, roomNumber: "101" }, { Authorization: `Bearer ${owner2Token}` });
    room2Id = rm2.body.id;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("enforces migration 0046 AFTER UPDATE trigger & tenant/NULL-safe parity across stays, sessions, orders, and settlements", async () => {
    // Verify trg_table_sessions_stay_immutable_with_children is AFTER UPDATE (bit 1 = 0 in pg_trigger.tgtype)
    const trgMeta = await memClient.query<{ tgname: string; tgtype: number }>(`
      SELECT tgname, tgtype FROM pg_trigger
      WHERE tgname = 'trg_table_sessions_stay_immutable_with_children' AND NOT tgisinternal
    `);
    expect(trgMeta.rows).toHaveLength(1);
    expect((trgMeta.rows[0].tgtype & 2) === 0).toBe(true); // NOT BEFORE => AFTER trigger

    const ci1 = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId, customerPhone: "9833330001", guestName: "Trigger Guest", roomPhoneLock: false },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(ci1.status).toBe(201);
    const stay1Id = ci1.body.id;

    const ci2 = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId: room2Id, customerPhone: "9833330002", guestName: "Tenant2 Guest", roomPhoneLock: false },
      { Authorization: `Bearer ${owner2Token}` },
    );
    expect(ci2.status).toBe(201);
    const stay2Id = ci2.body.id;

    const rsOrder = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "room_service",
      hotelRoomId: roomId,
      customerName: "Trigger Guest",
      customerPhone: "9833330001",
      items: [{ menuItemId: itemId, quantity: 1 }],
    });
    expect(rsOrder.status).toBe(201);
    const rsSessionId = rsOrder.body.sessionId;

    // 1. Null-safe order parity: inserting order on stay-linked session with NULL hotel_stay_session_id fails
    await expectPgConstraintError(
      db.insert(schema.orders).values({
        restaurantId,
        sessionId: rsSessionId,
        customerName: "Bad Order",
        customerPhone: "9833330001",
        subtotal: 100,
        tax: 0,
        total: 100,
        orderMode: "dine_in",
        hotelStaySessionId: null,
      }),
      /23514|23503|parity/i,
    );

    // 2. Cross-tenant table_session link to stay2Id fails
    await expectPgConstraintError(
      db.insert(schema.tableSessions).values({
        restaurantId,
        tableNumber: "T-BAD",
        sessionType: "dine_in",
        status: "active",
        hotelStaySessionId: stay2Id,
      }),
      /23514|23503|parity|fk_table_sessions_hotel_stay/i,
    );

    // 3. Updating table_session.hotel_stay_session_id once child order exists fails via AFTER UPDATE trigger
    await expectPgConstraintError(
      db
        .update(schema.tableSessions)
        .set({ hotelStaySessionId: null })
        .where(eq(schema.tableSessions.id, rsSessionId)),
      /23514|Cannot modify stay\/restaurant link|fk_orders_session_stay/i,
    );

    // 4. Updating hotel_stay_sessions.restaurant_id once children exist fails via trg_hotel_stay_sessions_immutable_with_children
    await expectPgConstraintError(
      db
        .update(schema.hotelStaySessions)
        .set({ restaurantId: restaurant2Id })
        .where(eq(schema.hotelStaySessions.id, stay1Id)),
      /23514|Cannot modify restaurant_id|fk_/i,
    );

    // Complete & checkout stay 1 cleanly so roomId is free for next test
    await reqJson(baseUrl, "PATCH", `/api/owner/orders/${rsOrder.body.id}`, { status: "preparing" }, { Authorization: `Bearer ${ownerToken}` });
    await reqJson(baseUrl, "PATCH", `/api/owner/orders/${rsOrder.body.id}`, { status: "ready" }, { Authorization: `Bearer ${ownerToken}` });
    await reqJson(baseUrl, "PATCH", `/api/owner/orders/${rsOrder.body.id}`, { status: "completed" }, { Authorization: `Bearer ${ownerToken}` });

    const checkout1 = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stay1Id}/checkout/confirm`,
      { idempotencyKey: "p4-trigger-checkout-1", paymentMethod: "cash", paymentStatus: "paid", expectedTotal: 250 },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(checkout1.status).toBe(200);

    // 5. Settlement item rejects modifying settled order's stay link
    await expectPgConstraintError(
      db
        .update(schema.orders)
        .set({ hotelStaySessionId: null })
        .where(eq(schema.orders.id, rsOrder.body.id)),
      /23514|23503|Cannot modify|settlement|chk_orders_mode_stay/i,
    );
  });

  it("reconciles analytics pending/rejected/override, consolidated settlement totals, and Owner History without double counting", async () => {
    const ci = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId, customerPhone: "9844440001", guestName: "Reconcile Guest", roomPhoneLock: false },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(ci.status).toBe(201);
    const stayId = ci.body.id;

    // 1. Place Room Service order (₹250) and mark screenshot rejected (still unpaid/pending!)
    const rs1 = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "room_service",
      hotelRoomId: roomId,
      customerName: "Reconcile Guest",
      customerPhone: "9844440001",
      items: [{ menuItemId: itemId, quantity: 1 }],
    });
    expect(rs1.status).toBe(201);

    await db
      .update(schema.orders)
      .set({ paymentVerificationStatus: "rejected", paymentStatus: "unpaid" })
      .where(eq(schema.orders.id, rs1.body.id));

    // Rejected unpaid order MUST remain in pending revenue (never dropped!)
    const analyticsPending = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/hotel/analytics?dateRange=all",
      undefined,
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(analyticsPending.status).toBe(200);
    expect(analyticsPending.body.roomServicePendingRevenue).toBe(250);
    expect(analyticsPending.body.combinedStayPendingRevenue).toBe(250);

    // 2. Owner overrides RS order to paid — populates paidAt, verifiedAt, verificationMethod, paymentVerificationStatus=approved
    const overrideRes = await reqJson(
      baseUrl,
      "PATCH",
      `/api/owner/orders/${rs1.body.id}`,
      { paymentStatus: "paid", paymentMethod: "upi" },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(overrideRes.status).toBe(200);
    expect(overrideRes.body.paymentStatus).toBe("paid");
    expect(overrideRes.body.paymentVerificationStatus).toBe("approved");
    expect(overrideRes.body.verificationMethod).toBe("owner_manual");
    expect(overrideRes.body.paidAt).toBeTruthy();
    expect(overrideRes.body.verifiedAt).toBeTruthy();

    // 3. Place stay-linked dine-in order (₹500) + walk-in dine-in order (₹250, unpaid for a moment)
    const dineStay = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "dine_in",
      tableId,
      tableNumber: "T9",
      linkToHotelStay: true,
      customerName: "Reconcile Guest",
      customerPhone: "9844440001",
      items: [{ menuItemId: itemId, quantity: 2 }],
    });
    expect(dineStay.status).toBe(201);

    // Advance stay orders to completed & close dine-in visit
    for (const oid of [rs1.body.id, dineStay.body.id]) {
      await reqJson(baseUrl, "PATCH", `/api/owner/orders/${oid}`, { status: "preparing" }, { Authorization: `Bearer ${ownerToken}` });
      await reqJson(baseUrl, "PATCH", `/api/owner/orders/${oid}`, { status: "ready" }, { Authorization: `Bearer ${ownerToken}` });
      await reqJson(baseUrl, "PATCH", `/api/owner/orders/${oid}`, { status: "completed" }, { Authorization: `Bearer ${ownerToken}` });
    }

    // Confirm checkout (₹250 already paid RS + ₹500 outstanding Dine-in)
    const checkout = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
      { idempotencyKey: "p4-reconcile-checkout-1", paymentMethod: "card", paymentStatus: "paid", expectedTotal: 500 },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(checkout.status).toBe(200);
    const finalBillNumber = checkout.body.finalBillNumber;
    expect(finalBillNumber).toMatch(/^HCB-/);

    // Analytics: prior stay had RS ₹250 + current stay RS ₹250 (total RS 500) + Dine-in ₹500 = ₹1000
    // Consolidated settlements summary surfaces paid=750 (250+500), previouslyPaid=250 without double counting totalPropertyRevenue!
    const analyticsDone = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/hotel/analytics?dateRange=all",
      undefined,
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(analyticsDone.status).toBe(200);
    expect(analyticsDone.body.roomServiceRevenue).toBe(500);
    expect(analyticsDone.body.tableDineInRevenue).toBe(500);
    expect(analyticsDone.body.stayLinkedDineInRevenue).toBe(500);
    expect(analyticsDone.body.totalPropertyRevenue).toBe(1000);
    expect(analyticsDone.body.consolidatedSettlementsCount).toBe(2);
    expect(analyticsDone.body.consolidatedSettlementsPaidAmount).toBe(750);
    expect(analyticsDone.body.consolidatedSettlementsPreviouslyPaidAmount).toBe(250);

    // History revenue matches exact ₹1000 (0 double count!)
    const histRev = await reqJson(baseUrl, "GET", "/api/owner/history/revenue", undefined, { Authorization: `Bearer ${ownerToken}` });
    expect(histRev.status).toBe(200);
    expect(histRev.body.today).toBe(1000);

    // History search by finalBillNumber finds the closed sessions with non-zero totalAmount & hotelSettlement metadata
    const histSearch = await reqJson(
      baseUrl,
      "GET",
      `/api/owner/history?search=${encodeURIComponent(finalBillNumber)}`,
      undefined,
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(histSearch.status).toBe(200);
    expect(histSearch.body.sessions.length).toBeGreaterThanOrEqual(2);
    const rsHist = histSearch.body.sessions.find((s: any) => s.sessionType === "room_service");
    const dineHist = histSearch.body.sessions.find((s: any) => s.sessionType === "dine_in");
    expect(rsHist.totalAmount).toBe(250);
    expect(rsHist.hotelSettlement.finalBillNumber).toBe(finalBillNumber);
    expect(dineHist.totalAmount).toBe(500);
    expect(dineHist.hotelSettlement.finalBillNumber).toBe(finalBillNumber);

    // History session detail returns orderMode & hotelSettlement
    const histDetail = await reqJson(baseUrl, "GET", `/api/owner/history/${dineHist.id}`, undefined, { Authorization: `Bearer ${ownerToken}` });
    expect(histDetail.status).toBe(200);
    expect(histDetail.body.totalAmount).toBe(500);
    expect(histDetail.body.hotelSettlement.finalBillNumber).toBe(finalBillNumber);
    expect(histDetail.body.orders[0].orderMode).toBe("dine_in");
  });
});

// Real PostgreSQL Multi-Connection READ COMMITTED Concurrency Suite (skipped when TEST_PG_URL is unset)
const testPgUrl = process.env["TEST_PG_URL"];
describe.skipIf(!testPgUrl)("Phase 4B: Real PostgreSQL Multi-Connection READ COMMITTED Concurrency Suite", () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: testPgUrl, max: 6 });
    const client = await pool.connect();
    try {
      const migrationsDir = path.resolve(__dirname, "../../../../lib/db/drizzle");
      const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
      for (const file of files) {
        const sqlContent = fs.readFileSync(path.join(migrationsDir, file), "utf-8");
        const statements = sqlContent.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
        for (const stmt of statements) {
          await client.query(stmt);
        }
      }
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    await pool.end();
  });

  it("serializes parent stay-link UPDATE with concurrent child order INSERT via FOR SHARE + AFTER UPDATE without READ COMMITTED drift", async () => {
    const c1 = await pool.connect();
    const c2 = await pool.connect();
    let restId = 0;
    let stayAId = 0;
    let stayBId = 0;
    let sessId = 0;

    try {
      const uniq = Date.now();
      const restRes = await c1.query<{ id: number }>(
        `INSERT INTO restaurants (name, slug, cuisine_type, address, city, phone, email, business_type)
         VALUES ($1, $2, 'multi_cuisine', 'Addr', 'City', $3, $4, 'hotel') RETURNING id`,
        [`PG Conc Hotel ${uniq}`, `pg-conc-${uniq}`, `9800${uniq % 1000000}`, `pg-${uniq}@test.com`],
      );
      restId = restRes.rows[0].id;
      const floorRes = await c1.query<{ id: number }>(
        `INSERT INTO hotel_floors (restaurant_id, name, floor_number) VALUES ($1, 'F1', 1) RETURNING id`,
        [restId],
      );
      const roomARes = await c1.query<{ id: number }>(
        `INSERT INTO hotel_rooms (restaurant_id, floor_id, room_number) VALUES ($1, $2, '101') RETURNING id`,
        [restId, floorRes.rows[0].id],
      );
      const roomBRes = await c1.query<{ id: number }>(
        `INSERT INTO hotel_rooms (restaurant_id, floor_id, room_number) VALUES ($1, $2, '102') RETURNING id`,
        [restId, floorRes.rows[0].id],
      );
      const sARes = await c1.query<{ id: number }>(
        `INSERT INTO hotel_stay_sessions (restaurant_id, room_id, floor_id, room_number_snapshot, floor_name_snapshot, customer_phone)
         VALUES ($1, $2, $3, '101', 'F1', '9800000001') RETURNING id`,
        [restId, roomARes.rows[0].id, floorRes.rows[0].id],
      );
      stayAId = sARes.rows[0].id;
      const sBRes = await c1.query<{ id: number }>(
        `INSERT INTO hotel_stay_sessions (restaurant_id, room_id, floor_id, room_number_snapshot, floor_name_snapshot, customer_phone)
         VALUES ($1, $2, $3, '102', 'F1', '9800000002') RETURNING id`,
        [restId, roomBRes.rows[0].id, floorRes.rows[0].id],
      );
      stayBId = sBRes.rows[0].id;

      // Start with an empty dine-in session linked to NULL stay
      const tsRes = await c1.query<{ id: number }>(
        `INSERT INTO table_sessions (restaurant_id, table_number, session_type, status, hotel_stay_session_id)
         VALUES ($1, 'T1', 'dine_in', 'active', NULL) RETURNING id`,
        [restId],
      );
      sessId = tsRes.rows[0].id;

      // Tx1 (c1): inserts a child order with hotel_stay_session_id = NULL (acquires FOR SHARE on table_sessions)
      await c1.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await c1.query(
        `INSERT INTO orders (restaurant_id, session_id, customer_name, customer_phone, subtotal, tax, total, order_mode, hotel_stay_session_id)
         VALUES ($1, $2, 'Conc Guest', '9800000001', 100, 0, 100, 'dine_in', NULL)`,
        [restId, sessId],
      );

      // Tx2 (c2): concurrently attempts to mutate parent table_sessions.hotel_stay_session_id = stayAId
      // Must block on c1's FOR SHARE until c1 commits, then fail in AFTER UPDATE trigger!
      await c2.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const tx2UpdatePromise = c2.query(
        `UPDATE table_sessions SET hotel_stay_session_id = $1 WHERE id = $2`,
        [stayAId, sessId],
      );

      await new Promise((r) => setTimeout(r, 80));
      await c1.query("COMMIT");

      await expect(tx2UpdatePromise).rejects.toThrow(/Cannot modify stay\/restaurant link|23514/);
      await c2.query("ROLLBACK");

      // Verify invariant holds: parent still NULL, matching child order (never orphaned!)
      const checkRow = await c1.query<{ sess_stay: number | null; ord_stay: number | null }>(
        `SELECT ts.hotel_stay_session_id AS sess_stay, o.hotel_stay_session_id AS ord_stay
         FROM table_sessions ts JOIN orders o ON o.session_id = ts.id WHERE ts.id = $1`,
        [sessId],
      );
      expect(checkRow.rows[0]).toEqual({ sess_stay: null, ord_stay: null });
      expect(stayBId).toBeGreaterThan(0);
    } finally {
      await c1.query("ROLLBACK").catch(() => {});
      await c2.query("ROLLBACK").catch(() => {});
      if (restId) {
        await c1.query("DELETE FROM orders WHERE restaurant_id = $1", [restId]).catch(() => {});
        await c1.query("DELETE FROM table_sessions WHERE restaurant_id = $1", [restId]).catch(() => {});
        await c1.query("DELETE FROM hotel_stay_sessions WHERE restaurant_id = $1", [restId]).catch(() => {});
        await c1.query("DELETE FROM restaurants WHERE id = $1", [restId]).catch(() => {});
      }
      c1.release();
      c2.release();
    }
  });
});
