import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import type { PGlite as PGliteType } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import * as schema from "@workspace/db/schema";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { memClient, memPool } = await vi.hoisted(async () => {
  process.env["SESSION_SECRET"] = "test-hotel-checkout-secret-0123456789";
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

describe("Hotel Checkout Reconciliation, Separate Sessions & DB Parity", () => {
  let server: http.Server;
  let baseUrl = "";
  let db: ReturnType<typeof drizzle<typeof schema>>;

  let ownerToken = "";
  let restaurantId = 0;
  let itemId = 0;
  let floorId = 0;
  let room101Id = 0;
  let room102Id = 0;
  let tableAId = 0;
  let tableBId = 0;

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

    const regRes = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Hotel Owner",
      email: "owner-checkout@hotel.test",
      password: "Password123!",
      restaurantName: "Royal Palm Hotel",
      restaurantPhone: "9876500111",
      restaurantAddress: "1 Palace Road",
      restaurantCity: "Jaipur",
      cuisineType: "multi_cuisine",
      businessType: "hotel",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(regRes.status).toBe(201);
    ownerToken = regRes.body.token;
    restaurantId = regRes.body.user.restaurantId;

    await db
      .update(schema.restaurants)
      .set({
        subscriptionStatus: "active",
        customerLimit: 1000,
        isActive: true,
        approvalStatus: "approved",
        taxPercent: 0,
        seatingLabel: "Table",
        hotelOrderHandlingMode: "combined",
      })
      .where(eq(schema.restaurants.id, restaurantId));

    const [cat] = await db
      .insert(schema.menuCategories)
      .values({ restaurantId, name: "Main", displayOrder: 1, isActive: true })
      .returning();

    const [item] = await db
      .insert(schema.menuItems)
      .values({
        restaurantId,
        categoryId: cat.id,
        name: "Paneer Tikka",
        price: 200,
        isVeg: true,
        isAvailable: true,
      })
      .returning();
    itemId = item.id;

    const floorRes = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/floors",
      { name: "First Floor", floorNumber: 1 },
      { Authorization: `Bearer ${ownerToken}` },
    );
    floorId = floorRes.body.id;

    const r1 = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/rooms",
      { floorId, roomNumber: "101", roomType: "Suite" },
      { Authorization: `Bearer ${ownerToken}` },
    );
    room101Id = r1.body.id;

    const r2 = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/rooms",
      { floorId, roomNumber: "102", roomType: "Deluxe" },
      { Authorization: `Bearer ${ownerToken}` },
    );
    room102Id = r2.body.id;

    const [tA] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId, tableNumber: "T1", isOccupied: false })
      .returning();
    tableAId = tA.id;

    const [tB] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId, tableNumber: "T2", isOccupied: false })
      .returning();
    tableBId = tB.id;
  });

  async function completeOrder(orderId: number) {
    for (const nextStatus of ["preparing", "ready", "completed"] as const) {
      const r = await reqJson(
        baseUrl,
        "PUT",
        `/api/owner/orders/${orderId}`,
        { status: nextStatus },
        { Authorization: `Bearer ${ownerToken}` },
      );
      expect(r.status).toBe(200);
    }
  }

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("1. Enforces database-level 0044 stay parity triggers, composite FKs, and rejects invalid takeaway links / cross-stay collisions", async () => {
    const ci1 = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId: room101Id, customerPhone: "9811111101", guestName: "Guest 101", roomPhoneLock: false },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(ci1.status).toBe(201);
    const stay101Id = ci1.body.id;

    const ci2 = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId: room102Id, customerPhone: "9822222202", guestName: "Guest 102", roomPhoneLock: false },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(ci2.status).toBe(201);
    const stay102Id = ci2.body.id;

    // Takeaway cannot link to hotel stay
    const tkBad = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "takeaway",
      linkToHotelStay: true,
      customerName: "Bad Takeaway",
      customerPhone: "9811111101",
      items: [{ menuItemId: itemId, quantity: 1 }],
    });
    expect(tkBad.status).toBe(400);
    expect(tkBad.body.code).toBe("STAY_LINK_NOT_ALLOWED_FOR_TAKEAWAY");

    // Place a stay-linked dine-in order at T1 for Stay 101
    const dine1 = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "dine_in",
      tableId: tableAId,
      tableNumber: "T1",
      linkToHotelStay: true,
      customerName: "Guest 101",
      customerPhone: "9811111101",
      items: [{ menuItemId: itemId, quantity: 1 }],
    });
    expect(dine1.status).toBe(201);
    const sessionDine1Id = dine1.body.sessionId;

    // Different guest phone on same open dining table MUST return 409 TABLE_SESSION_CONFLICT
    const tableCollision = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "dine_in",
      tableId: tableAId,
      tableNumber: "T1",
      linkToHotelStay: true,
      customerName: "Guest 102",
      customerPhone: "9822222202",
      items: [{ menuItemId: itemId, quantity: 1 }],
    });
    expect(tableCollision.status).toBe(409);
    expect(tableCollision.body.code).toBe("TABLE_SESSION_CONFLICT");

    // Same guest attempting walk-in (unlinked) dine-in on their stay-linked table session MUST return 409 STAY_SESSION_CONFLICT
    const stayCollision = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "dine_in",
      tableId: tableAId,
      tableNumber: "T1",
      linkToHotelStay: false,
      customerName: "Guest 101",
      customerPhone: "9811111101",
      items: [{ menuItemId: itemId, quantity: 1 }],
    });
    expect(stayCollision.status).toBe(409);
    expect(stayCollision.body.code).toBe("STAY_SESSION_CONFLICT");

    // Verify DB trigger rejects NULL hotel_stay_session_id child order on stay-linked table_session
    await expect(
      memClient.query(
        `INSERT INTO "orders" ("restaurant_id","session_id","customer_name","customer_phone","status","subtotal","tax","total","payment_status","order_mode","hotel_stay_session_id")
         VALUES ($1,$2,'Bad Null','919811111101','ordered',100,0,100,'unpaid','dine_in',NULL)`,
        [restaurantId, sessionDine1Id],
      ),
    ).rejects.toThrow(/Order stay parity violation|chk_orders_mode_stay|fk_orders_session_stay/i);

    // Verify DB trigger rejects mismatched stay_id child order
    await expect(
      memClient.query(
        `INSERT INTO "orders" ("restaurant_id","session_id","customer_name","customer_phone","status","subtotal","tax","total","payment_status","order_mode","hotel_stay_session_id")
         VALUES ($1,$2,'Bad Mismatch','919811111101','ordered',100,0,100,'unpaid','dine_in',$3)`,
        [restaurantId, sessionDine1Id, stay102Id],
      ),
    ).rejects.toThrow(/Order stay parity violation|fk_orders_session_stay/i);

    // Complete order and close stay cleanly via consolidated checkout (zero session_bills!)
    await completeOrder(dine1.body.id);
    const blockedBillGen = await reqJson(baseUrl, "POST", `/api/owner/sessions/${sessionDine1Id}/bill`, {}, { Authorization: `Bearer ${ownerToken}` });
    expect(blockedBillGen.status).toBe(409);
    expect(blockedBillGen.body.code).toBe("STAY_SESSION_USES_CONSOLIDATED_BILLING");

    const cleanupConfirm = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stay101Id}/checkout/confirm`,
      { idempotencyKey: "cleanup-101", paymentMethod: "cash", paymentStatus: "paid" },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(cleanupConfirm.status).toBe(200);
    expect(cleanupConfirm.body.checkedOut).toBe(true);
    expect(cleanupConfirm.body.finalBillNumber).toMatch(/^HCB-/);
    expect(cleanupConfirm.body.settlement.settledAmount).toBe(200);
    expect(cleanupConfirm.body.settledOrderIds).toEqual([dine1.body.id]);

    // Verify 0045 DB trigger/FK rejects settlement item referencing order from wrong stay
    const badSettlementId = cleanupConfirm.body.settlement.id;
    await expect(
      memClient.query(
        `INSERT INTO "hotel_checkout_settlement_items"
         ("restaurant_id","checkout_settlement_id","stay_session_id","session_id","order_id","session_type","order_mode","original_bill_total","settled_amount","settlement_status")
         VALUES ($1,$2,$3,$4,$5,'dine_in','dine_in',200,200,'pending')`,
        [restaurantId, badSettlementId, stay102Id, sessionDine1Id, dine1.body.id],
      ),
    ).rejects.toThrow(/Checkout settlement item parity violation|fk_hcsi_order_stay/i);

    const cleanup102 = await reqJson(
      baseUrl,
      "PATCH",
      `/api/owner/hotel/stays/${stay102Id}/checkout`,
      { force: true },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(cleanup102.status).toBe(200);
  });

  it("2. Phase 3 single consolidated bill: two-section breakdown, completion gate, non-paid isolation, paymentStatus guard, tamper resistance, idempotency, and zero double-counting", async () => {
    const ci = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId: room101Id, customerPhone: "9833333301", guestName: "Anita Rao", roomPhoneLock: true },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(ci.status).toBe(201);
    const stayId = ci.body.id;

    // 1. Place Room Service order (₹400)
    const rsOrder = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "room_service",
      hotelRoomId: room101Id,
      customerName: "Anita Rao",
      customerPhone: "9833333301",
      items: [{ menuItemId: itemId, quantity: 2 }],
    });
    expect(rsOrder.status).toBe(201);
    const rsSessionId = rsOrder.body.sessionId;

    // 2. Lunch Dine-In on Table T1 (₹200) -> completed & paid individually mid-stay (no session_bill!)
    const dinePaidOrder = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "dine_in",
      tableId: tableAId,
      tableNumber: "T1",
      linkToHotelStay: true,
      customerName: "Anita Rao",
      customerPhone: "9833333301",
      items: [{ menuItemId: itemId, quantity: 1 }],
    });
    expect(dinePaidOrder.status).toBe(201);
    const dinePaidSessionId = dinePaidOrder.body.sessionId;

    await completeOrder(dinePaidOrder.body.id);
    const markOrderPaid = await reqJson(
      baseUrl,
      "PATCH",
      `/api/owner/orders/${dinePaidOrder.body.id}`,
      { paymentStatus: "paid" },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(markOrderPaid.status).toBe(200);
    expect(markOrderPaid.body.paymentStatus).toBe("paid");

    // Independent session_bills generation MUST be blocked on stay-linked sessions
    const billPaidRes = await reqJson(baseUrl, "POST", `/api/owner/sessions/${dinePaidSessionId}/bill`, {}, { Authorization: `Bearer ${ownerToken}` });
    expect(billPaidRes.status).toBe(409);
    expect(billPaidRes.body.code).toBe("STAY_SESSION_USES_CONSOLIDATED_BILLING");

    // Mode-scoped session-status: in combined mode, restaurant dine-in does NOT lock room_service
    const rsLockCheck = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/${restaurantId}/session-status?phone=9833333301&mode=room_service`,
    );
    expect(rsLockCheck.status).toBe(200);
    expect(rsLockCheck.body.locked).toBe(false);

    // 3. Dinner Dine-In on Table T2 (₹600) -> distinct operational session left outstanding for hotel checkout
    const dineDueOrder = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "dine_in",
      tableId: tableBId,
      tableNumber: "T2",
      linkToHotelStay: true,
      customerName: "Anita Rao",
      customerPhone: "9833333301",
      items: [{ menuItemId: itemId, quantity: 3 }],
    });
    expect(dineDueOrder.status).toBe(201);
    const dineDueSessionId = dineDueOrder.body.sessionId;

    // Confirm 3 distinct operational table_sessions were created (never shared between room_service and dine_in)
    expect(new Set([rsSessionId, dinePaidSessionId, dineDueSessionId]).size).toBe(3);

    // Incomplete orders block checkout confirm (RS + T2 are still 'ordered')
    const blockedIncomplete = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
      { idempotencyKey: "k-incomplete", paymentMethod: "cash", paymentStatus: "paid" },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(blockedIncomplete.status).toBe(409);
    expect(blockedIncomplete.body.code).toBe("INCOMPLETE_STAY_ORDERS");

    // Mark RS and T2 orders completed
    await completeOrder(rsOrder.body.id);
    await completeOrder(dineDueOrder.body.id);

    // Independent session_bills generation stays blocked for RS & Dine-In
    const billRsRes = await reqJson(baseUrl, "POST", `/api/owner/sessions/${rsSessionId}/bill`, {}, { Authorization: `Bearer ${ownerToken}` });
    expect(billRsRes.status).toBe(409);
    expect(billRsRes.body.code).toBe("STAY_SESSION_USES_CONSOLIDATED_BILLING");

    const billDueRes = await reqJson(baseUrl, "POST", `/api/owner/sessions/${dineDueSessionId}/bill`, {}, { Authorization: `Bearer ${ownerToken}` });
    expect(billDueRes.status).toBe(409);
    expect(billDueRes.body.code).toBe("STAY_SESSION_USES_CONSOLIDATED_BILLING");

    // Inspect consolidated two-section final bill summary
    const summaryRes = await reqJson(
      baseUrl,
      "GET",
      `/api/owner/hotel/stays/${stayId}/checkout-summary`,
      undefined,
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.body.finalBillNumber).toBeNull();
    expect(summaryRes.body.roomServiceSection).toMatchObject({
      category: "room_service",
      total: 400,
      paidAmount: 0,
      outstandingAmount: 400,
    });
    expect(summaryRes.body.dineInSection).toMatchObject({
      category: "dine_in",
      total: 800,
      paidAmount: 200,
      outstandingAmount: 600,
    });
    expect(summaryRes.body.combinedSubtotal).toBe(1200);
    expect(summaryRes.body.combinedTax).toBe(0);
    expect(summaryRes.body.totalPayableAmount).toBe(1200);
    expect(summaryRes.body.roomServiceOutstandingTotal).toBe(400);
    expect(summaryRes.body.dineInOutstandingTotal).toBe(600);
    expect(summaryRes.body.totalOutstandingAmount).toBe(1000);
    expect(summaryRes.body.totalAlreadyPaidAmount).toBe(200);
    expect(summaryRes.body.unbilledCompletedSessions).toHaveLength(0);
    expect(summaryRes.body.outstandingBills).toHaveLength(0);
    expect(summaryRes.body.alreadyPaidBills).toHaveLength(0);
    expect(summaryRes.body.canConfirmCheckout).toBe(true);

    // Omitting paymentStatus MUST fail with 400 PAYMENT_STATUS_REQUIRED (never auto-mark paid)
    const missingStatusRes = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
      { idempotencyKey: "missing-status-1", paymentMethod: "cash" },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(missingStatusRes.status).toBe(400);
    expect(missingStatusRes.body.code).toBe("PAYMENT_STATUS_REQUIRED");

    // Recording pending, awaiting_verification, or failed attempts MUST NOT close stay, unlock phone lock, or mark unpaid orders paid
    for (const nonPaidStatus of ["pending", "awaiting_verification", "failed"] as const) {
      const attemptRes = await reqJson(
        baseUrl,
        "POST",
        `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
        {
          idempotencyKey: `attempt-${nonPaidStatus}-1`,
          paymentMethod: "upi",
          paymentStatus: nonPaidStatus,
          expectedTotal: 1000,
        },
        { Authorization: `Bearer ${ownerToken}` },
      );
      expect(attemptRes.status).toBe(200);
      expect(attemptRes.body.checkedOut).toBe(false);
      expect(attemptRes.body.finalBillNumber).toBeNull();
      expect(attemptRes.body.stay.status).toBe("active");
      expect(attemptRes.body.stay.roomPhoneLock).toBe(true);
    }

    const [rsUnpaidAfterAttempts] = await db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, rsOrder.body.id));
    expect(rsUnpaidAfterAttempts.paymentStatus).toBe("unpaid");

    // Stale expectedTotal returns 409 STALE_CHECKOUT_SUMMARY
    const staleRes = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
      {
        idempotencyKey: "attempt-stale-1",
        paymentMethod: "cash",
        paymentStatus: "paid",
        expectedTotal: 500,
      },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(staleRes.status).toBe(409);
    expect(staleRes.body.code).toBe("STALE_CHECKOUT_SUMMARY");

    // Confirm paid checkout (₹1000 outstanding, ₹200 already paid); client-supplied settledAmount is ignored
    const confirmRes = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
      {
        idempotencyKey: "attempt-paid-1",
        paymentMethod: "card",
        paymentStatus: "paid",
        expectedTotal: 1000,
        settledAmount: 1,
        paidAmount: 1,
        paymentReference: "CARD-REF-991",
      },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.checkedOut).toBe(true);
    expect(confirmRes.body.idempotentReplay).toBe(false);
    expect(confirmRes.body.finalBillNumber).toMatch(/^HCB-/);
    expect(confirmRes.body.stay.status).toBe("checked_out");
    expect(confirmRes.body.stay.roomPhoneLock).toBe(false);
    expect(confirmRes.body.settlement.status).toBe("paid");
    expect(confirmRes.body.settlement.finalBillNumber).toBe(confirmRes.body.finalBillNumber);
    expect(confirmRes.body.settlement.totalPayableAmount).toBe(1200);
    expect(confirmRes.body.settlement.settledAmount).toBe(1000);
    expect(confirmRes.body.settlement.previouslyPaidAmount).toBe(200);
    expect(confirmRes.body.settlement.items).toHaveLength(3);
    expect(confirmRes.body.settledOrderIds.sort()).toEqual(
      [rsOrder.body.id, dinePaidOrder.body.id, dineDueOrder.body.id].sort(),
    );

    // Idempotent replay with same key returns same finalBillNumber & result without double settlement
    const replayRes = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
      {
        idempotencyKey: "attempt-paid-1",
        paymentMethod: "card",
        paymentStatus: "paid",
        expectedTotal: 1000,
      },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.idempotentReplay).toBe(true);
    expect(replayRes.body.settlement.id).toBe(confirmRes.body.settlement.id);
    expect(replayRes.body.finalBillNumber).toBe(confirmRes.body.finalBillNumber);

    // Table T2 must be released (isOccupied = false) & zero synthetic HOTEL-... rows in session_bills
    const [tBAfter] = await db
      .select()
      .from(schema.restaurantTables)
      .where(eq(schema.restaurantTables.id, tableBId));
    expect(tBAfter.isOccupied).toBe(false);

    const allBills = await db
      .select()
      .from(schema.sessionBills)
      .where(eq(schema.sessionBills.restaurantId, restaurantId));
    expect(allBills.filter((b) => b.billNumber.startsWith("HOTEL-"))).toHaveLength(0);
    expect(allBills).toHaveLength(0);

    // Owner History & Hotel Analytics check (zero double counting: 200 already + 400 RS + 600 T2 = 1200 for stay 2)
    // Plus Test 1 stay had 200 -> grand total across property = 1400
    const analyticsRes = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/hotel/analytics?dateRange=all",
      undefined,
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.roomServiceRevenue).toBe(400);
    expect(analyticsRes.body.tableDineInRevenue).toBe(1000); // 200 (Test 1) + 200 (T1) + 600 (T2)
    expect(analyticsRes.body.totalPropertyRevenue).toBe(1400);

    const histRev = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/history/revenue",
      undefined,
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(histRev.status).toBe(200);
    expect(histRev.body.today).toBe(1400);
  });

  it("3. Zero-balance checkout completes cleanly with finalBillNumber & zero double-count, and legacy settle-combined returns 410 GONE", async () => {
    const ci = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId: room102Id, customerPhone: "9844444401", guestName: "Zero Balance Guest", roomPhoneLock: true },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(ci.status).toBe(201);
    const stayId = ci.body.id;

    // Legacy settle-combined route must be retired with 410 GONE
    const legacyRes = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/settle-combined`,
      {},
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(legacyRes.status).toBe(410);
    expect(legacyRes.body.code).toBe("LEGACY_SETTLEMENT_RETIRED");

    // Place RS order ₹400, complete it, and pay it mid-stay so final balance due is ₹0
    const rs = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "room_service",
      hotelRoomId: room102Id,
      customerName: "Zero Balance Guest",
      customerPhone: "9844444401",
      items: [{ menuItemId: itemId, quantity: 2 }],
    });
    expect(rs.status).toBe(201);
    await completeOrder(rs.body.id);
    await reqJson(
      baseUrl,
      "PATCH",
      `/api/owner/orders/${rs.body.id}`,
      { paymentStatus: "paid" },
      { Authorization: `Bearer ${ownerToken}` },
    );

    const summary = await reqJson(
      baseUrl,
      "GET",
      `/api/owner/hotel/stays/${stayId}/checkout-summary`,
      undefined,
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(summary.status).toBe(200);
    expect(summary.body.totalPayableAmount).toBe(400);
    expect(summary.body.totalAlreadyPaidAmount).toBe(400);
    expect(summary.body.totalOutstandingAmount).toBe(0);
    expect(summary.body.canConfirmCheckout).toBe(true);

    const zeroConfirm = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
      {
        idempotencyKey: "zero-balance-confirm-1",
        paymentMethod: "cash",
        paymentStatus: "paid",
        expectedTotal: 0,
      },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(zeroConfirm.status).toBe(200);
    expect(zeroConfirm.body.checkedOut).toBe(true);
    expect(zeroConfirm.body.finalBillNumber).toMatch(/^HCB-/);
    expect(zeroConfirm.body.settlement.settledAmount).toBe(0);
    expect(zeroConfirm.body.settlement.previouslyPaidAmount).toBe(400);
    expect(zeroConfirm.body.stay.roomPhoneLock).toBe(false);

    // Revenue increases by exactly 400 (1400 -> 1800) with zero double counting
    const histRev = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/history/revenue",
      undefined,
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(histRev.status).toBe(200);
    expect(histRev.body.today).toBe(1800);
  });

  it("4. Preserves ordinary walk-in dine-in billing workflow and history/revenue parity alongside hotel consolidated billing", async () => {
    const walkIn = await reqJson(baseUrl, "POST", `/api/menu/${restaurantId}/orders`, {
      orderMode: "dine_in",
      tableId: tableAId,
      tableNumber: "T1",
      customerName: "WalkIn Guest",
      customerPhone: "9855555501",
      items: [{ menuItemId: itemId, quantity: 1 }],
    });
    expect(walkIn.status).toBe(201);
    expect(walkIn.body.hotelStaySessionId).toBeNull();
    const walkInSessionId = walkIn.body.sessionId;

    await completeOrder(walkIn.body.id);

    const walkInBill = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/sessions/${walkInSessionId}/bill`,
      {},
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(walkInBill.status).toBe(201);

    const walkInPaid = await reqJson(
      baseUrl,
      "PATCH",
      `/api/owner/sessions/${walkInSessionId}/bill/mark-paid`,
      {},
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(walkInPaid.status).toBe(200);

    const histRev = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/history/revenue",
      undefined,
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(histRev.status).toBe(200);
    expect(histRev.body.today).toBe(2000); // 1800 hotel + 200 walk-in session bill
  });
});

