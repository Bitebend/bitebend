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
  process.env["SESSION_SECRET"] = "test-hotel-onboarding-auth-secret-0123456789";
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

describe("Phase 1: Hotel/Restaurant Registration & Backend Route Protection", () => {
  let server: http.Server;
  let baseUrl = "";
  let db: ReturnType<typeof drizzle<typeof schema>>;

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
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("1. Defaults to restaurant when businessType is omitted, requires cuisineType for restaurants, and returns businessType on register/login/me", async () => {
    const missingCuisine = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Rest Owner",
      email: "missing-cuisine@rest.test",
      password: "Password123!",
      restaurantName: "No Cuisine Rest",
      restaurantPhone: "9876500011",
      restaurantCity: "Pune",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(missingCuisine.status).toBe(400);

    const invalidType = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Bad Type",
      email: "bad-type@rest.test",
      password: "Password123!",
      restaurantName: "Bad Type",
      restaurantPhone: "9876500012",
      restaurantCity: "Pune",
      cuisineType: "north_indian",
      businessType: "resort",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(invalidType.status).toBe(400);

    const regRes = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Default Rest Owner",
      email: "default-rest@rest.test",
      password: "Password123!",
      restaurantName: "Spice Bistro",
      restaurantPhone: "9876500013",
      restaurantCity: "Pune",
      cuisineType: "north_indian",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(regRes.status).toBe(201);
    expect(regRes.body.user.businessType).toBe("restaurant");

    const [row] = await db
      .select()
      .from(schema.restaurants)
      .where(eq(schema.restaurants.id, regRes.body.user.restaurantId))
      .limit(1);
    expect(row.businessType).toBe("restaurant");
    expect(row.cuisineType).toBe("north_indian");

    const loginRes = await reqJson(baseUrl, "POST", "/api/auth/login", {
      email: "default-rest@rest.test",
      password: "Password123!",
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user.businessType).toBe("restaurant");

    const meRes = await reqJson(baseUrl, "GET", "/api/auth/me", undefined, {
      Authorization: `Bearer ${loginRes.body.token}`,
    });
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.businessType).toBe("restaurant");
  });

  it("2. Registers a hotel WITHOUT cuisineType, preserves partner referral & admin onboarding compatibility, and returns businessType='hotel'", async () => {
    const [partnerUser] = await db
      .insert(schema.users)
      .values({
        name: "Partner One",
        email: "partner1@test.local",
        passwordHash: "hash",
        role: "partner",
      })
      .returning();

    const [partner] = await db
      .insert(schema.partners)
      .values({
        userId: partnerUser.id,
        name: "Partner One",
        email: "partner1@test.local",
        phone: "9988776655",
        referralCode: "BBPHOTEL1",
        status: "active",
      })
      .returning();

    const hotelRegRes = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Hotel Owner",
      email: "hotel-nocuisine@hotel.test",
      password: "Password123!",
      businessType: "hotel",
      restaurantName: "Grand Meridian Hotel",
      restaurantPhone: "9876500021",
      restaurantCity: "Jaipur",
      partnerCode: "BBPHOTEL1",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(hotelRegRes.status).toBe(201);
    expect(hotelRegRes.body.user.businessType).toBe("hotel");

    const [hotelRow] = await db
      .select()
      .from(schema.restaurants)
      .where(eq(schema.restaurants.id, hotelRegRes.body.user.restaurantId))
      .limit(1);
    expect(hotelRow.businessType).toBe("hotel");
    expect(hotelRow.partnerId).toBe(partner.id);
    expect(hotelRow.cuisineType).toBeTruthy();

    const loginRes = await reqJson(baseUrl, "POST", "/api/auth/login", {
      email: "hotel-nocuisine@hotel.test",
      password: "Password123!",
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user.businessType).toBe("hotel");

    const meRes = await reqJson(baseUrl, "GET", "/api/auth/me", undefined, {
      Authorization: `Bearer ${loginRes.body.token}`,
    });
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.businessType).toBe("hotel");
    expect(meRes.body.partnerAttribution).toMatchObject({
      partnerName: "Partner One",
      referralCode: "BBPHOTEL1",
    });

    // Admin restaurants endpoint continues listing hotels and restaurants cleanly
    const [adminUser] = await db
      .insert(schema.users)
      .values({
        name: "Super Admin",
        email: "admin-check@test.local",
        passwordHash: "hash",
        role: "super_admin",
      })
      .returning();
    const adminToken = generateToken({ userId: adminUser.id, role: "super_admin", email: adminUser.email });
    const adminList = await reqJson(baseUrl, "GET", "/api/admin/restaurants", undefined, {
      Authorization: `Bearer ${adminToken}`,
    });
    expect(adminList.status).toBe(200);
    const listedHotel = adminList.body.find((r: any) => r.id === hotelRow.id);
    expect(listedHotel).toBeTruthy();
    expect(listedHotel.businessType).toBe("hotel");
    expect(listedHotel.partnerCode).toBe("BBPHOTEL1");

    // Non-owner roles and unauthenticated callers are denied on hotel owner endpoints
    const unauthHotel = await reqJson(baseUrl, "GET", "/api/owner/hotel/overview");
    expect(unauthHotel.status).toBe(401);
    const adminHotel = await reqJson(baseUrl, "GET", "/api/owner/hotel/overview", undefined, {
      Authorization: `Bearer ${adminToken}`,
    });
    expect(adminHotel.status).toBe(403);
    const partnerToken = generateToken({ userId: partnerUser.id, role: "partner", email: partnerUser.email });
    const partnerHotel = await reqJson(baseUrl, "GET", "/api/owner/hotel/overview", undefined, {
      Authorization: `Bearer ${partnerToken}`,
    });
    expect(partnerHotel.status).toBe(403);
  });

  it("3. Denies restaurant owners on all hotel-specific endpoints (403 HOTEL_MODE_REQUIRED) while allowing PATCH /owner/hotel/settings to enable hotel mode", async () => {
    const restReg = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Plain Rest Owner",
      email: "plain-rest@rest.test",
      password: "Password123!",
      restaurantName: "Curry House",
      restaurantPhone: "9876500031",
      restaurantCity: "Mumbai",
      cuisineType: "north_indian",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(restReg.status).toBe(201);
    const restAuth = { Authorization: `Bearer ${restReg.body.token}` };

    const deniedCalls: Array<[string, string, unknown?]> = [
      ["GET", "/api/owner/hotel/overview"],
      ["POST", "/api/owner/hotel/floors", { name: "Floor 1", floorNumber: 1 }],
      ["PATCH", "/api/owner/hotel/floors/1", { name: "Floor 1" }],
      ["DELETE", "/api/owner/hotel/floors/1"],
      ["POST", "/api/owner/hotel/rooms", { floorId: 1, roomNumber: "101" }],
      ["PATCH", "/api/owner/hotel/rooms/1", { roomNumber: "101" }],
      ["DELETE", "/api/owner/hotel/rooms/1"],
      ["GET", "/api/owner/hotel/stays"],
      ["GET", "/api/owner/hotel/stays/1"],
      ["POST", "/api/owner/hotel/stays/check-in", { roomId: 1, customerPhone: "9876500001" }],
      ["PATCH", "/api/owner/hotel/stays/1/lock", { roomPhoneLock: true }],
      ["PATCH", "/api/owner/hotel/stays/1/reassign-room", { targetRoomId: 2 }],
      ["POST", "/api/owner/hotel/stays/1/settle-combined", {}],
      ["GET", "/api/owner/hotel/stays/1/checkout-summary"],
      ["GET", "/api/owner/hotel/stays/1/settlements"],
      ["POST", "/api/owner/hotel/stays/1/checkout/confirm", { paymentMethod: "cash", paymentStatus: "paid" }],
      ["PATCH", "/api/owner/hotel/stays/1/checkout", {}],
      ["GET", "/api/owner/hotel/analytics?dateRange=30days"],
    ];

    for (const [method, endpoint, body] of deniedCalls) {
      const res = await reqJson(baseUrl, method, endpoint, body, restAuth);
      expect(res.status, `${method} ${endpoint}`).toBe(403);
      expect(res.body.code, `${method} ${endpoint}`).toBe("HOTEL_MODE_REQUIRED");
    }

    // Legitimately enable hotel mode via settings endpoint
    const enableRes = await reqJson(
      baseUrl,
      "PATCH",
      "/api/owner/hotel/settings",
      { businessType: "hotel" },
      restAuth,
    );
    expect(enableRes.status).toBe(200);
    expect(enableRes.body.businessType).toBe("hotel");

    // Now hotel endpoints succeed
    const overviewAfter = await reqJson(baseUrl, "GET", "/api/owner/hotel/overview", undefined, restAuth);
    expect(overviewAfter.status).toBe(200);
    expect(overviewAfter.body.businessType).toBe("hotel");

    const floorRes = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/floors",
      { name: "First Floor", floorNumber: 1 },
      restAuth,
    );
    expect(floorRes.status).toBe(201);

    const roomRes = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/rooms",
      { floorId: floorRes.body.id, roomNumber: "101" },
      restAuth,
    );
    expect(roomRes.status).toBe(201);

    // Check in a guest -> switching back to restaurant must be blocked (409 ACTIVE_HOTEL_STAYS_EXIST)
    const checkInRes = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId: roomRes.body.id, customerPhone: "9876500099", guestName: "Guest" },
      restAuth,
    );
    expect(checkInRes.status).toBe(201);

    const disableBlocked = await reqJson(
      baseUrl,
      "PATCH",
      "/api/owner/hotel/settings",
      { businessType: "restaurant" },
      restAuth,
    );
    expect(disableBlocked.status).toBe(409);
    expect(disableBlocked.body.code).toBe("ACTIVE_HOTEL_STAYS_EXIST");

    // Check out cleanly -> switching back to restaurant succeeds, then hotel endpoints are denied again
    const checkoutRes = await reqJson(
      baseUrl,
      "PATCH",
      `/api/owner/hotel/stays/${checkInRes.body.id}/checkout`,
      {},
      restAuth,
    );
    expect(checkoutRes.status).toBe(200);

    const disableOk = await reqJson(
      baseUrl,
      "PATCH",
      "/api/owner/hotel/settings",
      { businessType: "restaurant" },
      restAuth,
    );
    expect(disableOk.status).toBe(200);
    expect(disableOk.body.businessType).toBe("restaurant");

    const overviewDeniedAgain = await reqJson(baseUrl, "GET", "/api/owner/hotel/overview", undefined, restAuth);
    expect(overviewDeniedAgain.status).toBe(403);
    expect(overviewDeniedAgain.body.code).toBe("HOTEL_MODE_REQUIRED");
  });

  it("4. Blocks reserved route slugs (hotel, menu, scanner, my-orders, restaurant) during registration", async () => {
    const cases: Array<{ name: string; businessType: "restaurant" | "hotel" }> = [
      { name: "Hotel", businessType: "hotel" },
      { name: "Menu", businessType: "restaurant" },
      { name: "Scanner", businessType: "restaurant" },
      { name: "My Orders", businessType: "hotel" },
      { name: "Restaurant", businessType: "restaurant" },
    ];

    const { RESERVED_ROUTE_SLUGS } = await import("../routes/auth");

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const regRes = await reqJson(baseUrl, "POST", "/api/auth/register", {
        name: `Reserved Test ${i}`,
        email: `reserved-${i}@bitebend.local`,
        password: "password123",
        restaurantName: c.name,
        restaurantPhone: `987650100${i}`,
        restaurantAddress: "10 Park Street",
        restaurantCity: "Pune",
        cuisineType: c.businessType === "restaurant" ? "indian" : undefined,
        businessType: c.businessType,
        termsAccepted: true,
        privacyAccepted: true,
      });
      expect(regRes.status).toBe(201);
      const rid = regRes.body.user.restaurantId;
      const [row] = await db
        .select({ slug: schema.restaurants.slug })
        .from(schema.restaurants)
        .where(eq(schema.restaurants.id, rid))
        .limit(1);
      expect(row?.slug).toBeTruthy();
      expect(RESERVED_ROUTE_SLUGS.has(row!.slug)).toBe(false);
    }
  });
});
