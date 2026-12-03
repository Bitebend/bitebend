import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import type { PGlite as PGliteType } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "@workspace/db/schema";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { memClient } = await vi.hoisted(async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const client: PGliteType = new PGlite();
  return { memClient: client };
});

vi.mock("@workspace/db", async () => {
  const actualSchema = await import("@workspace/db/schema");
  const { drizzle: drzl } = await import("drizzle-orm/pglite");
  return {
    pool: {
      query: (sql: string, params?: unknown[]) => memClient.query(sql, params),
      connect: () => Promise.resolve({ release: () => {} }),
      on: () => {},
    },
    db: drzl(memClient, { schema: actualSchema }),
    pgliteInstance: memClient,
    ensureDbReady: async () => {},
    ...actualSchema,
  };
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
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let parsed: any = null;
  const text = await res.text();
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

describe("Stage 3: Discovery Eligibility, Customer Order Segmentation & History Sorting", () => {
  let server: http.Server;
  let baseUrl = "";
  let db: ReturnType<typeof drizzle<typeof schema>>;

  let eligibleRestaurantId = 0;
  let eligibleItemId = 0;
  let inactiveRestaurantId = 0;
  let zeroLimitRestaurantId = 0;
  let expiredRestaurantId = 0;
  let suspendedRestaurantId = 0;
  let unapprovedRestaurantId = 0;
  let exhaustedRestaurantId = 0;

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
    const futureExpiry = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
    const pastExpiry = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

    const insertRest = async (overrides: Partial<typeof schema.restaurants.$inferInsert> & { slug: string; name: string }) => {
      const [row] = await db
        .insert(schema.restaurants)
        .values({
          cuisineType: "Indian",
          address: "100 Main St",
          city: "Bengaluru",
          phone: "9999000011",
          email: `${overrides.slug}@test.local`,
          approvalStatus: "approved",
          isActive: true,
          subscriptionStatus: "active",
          customerLimit: 50,
          customersUsed: 5,
          subscriptionExpiresAt: futureExpiry,
          seatingLabel: "Table",
          chefDashboardEnabled: false,
          ...overrides,
        })
        .returning();
      return row;
    };

    const eligible = await insertRest({ slug: "eligible-bistro", name: "Eligible Bistro" });
    eligibleRestaurantId = eligible.id;

    const inactive = await insertRest({ slug: "inactive-bistro", name: "Inactive Bistro", isActive: false });
    inactiveRestaurantId = inactive.id;

    const zeroLimit = await insertRest({ slug: "zero-limit-bistro", name: "Zero Limit Bistro", customerLimit: 0, customersUsed: 0 });
    zeroLimitRestaurantId = zeroLimit.id;

    // Still labeled subscriptionStatus="active" in DB, but subscriptionExpiresAt is in the past
    const expired = await insertRest({ slug: "expired-bistro", name: "Expired Bistro", subscriptionExpiresAt: pastExpiry });
    expiredRestaurantId = expired.id;

    const suspended = await insertRest({ slug: "suspended-bistro", name: "Suspended Bistro", subscriptionStatus: "suspended" });
    suspendedRestaurantId = suspended.id;

    const unapproved = await insertRest({ slug: "unapproved-bistro", name: "Unapproved Bistro", approvalStatus: "pending" });
    unapprovedRestaurantId = unapproved.id;

    const exhausted = await insertRest({ slug: "exhausted-bistro", name: "Exhausted Bistro", customerLimit: 10, customersUsed: 10, subscriptionStatus: "active" });
    exhaustedRestaurantId = exhausted.id;

    for (const rid of [
      eligibleRestaurantId,
      inactiveRestaurantId,
      zeroLimitRestaurantId,
      expiredRestaurantId,
      suspendedRestaurantId,
      unapprovedRestaurantId,
      exhaustedRestaurantId,
    ]) {
      const [cat] = await db
        .insert(schema.menuCategories)
        .values({ restaurantId: rid, name: "Starters", displayOrder: 1, isActive: true })
        .returning();
      const [item] = await db
        .insert(schema.menuItems)
        .values({
          restaurantId: rid,
          categoryId: cat.id,
          name: "Veg Pulao",
          price: 180,
          isVeg: true,
          isAvailable: true,
          displayOrder: 1,
        })
        .returning();
      if (rid === eligibleRestaurantId) {
        eligibleItemId = item.id;
      }
    }

    await new Promise<void>((resolve) => {
      server = http.createServer(app);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("excludes inactive, unapproved, suspended, expired, exhausted, and customerLimit=0 restaurants from discovery and blocks ordering", async () => {
    const discRes = await reqJson(baseUrl, "POST", "/api/restaurants/discover", {});
    expect(discRes.status).toBe(200);
    const slugs = (discRes.body.restaurants as Array<{ slug: string }>).map((r) => r.slug);
    expect(slugs).toEqual(["eligible-bistro"]);

    const eligibleMenu = await reqJson(baseUrl, "GET", "/api/menu/eligible-bistro");
    expect(eligibleMenu.status).toBe(200);
    expect(eligibleMenu.body.restaurant.orderingEligible).toBe(true);
    expect(eligibleMenu.body.categories.length).toBeGreaterThan(0);

    for (const [slug, expectedReason] of [
      ["inactive-bistro", "inactive"],
      ["zero-limit-bistro", "no_plan"],
      ["expired-bistro", "expired"],
      ["suspended-bistro", "suspended"],
      ["unapproved-bistro", "unapproved"],
      ["exhausted-bistro", "exhausted"],
    ] as const) {
      const menuRes = await reqJson(baseUrl, "GET", `/api/menu/${slug}`);
      expect(menuRes.status).toBe(200);
      expect(menuRes.body.restaurant.orderingEligible).toBe(false);
      expect(menuRes.body.restaurant.eligibilityReason).toBe(expectedReason);
      expect(menuRes.body.categories).toEqual([]);
      expect(menuRes.body.tables).toEqual([]);

      const orderRes = await reqJson(baseUrl, "POST", `/api/menu/${slug}/orders`, {
        customerName: "Tester",
        customerPhone: "9876543210",
        items: [{ menuItemId: eligibleItemId, quantity: 1 }],
      });
      expect(orderRes.status).toBe(403);
      expect(orderRes.body.code).toBe("RESTAURANT_UNAVAILABLE");
    }
  });

  it("segments Current Orders, latest 10 Recent Orders sorted by completion timestamp DESC, Cancelled/Failed in History, pagination beyond 50, and preserves ineligible restaurant history", async () => {
    const queryPhone = "9876501234";
    const phone = "919876501234";
    const baseTime = Date.UTC(2026, 10, 1, 10, 0, 0);

    // 1. Multi-order ACTIVE session -> both orders stay separate in Current Orders (even if one kitchen status is completed)
    const [activeSess] = await db
      .insert(schema.tableSessions)
      .values({
        restaurantId: eligibleRestaurantId,
        tableNumber: "T1",
        sessionType: "dine_in",
        customerPhone: phone,
        status: "active",
        updatedAt: new Date(baseTime + 100_000),
      })
      .returning();

    const [activeOrder1] = await db
      .insert(schema.orders)
      .values({
        restaurantId: eligibleRestaurantId,
        sessionId: activeSess.id,
        tableNumber: "T1",
        customerName: "Riya",
        customerPhone: phone,
        subtotal: 180,
        tax: 0,
        total: 180,
        status: "completed", // kitchen done, bill not settled yet -> MUST stay in Current Orders
        paymentStatus: "unpaid",
        createdAt: new Date(baseTime + 1_000),
        updatedAt: new Date(baseTime + 2_000),
      })
      .returning();

    const [activeOrder2] = await db
      .insert(schema.orders)
      .values({
        restaurantId: eligibleRestaurantId,
        sessionId: activeSess.id,
        tableNumber: "T1",
        customerName: "Riya",
        customerPhone: phone,
        subtotal: 200,
        tax: 0,
        total: 200,
        status: "preparing",
        paymentStatus: "unpaid",
        createdAt: new Date(baseTime + 3_000),
        updatedAt: new Date(baseTime + 3_000),
      })
      .returning();

    // 2. Rejected session bill (status='sent', verifiedAt set) -> stays in Current Orders and exposes verifiedAt
    const [rejectedSess] = await db
      .insert(schema.tableSessions)
      .values({
        restaurantId: eligibleRestaurantId,
        tableNumber: null,
        sessionType: "takeaway",
        customerPhone: phone,
        status: "awaiting_payment",
        updatedAt: new Date(baseTime + 200_000),
      })
      .returning();

    const [rejectedBill] = await db
      .insert(schema.sessionBills)
      .values({
        restaurantId: eligibleRestaurantId,
        sessionId: rejectedSess.id,
        billNumber: "BILL-REJ-1",
        customerPhone: phone,
        subtotal: 150,
        tax: 0,
        total: 150,
        status: "sent",
        sentAt: new Date(baseTime + 190_000),
        verifiedAt: new Date(baseTime + 195_000),
      })
      .returning();
    expect(rejectedBill.id).toBeGreaterThan(0);

    const [rejectedOrder] = await db
      .insert(schema.orders)
      .values({
        restaurantId: eligibleRestaurantId,
        sessionId: rejectedSess.id,
        customerName: "Riya",
        customerPhone: phone,
        subtotal: 150,
        tax: 0,
        total: 150,
        status: "completed",
        paymentStatus: "awaiting_verification",
        createdAt: new Date(baseTime + 5_000),
        updatedAt: new Date(baseTime + 6_000),
      })
      .returning();

    // 3. Cancelled order inside a CLOSED/PAID session (even with paymentStatus='paid' mirroring owner.ts bug) -> History ONLY
    const [closedCancelledSess] = await db
      .insert(schema.tableSessions)
      .values({
        restaurantId: eligibleRestaurantId,
        tableNumber: "T2",
        sessionType: "dine_in",
        customerPhone: phone,
        status: "closed",
        updatedAt: new Date(baseTime + 500_000),
      })
      .returning();

    const [cancelledInClosedOrder] = await db
      .insert(schema.orders)
      .values({
        restaurantId: eligibleRestaurantId,
        sessionId: closedCancelledSess.id,
        tableNumber: "T2",
        customerName: "Riya",
        customerPhone: phone,
        subtotal: 100,
        tax: 0,
        total: 100,
        status: "cancelled",
        paymentStatus: "paid",
        createdAt: new Date(baseTime + 10_000),
        updatedAt: new Date(baseTime + 10_000),
      })
      .returning();

    // 4. payment_failed legacy order -> History ONLY
    const [failedOrder] = await db
      .insert(schema.orders)
      .values({
        restaurantId: eligibleRestaurantId,
        sessionId: null,
        customerName: "Riya",
        customerPhone: phone,
        subtotal: 120,
        tax: 0,
        total: 120,
        status: "payment_failed",
        paymentStatus: "unpaid",
        createdAt: new Date(baseTime + 11_000),
        updatedAt: new Date(baseTime + 11_000),
      })
      .returning();

    // 5. Legacy completed+paid order vs legacy completed+unpaid order
    const [legacyPaidInactive] = await db
      .insert(schema.orders)
      .values({
        restaurantId: inactiveRestaurantId, // Now-inactive restaurant! History & Recent must keep it
        sessionId: null,
        customerName: "Riya",
        customerPhone: phone,
        subtotal: 220,
        tax: 0,
        total: 220,
        status: "completed",
        paymentStatus: "paid",
        paidAt: new Date(baseTime + 90_000_000), // Very recent settlement despite old createdAt!
        createdAt: new Date(baseTime - 500_000),
        updatedAt: new Date(baseTime + 90_000_000),
      })
      .returning();

    const [legacyUnpaidOrder] = await db
      .insert(schema.orders)
      .values({
        restaurantId: eligibleRestaurantId,
        sessionId: null,
        customerName: "Riya",
        customerPhone: phone,
        subtotal: 90,
        tax: 0,
        total: 90,
        status: "completed",
        paymentStatus: "unpaid",
        createdAt: new Date(baseTime + 12_000),
        updatedAt: new Date(baseTime + 12_000),
      })
      .returning();

    // 6. Insert 55 settled session orders (some at zeroLimit/expired/suspended restaurants) to verify:
    //    - Recent Orders strictly caps at 10 newest by bill verifiedAt (not createdAt)
    //    - History paginates cleanly beyond 50 total rows
    const settledOrderIds: number[] = [];
    for (let i = 1; i <= 55; i++) {
      const targetRestId = i === 55 ? zeroLimitRestaurantId : eligibleRestaurantId;
      // Deliberately invert settlement order vs creation time for i=54 vs i=55:
      // i=55 created earlier than i=54, but verified LATER so i=55 must be #2 (after legacyPaidInactive)
      const createdOffset = i * 1000;
      const verifiedOffset = i === 55 ? 80_000_000 : i * 100_000;

      const [sess] = await db
        .insert(schema.tableSessions)
        .values({
          restaurantId: targetRestId,
          tableNumber: null,
          sessionType: "takeaway",
          customerPhone: phone,
          status: "closed",
          createdAt: new Date(baseTime + createdOffset),
          updatedAt: new Date(baseTime + verifiedOffset),
        })
        .returning();

      await db.insert(schema.sessionBills).values({
        restaurantId: targetRestId,
        sessionId: sess.id,
        billNumber: `BILL-SETTLED-${i}`,
        customerPhone: phone,
        subtotal: 100 + i,
        tax: 0,
        total: 100 + i,
        status: "paid",
        verifiedAt: new Date(baseTime + verifiedOffset),
        createdAt: new Date(baseTime + createdOffset),
        updatedAt: new Date(baseTime + verifiedOffset),
      });

      const [ord] = await db
        .insert(schema.orders)
        .values({
          restaurantId: targetRestId,
          sessionId: sess.id,
          customerName: "Riya",
          customerPhone: phone,
          subtotal: 100 + i,
          tax: 0,
          total: 100 + i,
          status: "completed",
          paymentStatus: "paid",
          createdAt: new Date(baseTime + createdOffset),
          updatedAt: new Date(baseTime + verifiedOffset),
        })
        .returning();
      settledOrderIds.push(ord.id);
    }

    const page1 = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/customer/orders/segmented?phone=${queryPhone}&page=1&limit=20`,
    );
    expect(page1.status).toBe(200);

    // Current Orders should contain activeOrder1, activeOrder2, rejectedOrder, legacyUnpaidOrder (and no cancelled/failed/settled)
    const currentIds = (page1.body.currentOrders as Array<{ id: number }>).map((o) => o.id);
    expect(currentIds).toEqual(
      expect.arrayContaining([activeOrder1.id, activeOrder2.id, rejectedOrder.id, legacyUnpaidOrder.id]),
    );
    expect(currentIds).toHaveLength(4);
    expect(currentIds).not.toContain(cancelledInClosedOrder.id);
    expect(currentIds).not.toContain(failedOrder.id);

    const rejectedDto = (page1.body.currentOrders as Array<any>).find((o) => o.id === rejectedOrder.id);
    expect(rejectedDto.sessionBill?.status).toBe("sent");
    expect(rejectedDto.sessionBill?.verifiedAt).toBeTruthy();

    // Recent Orders strictly latest 10 completed, sorted by completion/settlement timestamp DESC
    const recent = page1.body.recentOrders as Array<{ id: number; completedAt: string }>;
    expect(recent).toHaveLength(10);
    // First must be legacyPaidInactive (verified at +90M despite earliest createdAt), second must be settledOrderIds[54] (+80M)
    expect(recent[0].id).toBe(legacyPaidInactive.id);
    expect(recent[1].id).toBe(settledOrderIds[54]); // i=55 (from zeroLimitRestaurantId)
    expect(recent.map((o) => o.id)).not.toContain(cancelledInClosedOrder.id);
    expect(recent.map((o) => o.id)).not.toContain(failedOrder.id);

    // Verify monotonically descending completedAt timestamps
    for (let idx = 1; idx < recent.length; idx++) {
      expect(Date.parse(recent[idx - 1].completedAt)).toBeGreaterThanOrEqual(
        Date.parse(recent[idx].completedAt),
      );
    }

    // History total = 4 current + 1 cancelled + 1 payment_failed + 1 legacyPaidInactive + 55 settled = 62 (> 50)
    expect(page1.body.counts.historyTotal).toBe(62);
    expect(page1.body.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 62,
      totalPages: 4,
      hasMore: true,
    });
    expect(page1.body.historyOrders).toHaveLength(20);

    // Check last page includes the oldest historical orders including cancelled/failed/legacyPaidInactive
    const page4 = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/customer/orders/segmented?phone=${queryPhone}&page=4&limit=20`,
    );
    expect(page4.status).toBe(200);
    expect(page4.body.pagination).toEqual({
      page: 4,
      limit: 20,
      total: 62,
      totalPages: 4,
      hasMore: false,
    });
    expect(page4.body.historyOrders).toHaveLength(2);

    // Confirm cancelled and payment_failed are both present across history pages
    const page3 = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/customer/orders/segmented?phone=${queryPhone}&page=3&limit=20`,
    );
    const allHistoryIds = [
      ...page1.body.historyOrders,
      ...(await reqJson(baseUrl, "GET", `/api/menu/customer/orders/segmented?phone=${queryPhone}&page=2&limit=20`)).body.historyOrders,
      ...page3.body.historyOrders,
      ...page4.body.historyOrders,
    ].map((o: any) => o.id);
    expect(allHistoryIds).toContain(cancelledInClosedOrder.id);
    expect(allHistoryIds).toContain(failedOrder.id);
    expect(allHistoryIds).toContain(legacyPaidInactive.id);
  });
});
