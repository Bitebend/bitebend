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
  process.env["SESSION_SECRET"] = "test-final-targeted-fixes-secret-0123456789";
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
import { generateToken } from "../lib/token";

async function reqJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any; setCookie: string | null }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      "Content-Type": "application/json",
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
  return { status: res.status, body: parsed, setCookie: res.headers.get("set-cookie") };
}

describe("Final Targeted Fixes Regression Suite", () => {
  let server: http.Server;
  let baseUrl = "";
  let db: ReturnType<typeof drizzle<typeof schema>>;

  let restId = 0;
  let restSlug = "";
  let restOwnerToken = "";
  let restMenuItemId = 0;
  let restTable1Id = 0;

  let hotelId = 0;
  let hotelSlug = "";
  let hotelOwnerToken = "";
  let hotelMenuItemId = 0;
  let hotelRoomId = 0;

  let otherRestTableId = 0;
  let partnerToken = "";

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
      const statements = sqlContent
        .split("--> statement-breakpoint")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const stmt of statements) {
        try {
          await memClient.exec(stmt);
        } catch {
          // Ignore idempotent migration re-runs
        }
      }
    }

    db = drizzle(memClient, { schema });
    const futureExpiry = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    // 1. Ordinary Restaurant setup
    const [rest] = await db
      .insert(schema.restaurants)
      .values({
        name: "Bistro Regression",
        slug: "bistro-regression",
        cuisineType: "multi_cuisine",
        businessType: "restaurant",
        city: "Pune",
        phone: "9988776655",
        email: "bistro-reg@test.local",
        approvalStatus: "approved",
        isActive: true,
        subscriptionStatus: "active",
        customerLimit: 100,
        subscriptionExpiresAt: futureExpiry,
        seatingLabel: "Table",
      })
      .returning();
    restId = rest.id;
    restSlug = rest.slug;

    const [restOwner] = await db
      .insert(schema.users)
      .values({
        name: "Rest Owner",
        email: "bistro-reg@test.local",
        passwordHash: "unused",
        role: "owner",
        restaurantId: restId,
      })
      .returning();
    restOwnerToken = generateToken({ userId: restOwner.id, role: "owner", email: restOwner.email });

    const [restCat] = await db
      .insert(schema.menuCategories)
      .values({ restaurantId: restId, name: "Mains", displayOrder: 1, isActive: true })
      .returning();
    const [restItem] = await db
      .insert(schema.menuItems)
      .values({
        restaurantId: restId,
        categoryId: restCat.id,
        name: "Masala Dosa",
        price: 150,
        isAvailable: true,
        isVeg: true,
      })
      .returning();
    restMenuItemId = restItem.id;

    const [restTbl] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId: restId, tableNumber: "Table 1", isOccupied: false })
      .returning();
    restTable1Id = restTbl.id;

    // 2. Hotel setup + checked-in guest
    const [hotel] = await db
      .insert(schema.restaurants)
      .values({
        name: "Grand Regression Hotel",
        slug: "grand-reg-hotel",
        cuisineType: "hotel_kitchen",
        businessType: "hotel",
        city: "Mumbai",
        phone: "9988776644",
        email: "hotel-reg@test.local",
        approvalStatus: "approved",
        isActive: true,
        subscriptionStatus: "active",
        customerLimit: 100,
        subscriptionExpiresAt: futureExpiry,
        seatingLabel: "Table",
      })
      .returning();
    hotelId = hotel.id;
    hotelSlug = hotel.slug;

    const [hotelOwner] = await db
      .insert(schema.users)
      .values({
        name: "Hotel Owner",
        email: "hotel-reg@test.local",
        passwordHash: "unused",
        role: "owner",
        restaurantId: hotelId,
      })
      .returning();
    hotelOwnerToken = generateToken({ userId: hotelOwner.id, role: "owner", email: hotelOwner.email });

    const [hotelCat] = await db
      .insert(schema.menuCategories)
      .values({ restaurantId: hotelId, name: "Breakfast", displayOrder: 1, isActive: true })
      .returning();
    const [hotelItem] = await db
      .insert(schema.menuItems)
      .values({
        restaurantId: hotelId,
        categoryId: hotelCat.id,
        name: "Club Sandwich",
        price: 220,
        isAvailable: true,
        isVeg: true,
      })
      .returning();
    hotelMenuItemId = hotelItem.id;

    const [floor] = await db
      .insert(schema.hotelFloors)
      .values({ restaurantId: hotelId, name: "Floor 1", floorNumber: 1, isActive: true })
      .returning();
    const [room] = await db
      .insert(schema.hotelRooms)
      .values({ restaurantId: hotelId, floorId: floor.id, roomNumber: "101", isActive: true })
      .returning();
    hotelRoomId = room.id;

    // 3. Another restaurant table for cross-tenant test
    const [otherRest] = await db
      .insert(schema.restaurants)
      .values({
        name: "Other Bistro",
        slug: "other-bistro-reg",
        cuisineType: "multi_cuisine",
        businessType: "restaurant",
        city: "Delhi",
        phone: "9988776633",
        email: "other-reg@test.local",
        approvalStatus: "approved",
        isActive: true,
        subscriptionStatus: "active",
        customerLimit: 50,
        subscriptionExpiresAt: futureExpiry,
        seatingLabel: "Table",
      })
      .returning();
    const [otherTbl] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId: otherRest.id, tableNumber: "T99", isOccupied: false })
      .returning();
    otherRestTableId = otherTbl.id;

    // 4. Partner role user for role isolation check
    const [partnerUser] = await db
      .insert(schema.users)
      .values({
        name: "Partner User",
        email: "partner-reg@test.local",
        passwordHash: "unused",
        role: "partner",
      })
      .returning();
    partnerToken = generateToken({ userId: partnerUser.id, role: "partner", email: partnerUser.email });

    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Check in guest to room 101 now that server is listening
    const checkInRes = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      {
        roomId: hotelRoomId,
        customerName: "Hotel Guest",
        customerPhone: "9876501122",
      },
      { Authorization: `Bearer ${hotelOwnerToken}` },
    );
    expect(checkInRes.status).toBe(201);
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("Fix 1: Registration Consent Enforcement & Hotel/Restaurant Parity", () => {
    it("rejects /api/auth/register when termsAccepted or privacyAccepted is missing or false", async () => {
      const missingConsent = await reqJson(baseUrl, "POST", "/api/auth/register", {
        name: "No Consent",
        email: "noconsent@test.local",
        password: "Password@123",
        restaurantName: "No Consent Cafe",
        restaurantPhone: "9811112222",
        restaurantCity: "Pune",
        cuisineType: "multi_cuisine",
      });
      expect(missingConsent.status).toBe(400);
      expect(missingConsent.body.error).toMatch(/Terms & Privacy Policy/i);

      const partialConsent = await reqJson(baseUrl, "POST", "/api/auth/register", {
        name: "Partial Consent",
        email: "partial@test.local",
        password: "Password@123",
        restaurantName: "Partial Cafe",
        restaurantPhone: "9811112223",
        restaurantCity: "Pune",
        cuisineType: "multi_cuisine",
        termsAccepted: true,
        privacyAccepted: false,
      });
      expect(partialConsent.status).toBe(400);
    });

    it("registers both Restaurant and Hotel successfully with termsAccepted & privacyAccepted and sets local HTTP cookie on 127.0.0.1", async () => {
      const restReg = await reqJson(baseUrl, "POST", "/api/auth/register", {
        name: "Rest Reg Owner",
        email: "rest-consent-ok@test.local",
        password: "Password@123",
        restaurantName: "Consent Bistro",
        restaurantPhone: "9811112233",
        restaurantCity: "Pune",
        cuisineType: "north_indian",
        businessType: "restaurant",
        termsAccepted: true,
        privacyAccepted: true,
      });
      expect(restReg.status).toBe(201);
      expect(restReg.body.user.businessType).toBe("restaurant");
      expect(restReg.body.token).toBeTruthy();
      expect(restReg.setCookie).toBeTruthy();
      expect(restReg.setCookie!).toContain("SameSite=Lax");
      expect(restReg.setCookie!).not.toContain("Secure");

      const hotelReg = await reqJson(baseUrl, "POST", "/api/auth/register", {
        name: "Hotel Reg Owner",
        email: "hotel-consent-ok@test.local",
        password: "Password@123",
        restaurantName: "Consent Grand Hotel",
        restaurantPhone: "9811112244",
        restaurantCity: "Mumbai",
        businessType: "hotel",
        termsAccepted: true,
        privacyAccepted: true,
      });
      expect(hotelReg.status).toBe(201);
      expect(hotelReg.body.user.businessType).toBe("hotel");
      expect(hotelReg.body.token).toBeTruthy();

      const [hotelRow] = await db
        .select()
        .from(schema.restaurants)
        .where(eq(schema.restaurants.id, hotelReg.body.user.restaurantId))
        .limit(1);
      expect(hotelRow.termsAccepted).toBe(true);
      expect(hotelRow.privacyAccepted).toBe(true);
      expect(hotelRow.acceptedAt).toBeInstanceOf(Date);
    });
  });

  describe("Fix 2: Dashboard Active Orders & Pending Orders KPIs", () => {
    it("counts ordered -> preparing -> ready -> completed -> cancelled accurately for Restaurant and Hotel", async () => {
      // Restaurant order lifecycle
      const rStats0 = await reqJson(baseUrl, "GET", "/api/owner/stats", undefined, {
        Authorization: `Bearer ${restOwnerToken}`,
      });
      expect(rStats0.status).toBe(200);
      expect(rStats0.body.activeOrders).toBe(0);
      expect(rStats0.body.pendingOrders).toBe(0);

      const rOrder = await reqJson(baseUrl, "POST", `/api/menu/${restSlug}/orders`, {
        tableId: restTable1Id,
        tableNumber: "Table 1",
        customerName: "KPI Diner",
        customerPhone: "9876540001",
        paymentMethod: "cash",
        items: [{ menuItemId: restMenuItemId, quantity: 1 }],
      });
      expect(rOrder.status).toBe(201);
      expect(rOrder.body.status).toBe("ordered");

      const rStatsOrdered = await reqJson(baseUrl, "GET", "/api/owner/stats", undefined, {
        Authorization: `Bearer ${restOwnerToken}`,
      });
      expect(rStatsOrdered.body.activeOrders).toBe(1);
      expect(rStatsOrdered.body.pendingOrders).toBe(1);
      expect(rStatsOrdered.body.todayOrders).toBe(1);

      await reqJson(
        baseUrl,
        "PUT",
        `/api/owner/orders/${rOrder.body.id}`,
        { status: "preparing" },
        { Authorization: `Bearer ${restOwnerToken}` },
      );
      const rStatsPrep = await reqJson(baseUrl, "GET", "/api/owner/stats", undefined, {
        Authorization: `Bearer ${restOwnerToken}`,
      });
      expect(rStatsPrep.body.activeOrders).toBe(1);
      expect(rStatsPrep.body.pendingOrders).toBe(0);

      await reqJson(
        baseUrl,
        "PUT",
        `/api/owner/orders/${rOrder.body.id}`,
        { status: "ready" },
        { Authorization: `Bearer ${restOwnerToken}` },
      );
      const rStatsReady = await reqJson(baseUrl, "GET", "/api/owner/stats", undefined, {
        Authorization: `Bearer ${restOwnerToken}`,
      });
      expect(rStatsReady.body.activeOrders).toBe(1);
      expect(rStatsReady.body.pendingOrders).toBe(0);

      await reqJson(
        baseUrl,
        "PUT",
        `/api/owner/orders/${rOrder.body.id}`,
        { status: "completed" },
        { Authorization: `Bearer ${restOwnerToken}` },
      );
      const rStatsDone = await reqJson(baseUrl, "GET", "/api/owner/stats", undefined, {
        Authorization: `Bearer ${restOwnerToken}`,
      });
      expect(rStatsDone.body.activeOrders).toBe(0);
      expect(rStatsDone.body.pendingOrders).toBe(0);

      // Clean up walk-in bill/table for restTable1Id after test
      await reqJson(
        baseUrl,
        "POST",
        `/api/owner/sessions/${rOrder.body.sessionId}/bill`,
        {},
        { Authorization: `Bearer ${restOwnerToken}` },
      );
      await reqJson(
        baseUrl,
        "PATCH",
        `/api/owner/sessions/${rOrder.body.sessionId}/bill/mark-paid`,
        {},
        { Authorization: `Bearer ${restOwnerToken}` },
      );

      // Hotel Room Service order -> cancel path
      const hOrder = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        orderMode: "room_service",
        hotelRoomId,
        customerName: "Hotel Guest",
        customerPhone: "9876501122",
        paymentMethod: "cash",
        items: [{ menuItemId: hotelMenuItemId, quantity: 1 }],
      });
      expect(hOrder.status).toBe(201);

      const hStatsOrdered = await reqJson(baseUrl, "GET", "/api/owner/stats", undefined, {
        Authorization: `Bearer ${hotelOwnerToken}`,
      });
      expect(hStatsOrdered.body.activeOrders).toBe(1);
      expect(hStatsOrdered.body.pendingOrders).toBe(1);

      await reqJson(
        baseUrl,
        "PUT",
        `/api/owner/orders/${hOrder.body.id}`,
        { status: "cancelled" },
        { Authorization: `Bearer ${hotelOwnerToken}` },
      );
      const hStatsCancelled = await reqJson(baseUrl, "GET", "/api/owner/stats", undefined, {
        Authorization: `Bearer ${hotelOwnerToken}`,
      });
      expect(hStatsCancelled.body.activeOrders).toBe(0);
      expect(hStatsCancelled.body.pendingOrders).toBe(0);
    });
  });

  describe("Fix 3A: HTTP Authentication for SSE, WhatsApp Status & Secure HTTPS Cookies", () => {
    it("rejects unauthenticated or wrong-role SSE and WhatsApp status calls, and authenticates valid Bearer and local HTTP session cookies", async () => {
      // Unauthenticated
      const unauthSse = await fetch(`${baseUrl}/api/owner/orders/stream`);
      expect(unauthSse.status).toBe(401);
      const unauthWa = await fetch(`${baseUrl}/api/owner/whatsapp/status`);
      expect(unauthWa.status).toBe(401);

      // Wrong role (partner) -> 403
      const partnerSse = await fetch(`${baseUrl}/api/owner/orders/stream`, {
        headers: { Authorization: `Bearer ${partnerToken}` },
      });
      expect(partnerSse.status).toBe(403);
      const partnerWa = await fetch(`${baseUrl}/api/owner/whatsapp/status`, {
        headers: { Authorization: `Bearer ${partnerToken}` },
      });
      expect(partnerWa.status).toBe(403);

      // Bearer token on HTTP -> 200
      const bearerWa = await fetch(`${baseUrl}/api/owner/whatsapp/status`, {
        headers: { Authorization: `Bearer ${restOwnerToken}` },
      });
      expect(bearerWa.status).toBe(200);

      const sseCtrl = new AbortController();
      const bearerSse = await fetch(`${baseUrl}/api/owner/orders/stream`, {
        headers: { Authorization: `Bearer ${restOwnerToken}`, Accept: "text/event-stream" },
        signal: sseCtrl.signal,
      });
      expect(bearerSse.status).toBe(200);
      expect(bearerSse.headers.get("content-type")).toContain("text/event-stream");
      sseCtrl.abort();

      // Cookie-based HTTP auth on 127.0.0.1 via /api/auth/login
      const loginHttp = await reqJson(baseUrl, "POST", "/api/auth/login", {
        email: "rest-consent-ok@test.local",
        password: "Password@123",
      });
      expect(loginHttp.status).toBe(200);
      expect(loginHttp.setCookie).toBeTruthy();
      expect(loginHttp.setCookie!).toContain("SameSite=Lax");
      expect(loginHttp.setCookie!).not.toContain("Secure");
      const cookiePair = loginHttp.setCookie!.split(";")[0];

      const cookieWa = await fetch(`${baseUrl}/api/owner/whatsapp/status`, {
        headers: { Cookie: cookiePair },
      });
      expect(cookieWa.status).toBe(200);

      const cookieCtrl = new AbortController();
      const cookieSse = await fetch(`${baseUrl}/api/owner/orders/stream`, {
        headers: { Cookie: cookiePair, Accept: "text/event-stream" },
        signal: cookieCtrl.signal,
      });
      expect(cookieSse.status).toBe(200);
      cookieCtrl.abort();

      // HTTPS request preserves strict Secure; SameSite=None; Partitioned cookie
      const loginHttps = await reqJson(
        baseUrl,
        "POST",
        "/api/auth/login",
        {
          email: "rest-consent-ok@test.local",
          password: "Password@123",
        },
        {
          "x-forwarded-proto": "https",
          "x-forwarded-host": "staging.bitebend.example",
        },
      );
      expect(loginHttps.status).toBe(200);
      expect(loginHttps.setCookie!).toContain("Secure");
      expect(loginHttps.setCookie!).toContain("SameSite=None");
      expect(loginHttps.setCookie!).toContain("Partitioned");

      // IPv6 loopback HTTP host ([::1]:3000) resolves as localhost for local HTTP cookies
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        const loginIpv6Local = await reqJson(
          baseUrl,
          "POST",
          "/api/auth/login",
          {
            email: "rest-consent-ok@test.local",
            password: "Password@123",
          },
          {
            "x-forwarded-proto": "http",
            "x-forwarded-host": "[::1]:3000",
          },
        );
        expect(loginIpv6Local.status).toBe(200);
        expect(loginIpv6Local.setCookie!).toContain("SameSite=Lax");
        expect(loginIpv6Local.setCookie!).not.toContain("Secure");
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });
  });

  describe("Fix 3B: Direct Dine-In Order API Table Validation", () => {
    it("returns 400 cleanly for missing tableNumber, invalid tableId, invalid tableNumber, and unauthorized table reference", async () => {
      // Missing tableNumber when tableId is provided (formerly caused 500 NOT NULL failure)
      const missingTableNumWithId = await reqJson(baseUrl, "POST", `/api/menu/${restSlug}/orders`, {
        orderMode: "dine_in",
        tableId: restTable1Id,
        customerName: "Direct Caller",
        customerPhone: "9876541111",
        items: [{ menuItemId: restMenuItemId, quantity: 1 }],
      });
      expect(missingTableNumWithId.status).toBe(400);
      expect(missingTableNumWithId.body.code).toBe("MISSING_TABLE_NUMBER");

      // Missing tableNumber with orderMode: dine_in and no tableId
      const missingTableNumOnlyMode = await reqJson(baseUrl, "POST", `/api/menu/${restSlug}/orders`, {
        orderMode: "dine_in",
        customerName: "Direct Caller",
        customerPhone: "9876541111",
        items: [{ menuItemId: restMenuItemId, quantity: 1 }],
      });
      expect(missingTableNumOnlyMode.status).toBe(400);
      expect(missingTableNumOnlyMode.body.code).toBe("MISSING_TABLE_NUMBER");

      // Invalid tableId
      const invalidTableId = await reqJson(baseUrl, "POST", `/api/menu/${restSlug}/orders`, {
        orderMode: "dine_in",
        tableId: "not-a-number",
        tableNumber: "Table 1",
        customerName: "Direct Caller",
        customerPhone: "9876541111",
        items: [{ menuItemId: restMenuItemId, quantity: 1 }],
      });
      expect(invalidTableId.status).toBe(400);
      expect(invalidTableId.body.code).toBe("INVALID_TABLE_ID");

      // Mismatched / invalid tableNumber against tableId
      const mismatchTableNum = await reqJson(baseUrl, "POST", `/api/menu/${restSlug}/orders`, {
        orderMode: "dine_in",
        tableId: restTable1Id,
        tableNumber: "Table 999",
        customerName: "Direct Caller",
        customerPhone: "9876541111",
        items: [{ menuItemId: restMenuItemId, quantity: 1 }],
      });
      expect(mismatchTableNum.status).toBe(400);
      expect(mismatchTableNum.body.code).toBe("INVALID_TABLE_NUMBER");

      // Invalid tableNumber without tableId when property has configured tables
      const unknownTableNum = await reqJson(baseUrl, "POST", `/api/menu/${restSlug}/orders`, {
        orderMode: "dine_in",
        tableNumber: "Table 999",
        customerName: "Direct Caller",
        customerPhone: "9876541111",
        items: [{ menuItemId: restMenuItemId, quantity: 1 }],
      });
      expect(unknownTableNum.status).toBe(400);
      expect(unknownTableNum.body.code).toBe("INVALID_TABLE_NUMBER");

      // Unauthorized cross-restaurant tableId
      const crossTenantTable = await reqJson(baseUrl, "POST", `/api/menu/${restSlug}/orders`, {
        orderMode: "dine_in",
        tableId: otherRestTableId,
        tableNumber: "T99",
        customerName: "Attacker",
        customerPhone: "9876541111",
        items: [{ menuItemId: restMenuItemId, quantity: 1 }],
      });
      expect(crossTenantTable.status).toBe(400);
      expect(crossTenantTable.body.code).toBe("INVALID_TABLE_REFERENCE");
    });

    it("accepts valid available table, rejects occupied table from another phone, and preserves Room Service without physical table", async () => {
      // Valid available table
      const validDineIn = await reqJson(baseUrl, "POST", `/api/menu/${restSlug}/orders`, {
        orderMode: "dine_in",
        tableId: restTable1Id,
        tableNumber: "Table 1",
        customerName: "Guest One",
        customerPhone: "9876542222",
        paymentMethod: "cash",
        items: [{ menuItemId: restMenuItemId, quantity: 1 }],
      });
      expect(validDineIn.status).toBe(201);
      expect(validDineIn.body.tableId).toBe(restTable1Id);
      expect(validDineIn.body.tableNumber).toBe("Table 1");

      // Occupied table by another phone -> 409 TABLE_SESSION_CONFLICT
      const occupiedConflict = await reqJson(baseUrl, "POST", `/api/menu/${restSlug}/orders`, {
        orderMode: "dine_in",
        tableId: restTable1Id,
        tableNumber: "Table 1",
        customerName: "Guest Two",
        customerPhone: "9876543333",
        paymentMethod: "cash",
        items: [{ menuItemId: restMenuItemId, quantity: 1 }],
      });
      expect(occupiedConflict.status).toBe(409);
      expect(occupiedConflict.body.code).toBe("TABLE_SESSION_CONFLICT");

      // Valid Room Service order without physical table
      const roomService = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        orderMode: "room_service",
        hotelRoomId,
        customerName: "Hotel Guest",
        customerPhone: "9876501122",
        paymentMethod: "cash",
        items: [{ menuItemId: hotelMenuItemId, quantity: 1 }],
      });
      expect(roomService.status).toBe(201);
      expect(roomService.body.orderMode).toBe("room_service");
      expect(roomService.body.tableId).toBeNull();
      expect(roomService.body.tableNumber).toBeNull();
    });
  });
});
