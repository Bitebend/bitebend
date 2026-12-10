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
  process.env["SESSION_SECRET"] = "test-phone-search-secret-0123456789";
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
import { generateStaffToken } from "../lib/staffToken";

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

describe("Owner Read-Only Phone-Number Order Search", () => {
  let server: http.Server;
  let baseUrl = "";
  let db: ReturnType<typeof drizzle<typeof schema>>;

  let owner1Token = "";
  let rest1Id = 0;
  let rest1ItemId = 0;
  let rest1TableId = 0;
  let rest1RoomId = 0;

  let owner2Token = "";
  let rest2Id = 0;
  let rest2ItemId = 0;

  let waiterToken = "";
  let chefToken = "";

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

    // Tenant 1: Hotel
    const r1 = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Owner One",
      email: "owner1-search@test.com",
      password: "Password123!",
      restaurantName: "Hotel Search One",
      restaurantPhone: "9810000001",
      restaurantAddress: "10 Marine Drive",
      restaurantCity: "Mumbai",
      cuisineType: "multi_cuisine",
      businessType: "hotel",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(r1.status).toBe(201);
    owner1Token = r1.body.token;
    rest1Id = r1.body.user.restaurantId;

    await db
      .update(schema.restaurants)
      .set({ subscriptionStatus: "active", customerLimit: 1000, isActive: true, approvalStatus: "approved", taxPercent: 0, seatingLabel: "Table" })
      .where(eq(schema.restaurants.id, rest1Id));

    const [cat1] = await db.insert(schema.menuCategories).values({ restaurantId: rest1Id, name: "Cat", displayOrder: 1, isActive: true }).returning();
    const [it1] = await db.insert(schema.menuItems).values({ restaurantId: rest1Id, categoryId: cat1.id, name: "Masala Dosa", price: 150, isVeg: true, isAvailable: true }).returning();
    rest1ItemId = it1.id;

    const [t1] = await db.insert(schema.restaurantTables).values({ restaurantId: rest1Id, tableNumber: "D1", isOccupied: false }).returning();
    rest1TableId = t1.id;

    const fRes = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "F1", floorNumber: 1 }, { Authorization: `Bearer ${owner1Token}` });
    const rmRes = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: fRes.body.id, roomNumber: "301" }, { Authorization: `Bearer ${owner1Token}` });
    rest1RoomId = rmRes.body.id;

    await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId: rest1RoomId, customerPhone: "9876543210", guestName: "Search Guest", roomPhoneLock: false },
      { Authorization: `Bearer ${owner1Token}` },
    );

    const [staffRow] = await db
      .insert(schema.restaurantStaff)
      .values({ restaurantId: rest1Id, name: "Waiter 1", role: "waiter", isActive: true })
      .returning();
    waiterToken = generateStaffToken({
      staffId: staffRow.id,
      restaurantId: rest1Id,
      role: "waiter",
      tokenVersion: staffRow.tokenVersion,
    });

    const [chefRow] = await db
      .insert(schema.restaurantStaff)
      .values({ restaurantId: rest1Id, name: "Chef 1", role: "chef", isActive: true })
      .returning();
    chefToken = generateStaffToken({
      staffId: chefRow.id,
      restaurantId: rest1Id,
      role: "chef",
      tokenVersion: chefRow.tokenVersion,
    });

    // Tenant 2
    const r2 = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Owner Two",
      email: "owner2-search@test.com",
      password: "Password123!",
      restaurantName: "Other Bistro",
      restaurantPhone: "9820000002",
      restaurantAddress: "20 FC Road",
      restaurantCity: "Pune",
      cuisineType: "cafe",
      businessType: "restaurant",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(r2.status).toBe(201);
    owner2Token = r2.body.token;
    rest2Id = r2.body.user.restaurantId;
    await db
      .update(schema.restaurants)
      .set({ subscriptionStatus: "active", customerLimit: 1000, isActive: true, approvalStatus: "approved", taxPercent: 0 })
      .where(eq(schema.restaurants.id, rest2Id));

    const [cat2] = await db.insert(schema.menuCategories).values({ restaurantId: rest2Id, name: "Cat2", displayOrder: 1, isActive: true }).returning();
    const [it2] = await db.insert(schema.menuItems).values({ restaurantId: rest2Id, categoryId: cat2.id, name: "Coffee", price: 100, isVeg: true, isAvailable: true }).returning();
    rest2ItemId = it2.id;

    // Seed orders for +91 9876543210 across room_service, dine_in, takeaway in Tenant 1 + one in Tenant 2
    await reqJson(baseUrl, "POST", `/api/menu/${rest1Id}/orders`, {
      orderMode: "room_service",
      hotelRoomId: rest1RoomId,
      customerName: "Search Guest RS",
      customerPhone: "+91 98765-43210",
      items: [{ menuItemId: rest1ItemId, quantity: 1 }],
    });
    await reqJson(baseUrl, "POST", `/api/menu/${rest1Id}/orders`, {
      orderMode: "dine_in",
      tableId: rest1TableId,
      tableNumber: "D1",
      linkToHotelStay: true,
      customerName: "Search Guest Dine",
      customerPhone: "09876543210",
      items: [{ menuItemId: rest1ItemId, quantity: 2 }],
    });
    const tk = await reqJson(baseUrl, "POST", `/api/menu/${rest1Id}/orders`, {
      orderMode: "takeaway",
      customerName: "Search Guest TK",
      customerPhone: "9876543210",
      items: [{ menuItemId: rest1ItemId, quantity: 1 }],
    });
    // Mark takeaway order paid & inject screenshot blob to confirm search omits blob
    await db
      .update(schema.orders)
      .set({ paymentStatus: "paid", paymentScreenshotUrl: "data:image/png;base64,SECRETBLOBDATA" })
      .where(eq(schema.orders.id, tk.body.id));

    // Tenant 2 order with the SAME customer phone
    await reqJson(baseUrl, "POST", `/api/menu/${rest2Id}/orders`, {
      orderMode: "takeaway",
      customerName: "Cross Tenant Customer",
      customerPhone: "9876543210",
      items: [{ menuItemId: rest2ItemId, quantity: 1 }],
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("enforces owner-only auth and minimum 4-digit query length", async () => {
    const unauth = await reqJson(baseUrl, "GET", "/api/owner/orders/search-by-phone?phone=3210");
    expect(unauth.status).toBe(401);

    const staffAttempt = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/orders/search-by-phone?phone=3210",
      undefined,
      { Authorization: `Bearer ${waiterToken}` },
    );
    expect([401, 403]).toContain(staffAttempt.status);

    const tooShort = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/orders/search-by-phone?phone=321",
      undefined,
      { Authorization: `Bearer ${owner1Token}` },
    );
    expect(tooShort.status).toBe(400);
    expect(tooShort.body.code).toBe("PHONE_QUERY_TOO_SHORT");
  });

  it("matches normalized phone variants and 4-digit suffixes, masks by default, supports reveal/filters/pagination, excludes screenshot blobs, and isolates tenants", async () => {
    // 4-digit suffix search
    const suffixRes = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/orders/search-by-phone?phone=3210&limit=2&page=1",
      undefined,
      { Authorization: `Bearer ${owner1Token}` },
    );
    expect(suffixRes.status).toBe(200);
    expect(suffixRes.body.total).toBe(3);
    expect(suffixRes.body.totalPages).toBe(2);
    expect(suffixRes.body.orders).toHaveLength(2);
    expect(suffixRes.body.summary).toEqual({
      totalOrders: 3,
      paidOrders: 1,
      unpaidOrders: 2,
      totalRevenue: 600,
    });
    for (const o of suffixRes.body.orders) {
      expect(o.customerPhone).toBeNull();
      expect(o.customerPhoneMasked).toMatch(/^[•*]+3210$/);
      expect(o.paymentScreenshotUrl).toBeUndefined();
      expect(o.customerName).not.toBe("Cross Tenant Customer");
    }

    // Reveal full phone + filter by orderMode=takeaway
    const revealedRes = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/orders/search-by-phone?phone=%2B91%2098765-43210&orderMode=takeaway&reveal=true",
      undefined,
      { Authorization: `Bearer ${owner1Token}` },
    );
    expect(revealedRes.status).toBe(200);
    expect(revealedRes.body.total).toBe(1);
    expect(revealedRes.body.orders[0].customerPhone).toBe("919876543210");
    expect(revealedRes.body.orders[0].hasScreenshot).toBe(true);
    expect(JSON.stringify(revealedRes.body)).not.toContain("SECRETBLOBDATA");

    // Tenant 2 owner sees only Tenant 2's order
    const t2Res = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/orders/search-by-phone?phone=3210&reveal=true",
      undefined,
      { Authorization: `Bearer ${owner2Token}` },
    );
    expect(t2Res.status).toBe(200);
    expect(t2Res.body.total).toBe(1);
    expect(t2Res.body.orders[0].customerName).toBe("Cross Tenant Customer");
  });

  it("serves order screenshot only via dedicated owner-only tenant-isolated endpoint and returns 404 when missing", async () => {
    const searchRes = await reqJson(
      baseUrl,
      "GET",
      "/api/owner/orders/search-by-phone?phone=3210",
      undefined,
      { Authorization: `Bearer ${owner1Token}` },
    );
    expect(searchRes.status).toBe(200);
    const withScreenshot = searchRes.body.orders.find((o: any) => o.orderMode === "takeaway");
    const withoutScreenshot = searchRes.body.orders.find((o: any) => o.orderMode === "room_service");
    expect(withScreenshot).toBeTruthy();
    expect(withoutScreenshot).toBeTruthy();
    expect(withScreenshot.hasScreenshot).toBe(true);
    expect(withoutScreenshot.hasScreenshot).toBe(false);

    // Unauthenticated, Waiter, and Chef are denied
    const unauth = await reqJson(baseUrl, "GET", `/api/owner/orders/${withScreenshot.id}/screenshot`);
    expect(unauth.status).toBe(401);

    const waiterRes = await reqJson(
      baseUrl,
      "GET",
      `/api/owner/orders/${withScreenshot.id}/screenshot`,
      undefined,
      { Authorization: `Bearer ${waiterToken}` },
    );
    expect([401, 403]).toContain(waiterRes.status);

    const chefRes = await reqJson(
      baseUrl,
      "GET",
      `/api/owner/orders/${withScreenshot.id}/screenshot`,
      undefined,
      { Authorization: `Bearer ${chefToken}` },
    );
    expect([401, 403]).toContain(chefRes.status);

    // Cross-tenant owner gets 404
    const crossTenantRes = await reqJson(
      baseUrl,
      "GET",
      `/api/owner/orders/${withScreenshot.id}/screenshot`,
      undefined,
      { Authorization: `Bearer ${owner2Token}` },
    );
    expect(crossTenantRes.status).toBe(404);

    // Same-tenant owner receives screenshotUrl
    const okRes = await reqJson(
      baseUrl,
      "GET",
      `/api/owner/orders/${withScreenshot.id}/screenshot`,
      undefined,
      { Authorization: `Bearer ${owner1Token}` },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body.orderId).toBe(withScreenshot.id);
    expect(okRes.body.screenshotUrl).toBe("data:image/png;base64,SECRETBLOBDATA");

    // Order without screenshot returns 404
    const missingRes = await reqJson(
      baseUrl,
      "GET",
      `/api/owner/orders/${withoutScreenshot.id}/screenshot`,
      undefined,
      { Authorization: `Bearer ${owner1Token}` },
    );
    expect(missingRes.status).toBe(404);
  });
});
