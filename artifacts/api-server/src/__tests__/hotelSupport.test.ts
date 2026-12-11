import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  process.env["SESSION_SECRET"] = "test-hotel-session-secret-0123456789abcdef";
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
import { clearHotelOtpTestHook, registerHotelOtpTestHook, type HotelOtpTestHookPayload } from "../lib/hotelService";
import { generateStaffToken } from "../lib/staffToken";

async function reqJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any; setCookies: string[] }> {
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
  const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return { status: res.status, body: parsed, setCookies };
}

describe("Hotel Support End-to-End: Common QR, Floors/Rooms, Phone OTP Lock, Dine-in Stay Link, Reassign, Staff KDS Privacy, Combined Settlement & Analytics", () => {
  let server: http.Server;
  let baseUrl = "";
  let db: ReturnType<typeof drizzle<typeof schema>>;

  let hotelOwnerToken = "";
  let hotelRestaurantId = 0;
  let hotelSlug = "";
  let menuItemBurgerId = 0;
  let menuItemCoffeeId = 0;
  let diningTableId = 0;
  let waiterStaffId = 0;
  let waiterToken = "";
  let chefToken = "";

  let capturedOtps: HotelOtpTestHookPayload[] = [];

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

    registerHotelOtpTestHook((payload) => {
      capturedOtps.push(payload);
    });

    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    clearHotelOtpTestHook();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });

  beforeEach(() => {
    capturedOtps = [];
  });

  it("1. Registers a hotel via /api/auth/register, sets up floors/rooms/common QR cleanly with zero room-specific QR tokens", async () => {
    const regRes = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Hotel Owner",
      email: "owner@grandhotel.local",
      password: "password123",
      restaurantName: "Grand Meridian Hotel",
      restaurantPhone: "9876543210",
      restaurantAddress: "10 MG Road",
      restaurantCity: "Bengaluru",
      cuisineType: "multi_cuisine",
      businessType: "hotel",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(regRes.status).toBe(201);
    hotelOwnerToken = regRes.body.token;
    hotelRestaurantId = regRes.body.user.restaurantId;
    expect(regRes.body.user.businessType).toBe("hotel");

    const [createdHotel] = await db
      .select({ slug: schema.restaurants.slug, businessType: schema.restaurants.businessType })
      .from(schema.restaurants)
      .where(eq(schema.restaurants.id, hotelRestaurantId))
      .limit(1);
    hotelSlug = createdHotel.slug;
    expect(createdHotel.businessType).toBe("hotel");

    // Activate subscription & eligibility in DB for ordering + seed menu items, dining table, waiter & chef
    await db
      .update(schema.restaurants)
      .set({
        isActive: true,
        approvalStatus: "approved",
        subscriptionStatus: "active",
        customerLimit: 200,
        customersUsed: 0,
        subscriptionExpiresAt: new Date(Date.now() + 30 * 86400_000),
        seatingLabel: "Table",
        chefDashboardEnabled: true,
      })
      .where(eq(schema.restaurants.id, hotelRestaurantId));

    const [cat] = await db
      .insert(schema.menuCategories)
      .values({ restaurantId: hotelRestaurantId, name: "All Day", displayOrder: 1, isActive: true })
      .returning();

    const [burger] = await db
      .insert(schema.menuItems)
      .values({
        restaurantId: hotelRestaurantId,
        categoryId: cat.id,
        name: "Club Sandwich",
        price: 300,
        isVeg: true,
        isAvailable: true,
        displayOrder: 1,
      })
      .returning();
    menuItemBurgerId = burger.id;

    const [coffee] = await db
      .insert(schema.menuItems)
      .values({
        restaurantId: hotelRestaurantId,
        categoryId: cat.id,
        name: "Filter Coffee",
        price: 100,
        isVeg: true,
        isAvailable: true,
        displayOrder: 2,
      })
      .returning();
    menuItemCoffeeId = coffee.id;

    const [tableRow] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId: hotelRestaurantId, tableNumber: "T1", area: "Lobby", isOccupied: false })
      .returning();
    diningTableId = tableRow.id;

    const [waiter] = await db
      .insert(schema.restaurantStaff)
      .values({ restaurantId: hotelRestaurantId, name: "Waiter Arjun", role: "waiter", isActive: true })
      .returning();
    waiterStaffId = waiter.id;
    waiterToken = generateStaffToken({ staffId: waiter.id, restaurantId: hotelRestaurantId, role: "waiter", tokenVersion: waiter.tokenVersion });

    const [chef] = await db
      .insert(schema.restaurantStaff)
      .values({ restaurantId: hotelRestaurantId, name: "Chef Meera", role: "chef", isActive: true })
      .returning();
    chefToken = generateStaffToken({ staffId: chef.id, restaurantId: hotelRestaurantId, role: "chef", tokenVersion: chef.tokenVersion });

    const ownerAuth = { Authorization: `Bearer ${hotelOwnerToken}` };

    // Create Floors + duplicate floor name guard
    const f1Res = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "Floor 1", floorNumber: 1 }, ownerAuth);
    expect(f1Res.status).toBe(201);
    const f1Dup = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "Floor 1", floorNumber: 1 }, ownerAuth);
    expect(f1Dup.status).toBe(409);

    const f2Res = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "Floor 2", floorNumber: 2 }, ownerAuth);
    expect(f2Res.status).toBe(201);

    // Create Rooms (101, 102 on Floor 1; 201 on Floor 2) + duplicate room guard
    const r101Res = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: f1Res.body.id, roomNumber: "101", roomType: "Deluxe" }, ownerAuth);
    expect(r101Res.status).toBe(201);
    const r101Dup = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: f2Res.body.id, roomNumber: "101" }, ownerAuth);
    expect(r101Dup.status).toBe(409);

    const r102Res = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: f1Res.body.id, roomNumber: "102", roomType: "Suite" }, ownerAuth);
    expect(r102Res.status).toBe(201);
    const r201Res = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: f2Res.body.id, roomNumber: "201", roomType: "Executive" }, ownerAuth);
    expect(r201Res.status).toBe(201);

    // Floor deletion blocked while it has rooms
    const delFloorBlocked = await reqJson(baseUrl, "DELETE", `/api/owner/hotel/floors/${f1Res.body.id}`, undefined, ownerAuth);
    expect(delFloorBlocked.status).toBe(409);
    expect(delFloorBlocked.body.code).toBe("FLOOR_HAS_ROOMS");

    // Overview returns strictly ONE canonical https://menu.bitebend.in/hotel/:slug commonQrUrl
    // (even when SITE_URL is set to https://www.bitebend.in) and ZERO room-specific QR URLs/tokens
    const prevSiteUrl = process.env["SITE_URL"];
    process.env["SITE_URL"] = "https://www.bitebend.in";
    try {
      const overview = await reqJson(baseUrl, "GET", "/api/owner/hotel/overview", undefined, ownerAuth);
      expect(overview.status).toBe(200);
      expect(overview.body.commonQrUrl).toBe(`https://menu.bitebend.in/hotel/${hotelSlug}`);
      expect(overview.body.commonQrUrl).not.toContain("www.bitebend.in");
      expect(overview.body.commonQrUrl).not.toContain("room");
      for (const room of overview.body.rooms) {
        expect(room.qrCodeUrl).toBeUndefined();
        expect(room.qrToken).toBeUndefined();
      }
    } finally {
      if (prevSiteUrl === undefined) {
        delete process.env["SITE_URL"];
      } else {
        process.env["SITE_URL"] = prevSiteUrl;
      }
    }

    // Settings mode toggle combined <-> separate
    const toggleSep = await reqJson(baseUrl, "PATCH", "/api/owner/hotel/settings", { hotelOrderHandlingMode: "separate" }, ownerAuth);
    expect(toggleSep.status).toBe(200);
    expect(toggleSep.body.hotelOrderHandlingMode).toBe("separate");
    const toggleComb = await reqJson(baseUrl, "PATCH", "/api/owner/hotel/settings", { hotelOrderHandlingMode: "combined" }, ownerAuth);
    expect(toggleComb.status).toBe(200);
    expect(toggleComb.body.hotelOrderHandlingMode).toBe("combined");
  });

  it("2. Enforces sanitized menu hotel metadata, Check-In, OTP verification (when enabled), Room Phone Lock, locked order visibility, Stay-Linked Dine-In, Room Reassign, Staff Privacy, Combined Settlement, Checkout Guard & Zero Double-Count Analytics", async () => {
    const prevOtpFlag = process.env["ENABLE_HOTEL_PHONE_OTP"];
    process.env["ENABLE_HOTEL_PHONE_OTP"] = "true";
    try {
      const ownerAuth = { Authorization: `Bearer ${hotelOwnerToken}` };
      const overviewBefore = await reqJson(baseUrl, "GET", "/api/owner/hotel/overview", undefined, ownerAuth);
      const room101 = overviewBefore.body.rooms.find((r: any) => r.roomNumber === "101");
      const room201 = overviewBefore.body.rooms.find((r: any) => r.roomNumber === "201");
      expect(room101).toBeTruthy();
      expect(room201).toBeTruthy();

      // Check in Guest A ("9876500001") into Room 101 with roomPhoneLock: true
      const guestAPhone10 = "9876500001";
      const otherPhone10 = "9876500002";
      const walkInPhone10 = "9876500003";

      const checkInRes = await reqJson(
        baseUrl,
        "POST",
        "/api/owner/hotel/stays/check-in",
        { roomId: room101.id, customerPhone: guestAPhone10, guestName: "Rohan", roomPhoneLock: true },
        ownerAuth,
      );
      expect(checkInRes.status).toBe(201);
      const stayId = checkInRes.body.id as number;
      expect(checkInRes.body.roomPhoneLock).toBe(true);

      // Block switching businessType from hotel -> restaurant while active stay exists
      const switchBlocked = await reqJson(baseUrl, "PATCH", "/api/owner/hotel/settings", { businessType: "restaurant" }, ownerAuth);
      expect(switchBlocked.status).toBe(409);
      expect(switchBlocked.body.code).toBe("ACTIVE_HOTEL_STAYS_EXIST");

      // Sanitized public menu metadata has zero guest PII
      const publicMenu = await reqJson(baseUrl, "GET", `/api/menu/${hotelSlug}`);
      expect(publicMenu.status).toBe(200);
      expect(publicMenu.body.hotel).toBeTruthy();
      expect(publicMenu.body.hotel.otpRequired).toBe(true);
      expect(publicMenu.body.hotel.rooms.find((r: any) => r.id === room101.id)).toMatchObject({
        isOccupied: true,
        roomPhoneLock: true,
      });
      const publicMenuJson = JSON.stringify(publicMenu.body.hotel);
      expect(publicMenuJson).not.toContain("Rohan");
      expect(publicMenuJson).not.toContain(guestAPhone10);

      // Unverified room service order or check-access is blocked (401 PHONE_VERIFICATION_REQUIRED)
      const unverifiedAccess = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/rooms/${room101.id}/check-access`, {});
      expect(unverifiedAccess.status).toBe(401);
      expect(unverifiedAccess.body.code).toBe("PHONE_VERIFICATION_REQUIRED");

      const unverifiedOrder = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "Intruder",
        customerPhone: guestAPhone10,
        orderMode: "room_service",
        hotelRoomId: room101.id,
        items: [{ menuItemId: menuItemBurgerId, quantity: 1 }],
      });
      expect(unverifiedOrder.status).toBe(401);
      expect(unverifiedOrder.body.code).toBe("PHONE_VERIFICATION_REQUIRED");

      // Verify wrong phone via OTP -> check-access & placeOrder rejected with 403 ROOM_LOCKED_PHONE_MISMATCH
      const otpWrongReq = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/verify-phone/request-otp`, {
        phone: otherPhone10,
        roomId: room101.id,
      });
      expect(otpWrongReq.status).toBe(201);
      const wrongOtpCode = capturedOtps[capturedOtps.length - 1].otp;
      const otpWrongConfirm = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/verify-phone/confirm`, {
        challengeId: otpWrongReq.body.challengeId,
        otp: wrongOtpCode,
        roomId: room101.id,
      });
      expect(otpWrongConfirm.status).toBe(200);
      expect(otpWrongConfirm.body.roomAccess.allowed).toBe(false);
      expect(otpWrongConfirm.body.roomAccess.code).toBe("ROOM_LOCKED_PHONE_MISMATCH");
      const otherProofToken = otpWrongConfirm.body.verificationToken as string;

      const lockedOrderAttempt = await reqJson(
        baseUrl,
        "POST",
        `/api/menu/${hotelSlug}/orders`,
        {
          customerName: "Other Guest",
          customerPhone: otherPhone10,
          orderMode: "room_service",
          hotelRoomId: room101.id,
          items: [{ menuItemId: menuItemBurgerId, quantity: 1 }],
        },
        { "x-customer-phone-token": otherProofToken },
      );
      expect(lockedOrderAttempt.status).toBe(403);
      expect(lockedOrderAttempt.body.code).toBe("ROOM_LOCKED_PHONE_MISMATCH");

      // Verify Guest A via OTP -> allowed & receives activeStay
      const otpGuestReq = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/verify-phone/request-otp`, {
        phone: guestAPhone10,
        roomId: room101.id,
      });
      expect(otpGuestReq.status).toBe(201);
      const guestOtpCode = capturedOtps[capturedOtps.length - 1].otp;

      const otpGuestConfirm = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/verify-phone/confirm`, {
        challengeId: otpGuestReq.body.challengeId,
        otp: guestOtpCode,
        roomId: room101.id,
      });
      expect(otpGuestConfirm.status).toBe(200);
      expect(otpGuestConfirm.body.roomAccess.allowed).toBe(true);
      expect(otpGuestConfirm.body.activeStay.id).toBe(stayId);
      const guestProofToken = otpGuestConfirm.body.verificationToken as string;

      const guestAccess = await reqJson(
        baseUrl,
        "POST",
        `/api/menu/${hotelSlug}/hotel/rooms/${room101.id}/check-access`,
        {},
        { "x-customer-phone-token": guestProofToken },
      );
      expect(guestAccess.status).toBe(200);
      expect(guestAccess.body.allowed).toBe(true);

      // Place Room Service order (300 + 5% tax = 315)
      const rsOrderRes = await reqJson(
        baseUrl,
        "POST",
        `/api/menu/${hotelSlug}/orders`,
        {
          customerName: "Rohan",
          customerPhone: guestAPhone10,
          orderMode: "room_service",
          hotelRoomId: room101.id,
          paymentMethod: "cash",
          items: [{ menuItemId: menuItemBurgerId, quantity: 1 }],
        },
        { "x-customer-phone-token": guestProofToken },
      );
      expect(rsOrderRes.status).toBe(201);
      const rsOrderId = rsOrderRes.body.id as number;
      expect(rsOrderRes.body.orderMode).toBe("room_service");
      expect(rsOrderRes.body.hotelStaySessionId).toBe(stayId);
      expect(rsOrderRes.body.roomNumber).toBe("101");

      // Locked room order hidden from unverified segmented history, visible with proof token
      const segUnverified = await reqJson(baseUrl, "GET", `/api/menu/customer/orders/segmented?phone=${guestAPhone10}`);
      expect(segUnverified.status).toBe(200);
      expect(segUnverified.body.currentOrders.map((o: any) => o.id)).not.toContain(rsOrderId);

      const segVerified = await reqJson(
        baseUrl,
        "GET",
        `/api/menu/customer/orders/segmented?phone=${guestAPhone10}`,
        undefined,
        { "x-customer-phone-token": guestProofToken },
      );
      expect(segVerified.status).toBe(200);
      expect(segVerified.body.currentOrders.map((o: any) => o.id)).toContain(rsOrderId);

      // Place Stay-Linked Dine-In order (100 + 5% tax = 105)
      const stayDineInRes = await reqJson(
        baseUrl,
        "POST",
        `/api/menu/${hotelSlug}/orders`,
        {
          customerName: "Rohan",
          customerPhone: guestAPhone10,
          orderMode: "dine_in",
          tableId: diningTableId,
          tableNumber: "Lobby · T1",
          linkToHotelStay: true,
          paymentMethod: "cash",
          items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }],
        },
        { "x-customer-phone-token": guestProofToken },
      );
      expect(stayDineInRes.status).toBe(201);
      const stayDineInOrderId = stayDineInRes.body.id as number;
      expect(stayDineInRes.body.orderMode).toBe("dine_in");
      expect(stayDineInRes.body.hotelStaySessionId).toBe(stayId);

      // Place Walk-In Takeaway order (unlinked; 100 + 5% tax = 105) and confirm its payment
      const walkInTakeawayRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "Walk In Guest",
        customerPhone: walkInPhone10,
        orderMode: "takeaway",
        paymentMethod: "cash",
        items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }],
      });
      expect(walkInTakeawayRes.status).toBe(201);
      expect(walkInTakeawayRes.body.hotelStaySessionId).toBeNull();
      const takeawayApprove = await reqJson(
        baseUrl,
        "PATCH",
        `/api/owner/orders/${walkInTakeawayRes.body.id}`,
        { paymentStatus: "paid" },
        ownerAuth,
      );
      expect(takeawayApprove.status).toBe(200);

      // Unlock room phone lock -> alternate verified guest can now access room
      const unlockRes = await reqJson(
        baseUrl,
        "PATCH",
        `/api/owner/hotel/stays/${stayId}/lock`,
        { roomPhoneLock: false },
        ownerAuth,
      );
      expect(unlockRes.status).toBe(200);
      expect(unlockRes.body.roomPhoneLock).toBe(false);

      const otherAccessUnlocked = await reqJson(
        baseUrl,
        "POST",
        `/api/menu/${hotelSlug}/hotel/rooms/${room101.id}/check-access`,
        {},
        { "x-customer-phone-token": otherProofToken },
      );
      expect(otherAccessUnlocked.status).toBe(200);
      expect(otherAccessUnlocked.body.allowed).toBe(true);

      // Lock again before reassignment
      await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${stayId}/lock`, { roomPhoneLock: true }, ownerAuth);

      // Room reassignment: 101 -> 201 (Floor 2)
      const reassignRes = await reqJson(
        baseUrl,
        "PATCH",
        `/api/owner/hotel/stays/${stayId}/reassign-room`,
        { targetRoomId: room201.id },
        ownerAuth,
      );
      expect(reassignRes.status).toBe(200);
      expect(reassignRes.body.roomNumber).toBe("201");
      expect(reassignRes.body.floorName).toBe("Floor 2");

      // Assign waiter on both stay orders & verify Chef KDS zero-PII isolation + Waiter dashboard feed
      await db
        .update(schema.orders)
        .set({ assignedWaiterId: waiterStaffId, status: "preparing" })
        .where(eq(schema.orders.id, rsOrderId));
      await db
        .update(schema.orders)
        .set({ assignedWaiterId: waiterStaffId, status: "ready" })
        .where(eq(schema.orders.id, stayDineInOrderId));

      const chefOrdersRes = await reqJson(baseUrl, "GET", "/api/staff/chef/orders", undefined, {
        Authorization: `Bearer ${chefToken}`,
      });
      expect(chefOrdersRes.status).toBe(200);
      const chefRs = chefOrdersRes.body.find((o: any) => o.id === rsOrderId);
      expect(chefRs).toMatchObject({ orderMode: "room_service", roomNumber: "201", floorName: "Floor 2" });
      expect(chefRs.customerPhone).toBeUndefined();
      expect(chefRs.total).toBeUndefined();
      expect(chefRs.subtotal).toBeUndefined();

      const waiterOrdersRes = await reqJson(baseUrl, "GET", "/api/staff/waiter/orders", undefined, {
        Authorization: `Bearer ${waiterToken}`,
      });
      expect(waiterOrdersRes.status).toBe(200);
      const waiterRs = waiterOrdersRes.body.find((o: any) => o.id === rsOrderId);
      expect(waiterRs).toMatchObject({ orderMode: "room_service", roomNumber: "201", floorName: "Floor 2", hotelStaySessionId: stayId });

      // Retired legacy settle-combined returns 410 GONE
      const legacySettleRes = await reqJson(baseUrl, "POST", `/api/owner/hotel/stays/${stayId}/settle-combined`, {}, ownerAuth);
      expect(legacySettleRes.status).toBe(410);
      expect(legacySettleRes.body.code).toBe("LEGACY_SETTLEMENT_RETIRED");

      // Consolidated checkout/confirm rejects while orders are incomplete
      const settleIncomplete = await reqJson(
        baseUrl,
        "POST",
        `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
        { idempotencyKey: "t2-incomplete", paymentMethod: "cash", paymentStatus: "paid" },
        ownerAuth,
      );
      expect(settleIncomplete.status).toBe(409);
      expect(settleIncomplete.body.code).toBe("INCOMPLETE_STAY_ORDERS");

      // Mark both stay orders completed
      await reqJson(baseUrl, "POST", `/api/staff/chef/orders/${rsOrderId}/ready`, {}, { Authorization: `Bearer ${chefToken}` });
      await reqJson(baseUrl, "POST", `/api/staff/waiter/orders/${rsOrderId}/complete`, {}, { Authorization: `Bearer ${waiterToken}` });
      await reqJson(baseUrl, "POST", `/api/staff/waiter/orders/${stayDineInOrderId}/complete`, {}, { Authorization: `Bearer ${waiterToken}` });

      // Checkout blocked before settlement
      const checkoutBlocked = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${stayId}/checkout`, {}, ownerAuth);
      expect(checkoutBlocked.status).toBe(409);
      expect(checkoutBlocked.body.code).toBe("UNSETTLED_STAY_OBLIGATIONS");

      // Inspect two-section summary & confirm single consolidated checkout (315 + 105 = 420)
      const summaryOk = await reqJson(baseUrl, "GET", `/api/owner/hotel/stays/${stayId}/checkout-summary`, undefined, ownerAuth);
      expect(summaryOk.status).toBe(200);
      expect(summaryOk.body.roomServiceSection.total).toBe(315);
      expect(summaryOk.body.dineInSection.total).toBe(105);
      expect(summaryOk.body.totalOutstandingAmount).toBe(420);

      const settleOk = await reqJson(
        baseUrl,
        "POST",
        `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
        { idempotencyKey: "t2-confirm-paid", paymentMethod: "cash", paymentStatus: "paid", expectedTotal: 420 },
        ownerAuth,
      );
      expect(settleOk.status).toBe(200);
      expect(settleOk.body.ok).toBe(true);
      expect(settleOk.body.checkedOut).toBe(true);
      expect(settleOk.body.finalBillNumber).toMatch(/^HCB-/);
      expect(settleOk.body.settlement.settledAmount).toBe(420);

      const stayDetailAfterSettle = await reqJson(baseUrl, "GET", `/api/owner/hotel/stays/${stayId}`, undefined, ownerAuth);
      expect(stayDetailAfterSettle.status).toBe(200);
      expect(stayDetailAfterSettle.body.stay.status).toBe("checked_out");
      expect(stayDetailAfterSettle.body.stay.roomPhoneLock).toBe(false);
      expect(stayDetailAfterSettle.body.paidOrders).toHaveLength(2);
      expect(stayDetailAfterSettle.body.pendingOrders).toHaveLength(0);

      // Zero session_bills rows created for stay
      const stayBills = await db.select().from(schema.sessionBills).where(eq(schema.sessionBills.hotelStaySessionId, stayId));
      expect(stayBills).toHaveLength(0);

      // Hotel analytics: paid-only & zero double-counting invariant
      const analyticsRes = await reqJson(baseUrl, "GET", "/api/owner/hotel/analytics?dateRange=30days", undefined, ownerAuth);
      expect(analyticsRes.status).toBe(200);
      const a = analyticsRes.body;
      expect(a.roomServiceRevenue).toBe(315);
      expect(a.tableDineInRevenue).toBe(105);
      expect(a.stayLinkedDineInRevenue).toBe(105);
      expect(a.walkInDineInRevenue).toBe(0);
      expect(a.takeawayRevenue).toBe(105);
      expect(a.combinedHotelRevenue).toBe(420);
      expect(a.totalPropertyRevenue).toBe(525);
      expect(a.roomServiceRevenue + a.tableDineInRevenue + a.takeawayRevenue).toBe(a.totalPropertyRevenue);
      expect(a.stayLinkedDineInRevenue + a.walkInDineInRevenue).toBe(a.tableDineInRevenue);
    } finally {
      if (prevOtpFlag === undefined) delete process.env["ENABLE_HOTEL_PHONE_OTP"];
      else process.env["ENABLE_HOTEL_PHONE_OTP"] = prevOtpFlag;
    }
  });

  it("3. Fix A (Default OTP-Inactive Mode): allows Room Service & Stay-linked Dine-in without OTP, emits zero OTP challenges/dispatches, enforces Room Phone Lock & device-scoped order privacy", async () => {
    delete process.env["ENABLE_HOTEL_PHONE_OTP"];
    const ownerAuth = { Authorization: `Bearer ${hotelOwnerToken}` };
    const overview = await reqJson(baseUrl, "GET", "/api/owner/hotel/overview", undefined, ownerAuth);
    const room102 = overview.body.rooms.find((r: any) => r.roomNumber === "102");
    expect(room102).toBeTruthy();

    const guestPhone = "9876511111";
    const intruderPhone = "9876522222";
    const checkInRes = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId: room102.id, customerPhone: guestPhone, guestName: "Meera", roomPhoneLock: true },
      ownerAuth,
    );
    expect(checkInRes.status).toBe(201);
    const stayId = checkInRes.body.id as number;

    try {
      // Public menu exposes otpRequired=false cleanly
      const publicMenu = await reqJson(baseUrl, "GET", `/api/menu/${hotelSlug}`);
      expect(publicMenu.status).toBe(200);
      expect(publicMenu.body.hotel.otpRequired).toBe(false);

      // /active-stay does NOT return PHONE_VERIFICATION_REQUIRED when OTP is inactive
      const activeStayRes = await reqJson(baseUrl, "GET", `/api/menu/${hotelSlug}/hotel/active-stay`);
      expect(activeStayRes.status).toBe(200);
      expect(activeStayRes.body.otpRequired).toBe(false);
      expect(activeStayRes.body.activeStay).toBeNull();

      // OTP request & confirm endpoints refuse without sending any WhatsApp/SMS OTP
      const otpDisabledReq = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/verify-phone/request-otp`, {
        phone: guestPhone,
        roomId: room102.id,
      });
      expect(otpDisabledReq.status).toBe(403);
      expect(otpDisabledReq.body.code).toBe("HOTEL_OTP_DISABLED");
      expect(capturedOtps).toHaveLength(0);

      // Locked room blocks wrong phone on check-access & placeOrder
      const wrongAccess = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/rooms/${room102.id}/check-access`, {
        phone: intruderPhone,
      });
      expect(wrongAccess.status).toBe(403);
      expect(wrongAccess.body.code).toBe("ROOM_LOCKED_PHONE_MISMATCH");

      const wrongOrder = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "Intruder",
        customerPhone: intruderPhone,
        orderMode: "room_service",
        hotelRoomId: room102.id,
        items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }],
      });
      expect(wrongOrder.status).toBe(403);
      expect(wrongOrder.body.code).toBe("ROOM_LOCKED_PHONE_MISMATCH");

      // Checked-in phone succeeds cleanly without OTP and receives device-scoped HttpOnly proof cookie
      const rightAccess = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/rooms/${room102.id}/check-access`, {
        phone: guestPhone,
      });
      expect(rightAccess.status).toBe(200);
      expect(rightAccess.body.allowed).toBe(true);

      const rsOrderRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "Meera",
        customerPhone: guestPhone,
        orderMode: "room_service",
        hotelRoomId: room102.id,
        paymentMethod: "cash",
        items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }],
      });
      expect(rsOrderRes.status).toBe(201);
      const rsOrderId = rsOrderRes.body.id as number;
      const rawCookie = rsOrderRes.setCookies.find((c) => c.startsWith("bb_cust_verified="));
      expect(rawCookie).toBeTruthy();
      const deviceCookieHeader = rawCookie!.split(";")[0];

      // Stay-linked dine-in also works without OTP
      const dineInStayRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "Meera",
        customerPhone: guestPhone,
        orderMode: "dine_in",
        tableId: diningTableId,
        tableNumber: "Lobby · T1",
        linkToHotelStay: true,
        paymentMethod: "cash",
        items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }],
      });
      expect(dineInStayRes.status).toBe(201);
      expect(dineInStayRes.body.hotelStaySessionId).toBe(stayId);

      // Security invariant: ?phone= alone from another browser CANNOT inspect locked room orders
      const unauthLookup = await reqJson(baseUrl, "GET", `/api/menu/customer/orders/segmented?phone=${guestPhone}`);
      expect(unauthLookup.status).toBe(200);
      expect(unauthLookup.body.currentOrders.map((o: any) => o.id)).not.toContain(rsOrderId);

      // Genuine browser holding the device cookie sees its own placed Room Service order
      const deviceLookup = await reqJson(
        baseUrl,
        "GET",
        `/api/menu/customer/orders/segmented?phone=${guestPhone}`,
        undefined,
        { Cookie: deviceCookieHeader },
      );
      expect(deviceLookup.status).toBe(200);
      expect(deviceLookup.body.currentOrders.map((o: any) => o.id)).toContain(rsOrderId);

      // Unlock allows another phone cleanly without OTP
      await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${stayId}/lock`, { roomPhoneLock: false }, ownerAuth);
      const unlockedOtherOrder = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "Companion",
        customerPhone: intruderPhone,
        orderMode: "room_service",
        hotelRoomId: room102.id,
        paymentMethod: "cash",
        items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }],
      });
      expect(unlockedOtherOrder.status).toBe(201);
      expect(capturedOtps).toHaveLength(0);
    } finally {
      // Force checkout cleanup so room 102 and dining table are free
      await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${stayId}/checkout`, { force: true }, ownerAuth);
    }
  });

  it("4. Fix B (Combined Settlement Bill Accounting): handles pre-paid orders, earlier session bills, multiple pending orders, failed/cancelled exclusions, and duplicate/concurrent calls accurately", async () => {
    delete process.env["ENABLE_HOTEL_PHONE_OTP"];

    // Create dedicated isolated hotel with taxPercent = 0 for crystal-clear ₹200 / ₹300 bill math
    const regRes = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Billing Hotel Owner",
      email: "billing-hotel@local.test",
      password: "password123",
      restaurantName: "Billing Grand Hotel",
      restaurantPhone: "9876533300",
      restaurantAddress: "1 Billing Plaza",
      restaurantCity: "Pune",
      cuisineType: "multi_cuisine",
      businessType: "hotel",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(regRes.status).toBe(201);
    const auth = { Authorization: `Bearer ${regRes.body.token}` };
    const rid = regRes.body.user.restaurantId as number;

    await db.update(schema.restaurants).set({
      isActive: true,
      approvalStatus: "approved",
      subscriptionStatus: "active",
      customerLimit: 500,
      taxPercent: 0,
      subscriptionExpiresAt: new Date(Date.now() + 30 * 86400_000),
      seatingLabel: "Table",
    }).where(eq(schema.restaurants.id, rid));

    const [cat] = await db.insert(schema.menuCategories).values({ restaurantId: rid, name: "Main", displayOrder: 1, isActive: true }).returning();
    const [item200] = await db.insert(schema.menuItems).values({ restaurantId: rid, categoryId: cat.id, name: "Pasta 200", price: 200, isVeg: true, isAvailable: true, displayOrder: 1 }).returning();
    const [item300] = await db.insert(schema.menuItems).values({ restaurantId: rid, categoryId: cat.id, name: "Platter 300", price: 300, isVeg: true, isAvailable: true, displayOrder: 2 }).returning();
    const [item150] = await db.insert(schema.menuItems).values({ restaurantId: rid, categoryId: cat.id, name: "Salad 150", price: 150, isVeg: true, isAvailable: true, displayOrder: 3 }).returning();
    const [item250] = await db.insert(schema.menuItems).values({ restaurantId: rid, categoryId: cat.id, name: "Bowl 250", price: 250, isVeg: true, isAvailable: true, displayOrder: 4 }).returning();
    const [tbl] = await db.insert(schema.restaurantTables).values({ restaurantId: rid, tableNumber: "B1", isOccupied: false }).returning();
    const fl = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "F1", floorNumber: 1 }, auth);
    const rm1 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: fl.body.id, roomNumber: "301" }, auth);
    const rm2 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: fl.body.id, roomNumber: "302" }, auth);
    const rm3 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: fl.body.id, roomNumber: "303" }, auth);

    // Scenario 1: Individual Payment Independence (Order 1 = ₹200 paid individually via order PATCH, Order 2 = ₹300 pending -> consolidated settles ₹300)
    const stay1 = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", { roomId: rm1.body.id, customerPhone: "9876541001", guestName: "S1", roomPhoneLock: false }, auth);
    const s1o1 = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "S1", customerPhone: "9876541001", orderMode: "dine_in", tableId: tbl.id, tableNumber: "B1", linkToHotelStay: true, paymentMethod: "cash", items: [{ menuItemId: item200.id, quantity: 1 }] });
    const s1o2 = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "S1", customerPhone: "9876541001", orderMode: "room_service", hotelRoomId: rm1.body.id, paymentMethod: "cash", items: [{ menuItemId: item300.id, quantity: 1 }] });
    await db.update(schema.orders).set({ status: "completed" }).where(eq(schema.orders.id, s1o1.body.id));
    await db.update(schema.orders).set({ status: "completed" }).where(eq(schema.orders.id, s1o2.body.id));
    const s1Paid = await reqJson(baseUrl, "PATCH", `/api/owner/orders/${s1o1.body.id}`, { paymentStatus: "paid" }, auth);
    expect(s1Paid.status).toBe(200);

    let rev = await reqJson(baseUrl, "GET", "/api/owner/history/revenue", undefined, auth);
    expect(rev.body.thisMonth).toBe(200);

    const s1Settle = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stay1.body.id}/checkout/confirm`,
      { idempotencyKey: "s1-confirm-1", paymentMethod: "cash", paymentStatus: "paid", expectedTotal: 300 },
      auth,
    );
    expect(s1Settle.status).toBe(200);
    expect(s1Settle.body.settlement.settledAmount).toBe(300);
    expect(s1Settle.body.settlement.previouslyPaidAmount).toBe(200);
    expect(s1Settle.body.settlement.totalPayableAmount).toBe(500);
    rev = await reqJson(baseUrl, "GET", "/api/owner/history/revenue", undefined, auth);
    expect(rev.body.thisMonth).toBe(500); // 200 individual + 300 consolidated

    // Scenario 2: Mid-stay paid RS ₹200 + Later RS ₹300 on same stay/session -> consolidated settles ₹300 (revenue = 1000)
    const stay2 = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", { roomId: rm2.body.id, customerPhone: "9876541002", guestName: "S2", roomPhoneLock: false }, auth);
    const s2o1 = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "S2", customerPhone: "9876541002", orderMode: "room_service", hotelRoomId: rm2.body.id, paymentMethod: "cash", items: [{ menuItemId: item200.id, quantity: 1 }] });
    await db.update(schema.orders).set({ status: "completed" }).where(eq(schema.orders.id, s2o1.body.id));
    const s2o1Paid = await reqJson(baseUrl, "PATCH", `/api/owner/orders/${s2o1.body.id}`, { paymentStatus: "paid" }, auth);
    expect(s2o1Paid.status).toBe(200);
    rev = await reqJson(baseUrl, "GET", "/api/owner/history/revenue", undefined, auth);
    expect(rev.body.thisMonth).toBe(700); // 500 + 200

    const s2o2 = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "S2", customerPhone: "9876541002", orderMode: "room_service", hotelRoomId: rm2.body.id, paymentMethod: "cash", items: [{ menuItemId: item300.id, quantity: 1 }] });
    await db.update(schema.orders).set({ status: "completed" }).where(eq(schema.orders.id, s2o2.body.id));

    const s2Settle = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stay2.body.id}/checkout/confirm`,
      { idempotencyKey: "s2-confirm-1", paymentMethod: "cash", paymentStatus: "paid", expectedTotal: 300 },
      auth,
    );
    expect(s2Settle.status).toBe(200);
    expect(s2Settle.body.settlement.settledAmount).toBe(300);
    expect(s2Settle.body.settlement.previouslyPaidAmount).toBe(200);
    rev = await reqJson(baseUrl, "GET", "/api/owner/history/revenue", undefined, auth);
    expect(rev.body.thisMonth).toBe(1000); // 500 + 200 + 300 — zero double-count, zero lost ₹300!

    // Scenario 3 & 4: Multiple Pending Orders (₹150 + ₹250) + Cancelled & Failed Orders excluded + Independent bill blocked
    const stay3 = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", { roomId: rm3.body.id, customerPhone: "9876541003", guestName: "S3", roomPhoneLock: false }, auth);
    const s3o1 = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "S3", customerPhone: "9876541003", orderMode: "room_service", hotelRoomId: rm3.body.id, paymentMethod: "cash", items: [{ menuItemId: item150.id, quantity: 1 }] });
    const s3o2 = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "S3", customerPhone: "9876541003", orderMode: "dine_in", tableId: tbl.id, tableNumber: "B1", linkToHotelStay: true, paymentMethod: "cash", items: [{ menuItemId: item250.id, quantity: 1 }] });
    const s3Cancelled = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "S3", customerPhone: "9876541003", orderMode: "room_service", hotelRoomId: rm3.body.id, paymentMethod: "cash", items: [{ menuItemId: item300.id, quantity: 1 }] });
    const s3Failed = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "S3", customerPhone: "9876541003", orderMode: "room_service", hotelRoomId: rm3.body.id, paymentMethod: "cash", items: [{ menuItemId: item200.id, quantity: 1 }] });

    await db.update(schema.orders).set({ status: "completed" }).where(eq(schema.orders.id, s3o1.body.id));
    await db.update(schema.orders).set({ status: "completed" }).where(eq(schema.orders.id, s3o2.body.id));
    await db.update(schema.orders).set({ status: "cancelled" }).where(eq(schema.orders.id, s3Cancelled.body.id));
    await db.update(schema.orders).set({ status: "payment_failed" }).where(eq(schema.orders.id, s3Failed.body.id));

    // Attempt to generate per-session bill MUST be blocked
    const genBillRes = await reqJson(baseUrl, "POST", `/api/owner/sessions/${s3o2.body.sessionId}/bill`, {}, auth);
    expect(genBillRes.status).toBe(409);
    expect(genBillRes.body.code).toBe("STAY_SESSION_USES_CONSOLIDATED_BILLING");

    const s3Summary = await reqJson(baseUrl, "GET", `/api/owner/hotel/stays/${stay3.body.id}/checkout-summary`, undefined, auth);
    expect(s3Summary.status).toBe(200);
    expect(s3Summary.body.totalOutstandingAmount).toBe(400); // 150 + 250 (cancelled 300 & failed 200 excluded)

    // Scenario 5: Concurrent checkout confirmation calls settle 400 ONCE and never double-count
    const [concA, concB] = await Promise.all([
      reqJson(baseUrl, "POST", `/api/owner/hotel/stays/${stay3.body.id}/checkout/confirm`, { idempotencyKey: "conc-a", paymentMethod: "cash", paymentStatus: "paid", expectedTotal: 400 }, auth),
      reqJson(baseUrl, "POST", `/api/owner/hotel/stays/${stay3.body.id}/checkout/confirm`, { idempotencyKey: "conc-b", paymentMethod: "cash", paymentStatus: "paid", expectedTotal: 400 }, auth),
    ]);
    const settledOk = [concA, concB].filter((r) => r.status === 200);
    const settledReject = [concA, concB].filter((r) => r.status === 409);
    expect(settledOk).toHaveLength(1);
    expect(settledReject).toHaveLength(1);
    expect(settledOk[0].body.settlement.settledAmount).toBe(400);

    // Replay with the winning key succeeds idempotently; new key rejects with STAY_ALREADY_CHECKED_OUT
    const winningKey = concA.status === 200 ? "conc-a" : "conc-b";
    const replayRes = await reqJson(baseUrl, "POST", `/api/owner/hotel/stays/${stay3.body.id}/checkout/confirm`, { idempotencyKey: winningKey, paymentMethod: "cash", paymentStatus: "paid", expectedTotal: 400 }, auth);
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.idempotentReplay).toBe(true);

    const retryNewKey = await reqJson(baseUrl, "POST", `/api/owner/hotel/stays/${stay3.body.id}/checkout/confirm`, { idempotencyKey: "conc-retry-new", paymentMethod: "cash", paymentStatus: "paid" }, auth);
    expect(retryNewKey.status).toBe(409);
    expect(retryNewKey.body.code).toBe("STAY_ALREADY_CHECKED_OUT");

    rev = await reqJson(baseUrl, "GET", "/api/owner/history/revenue", undefined, auth);
    expect(rev.body.thisMonth).toBe(1400); // 1000 + 400 exactly!

    const billingBills = await db.select().from(schema.sessionBills).where(eq(schema.sessionBills.restaurantId, rid));
    expect(billingBills).toHaveLength(0);
  });

  it("5. Fix C (Order Creation vs Checkout Race Condition): serializes checkout and order creation atomically across all 5 scenarios", async () => {
    delete process.env["ENABLE_HOTEL_PHONE_OTP"];
    const ownerAuth = { Authorization: `Bearer ${hotelOwnerToken}` };
    const overview = await reqJson(baseUrl, "GET", "/api/owner/hotel/overview", undefined, ownerAuth);
    const room102 = overview.body.rooms.find((r: any) => r.roomNumber === "102");
    expect(room102).toBeTruthy();

    // Scenario C1: Order creation completes before checkout -> checkout blocked (409)
    const c1Stay = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", { roomId: room102.id, customerPhone: "9876550001", guestName: "C1", roomPhoneLock: true }, ownerAuth);
    expect(c1Stay.status).toBe(201);
    const c1Order = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "C1", customerPhone: "9876550001", orderMode: "room_service", hotelRoomId: room102.id, paymentMethod: "cash", items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }],
    });
    expect(c1Order.status).toBe(201);
    const c1Checkout = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${c1Stay.body.id}/checkout`, {}, ownerAuth);
    expect(c1Checkout.status).toBe(409);
    expect(c1Checkout.body.code).toBe("UNSETTLED_STAY_OBLIGATIONS");
    await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${c1Stay.body.id}/checkout`, { force: true }, ownerAuth);

    // Scenario C2: Checkout completes before order creation -> order rejected (409 ROOM_NOT_CHECKED_IN)
    const c2Stay = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", { roomId: room102.id, customerPhone: "9876550002", guestName: "C2", roomPhoneLock: true }, ownerAuth);
    expect(c2Stay.status).toBe(201);
    const c2Checkout = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${c2Stay.body.id}/checkout`, {}, ownerAuth);
    expect(c2Checkout.status).toBe(200);
    const c2Order = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "C2", customerPhone: "9876550002", orderMode: "room_service", hotelRoomId: room102.id, paymentMethod: "cash", items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }],
    });
    expect(c2Order.status).toBe(409);
    expect(c2Order.body.code).toBe("ROOM_NOT_CHECKED_IN");

    // Scenario C3 & C5: Concurrent order creation vs checkout + dine-in stay-link rejected after checkout
    const c3Stay = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", { roomId: room102.id, customerPhone: "9876550003", guestName: "C3", roomPhoneLock: true }, ownerAuth);
    expect(c3Stay.status).toBe(201);
    const [raceOrder, raceCheckout] = await Promise.all([
      reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "C3", customerPhone: "9876550003", orderMode: "room_service", hotelRoomId: room102.id, paymentMethod: "cash", items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }],
      }),
      reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${c3Stay.body.id}/checkout`, {}, ownerAuth),
    ]);
    // Mutual exclusion invariant: either checkout won (200 -> order 409) OR order won (201 -> checkout 409)!
    if (raceCheckout.status === 200) {
      expect(raceOrder.status).toBe(409);
    } else {
      expect(raceCheckout.status).toBe(409);
      expect(raceOrder.status).toBe(201);
      await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${c3Stay.body.id}/checkout`, { force: true }, ownerAuth);
    }

    // Verify checked-out stay rejects stay-linked Dine-in too (Scenario C5)
    const afterCheckoutDineIn = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "C3", customerPhone: "9876550003", orderMode: "dine_in", tableId: diningTableId, tableNumber: "Lobby · T1", linkToHotelStay: true, paymentMethod: "cash", items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }],
    });
    expect(afterCheckoutDineIn.status).toBe(404);
    expect(afterCheckoutDineIn.body.code).toBe("NO_ACTIVE_STAY");

    // Scenario C4: Multiple concurrent orders competing with checkout -> zero unsettled orders ever attached to a cleanly checked-out stay
    const c4Stay = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", { roomId: room102.id, customerPhone: "9876550004", guestName: "C4", roomPhoneLock: true }, ownerAuth);
    const [oA, oB, co] = await Promise.all([
      reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, { customerName: "C4", customerPhone: "9876550004", orderMode: "room_service", hotelRoomId: room102.id, paymentMethod: "cash", items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }] }),
      reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, { customerName: "C4", customerPhone: "9876550004", orderMode: "room_service", hotelRoomId: room102.id, paymentMethod: "cash", items: [{ menuItemId: menuItemCoffeeId, quantity: 1 }] }),
      reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${c4Stay.body.id}/checkout`, {}, ownerAuth),
    ]);
    const stayAfterRace = await db.select().from(schema.hotelStaySessions).where(eq(schema.hotelStaySessions.id, c4Stay.body.id));
    const ordersAfterRace = await db.select().from(schema.orders).where(eq(schema.orders.hotelStaySessionId, c4Stay.body.id));
    if (stayAfterRace[0].status === "checked_out") {
      expect(ordersAfterRace.filter((o) => o.paymentStatus !== "paid")).toHaveLength(0);
    } else {
      expect(co.status).toBe(409);
      expect([oA.status, oB.status]).toContain(201);
      await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${c4Stay.body.id}/checkout`, { force: true }, ownerAuth);
    }
  });

  it("6. Fix D (Analytics Source of Truth): counts ONLY verified paid non-cancelled orders, excludes pending/failed/cancelled+paid, deduplicates duplicate payment references, and reconciles categories", async () => {
    delete process.env["ENABLE_HOTEL_PHONE_OTP"];

    const regRes = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Analytics Hotel Owner",
      email: "analytics-hotel@local.test",
      password: "password123",
      restaurantName: "Analytics Crest Hotel",
      restaurantPhone: "9876566600",
      restaurantAddress: "99 Summit Rd",
      restaurantCity: "Mumbai",
      cuisineType: "multi_cuisine",
      businessType: "hotel",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(regRes.status).toBe(201);
    const auth = { Authorization: `Bearer ${regRes.body.token}` };
    const rid = regRes.body.user.restaurantId as number;

    await db.update(schema.restaurants).set({
      isActive: true,
      approvalStatus: "approved",
      subscriptionStatus: "active",
      customerLimit: 500,
      taxPercent: 0,
      upiId: "analytics@upi",
      personalUpiEnabled: true,
      subscriptionExpiresAt: new Date(Date.now() + 30 * 86400_000),
      seatingLabel: "Table",
    }).where(eq(schema.restaurants.id, rid));

    const [cat] = await db.insert(schema.menuCategories).values({ restaurantId: rid, name: "All", displayOrder: 1, isActive: true }).returning();
    const [m100] = await db.insert(schema.menuItems).values({ restaurantId: rid, categoryId: cat.id, name: "Item 100", price: 100, isVeg: true, isAvailable: true, displayOrder: 1 }).returning();
    const [m200] = await db.insert(schema.menuItems).values({ restaurantId: rid, categoryId: cat.id, name: "Item 200", price: 200, isVeg: true, isAvailable: true, displayOrder: 2 }).returning();
    const [m300] = await db.insert(schema.menuItems).values({ restaurantId: rid, categoryId: cat.id, name: "Item 300", price: 300, isVeg: true, isAvailable: true, displayOrder: 3 }).returning();
    const [tbl] = await db.insert(schema.restaurantTables).values({ restaurantId: rid, tableNumber: "A1", isOccupied: false }).returning();
    const fl = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "G", floorNumber: 0 }, auth);
    const rm = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: fl.body.id, roomNumber: "101" }, auth);
    const stay = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", { roomId: rm.body.id, customerPhone: "9876566611", guestName: "Analyst", roomPhoneLock: false }, auth);

    // 1. Completed + Paid Room Service = ₹300
    const rsPaid = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "Analyst", customerPhone: "9876566611", orderMode: "room_service", hotelRoomId: rm.body.id, paymentMethod: "cash", items: [{ menuItemId: m300.id, quantity: 1 }] });
    await db.update(schema.orders).set({ status: "completed", paymentStatus: "paid" }).where(eq(schema.orders.id, rsPaid.body.id));

    // 2. Completed + Pending Room Service (unpaid & awaiting_verification) = ₹200 -> EXCLUDED from revenue!
    const rsPending = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "Analyst", customerPhone: "9876566611", orderMode: "room_service", hotelRoomId: rm.body.id, paymentMethod: "upi", items: [{ menuItemId: m200.id, quantity: 1 }] });
    await db.update(schema.orders).set({ status: "completed", paymentStatus: "awaiting_verification" }).where(eq(schema.orders.id, rsPending.body.id));

    // 3. Completed + Failed (payment_failed status) = ₹100 -> EXCLUDED from revenue & pending!
    const rsFailed = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "Analyst", customerPhone: "9876566611", orderMode: "room_service", hotelRoomId: rm.body.id, paymentMethod: "upi", items: [{ menuItemId: m100.id, quantity: 1 }] });
    await db.update(schema.orders).set({ status: "payment_failed", paymentStatus: "unpaid" }).where(eq(schema.orders.id, rsFailed.body.id));

    // 4. Cancelled + Paid edge case (status='cancelled', paymentStatus='paid') = ₹300 -> EXCLUDED!
    const rsCancelledPaid = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "Analyst", customerPhone: "9876566611", orderMode: "room_service", hotelRoomId: rm.body.id, paymentMethod: "cash", items: [{ menuItemId: m300.id, quantity: 1 }] });
    await db.update(schema.orders).set({ status: "cancelled", paymentStatus: "paid" }).where(eq(schema.orders.id, rsCancelledPaid.body.id));

    // 5. Stay-linked Dine-In Completed + Paid = ₹200
    const diStayPaid = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "Analyst", customerPhone: "9876566611", orderMode: "dine_in", tableId: tbl.id, tableNumber: "A1", linkToHotelStay: true, paymentMethod: "cash", items: [{ menuItemId: m200.id, quantity: 1 }] });
    await db.update(schema.orders).set({ status: "completed", paymentStatus: "paid" }).where(eq(schema.orders.id, diStayPaid.body.id));

    // 6. Duplicate payment reference across two rows (pay_dup_ref_1): counted ONCE (₹100, NOT ₹200)
    const walkInPaid1 = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "Walk1", customerPhone: "9876566622", orderMode: "takeaway", paymentMethod: "upi", items: [{ menuItemId: m100.id, quantity: 1 }] });
    const walkInPaid2 = await reqJson(baseUrl, "POST", `/api/menu/${rid}/orders`, { customerName: "Walk2", customerPhone: "9876566623", orderMode: "takeaway", paymentMethod: "upi", items: [{ menuItemId: m100.id, quantity: 1 }] });
    await db.update(schema.orders).set({ status: "completed", paymentStatus: "paid", razorpayPaymentId: "pay_dup_ref_1" }).where(eq(schema.orders.id, walkInPaid1.body.id));
    await db.update(schema.orders).set({ status: "completed", paymentStatus: "paid", razorpayPaymentId: "pay_dup_ref_1" }).where(eq(schema.orders.id, walkInPaid2.body.id));

    const analyticsRes = await reqJson(baseUrl, "GET", "/api/owner/hotel/analytics?dateRange=30days", undefined, auth);
    expect(analyticsRes.status).toBe(200);
    const a = analyticsRes.body;

    expect(a.roomServiceRevenue).toBe(300);
    expect(a.roomServicePaidRevenue).toBe(300);
    expect(a.roomServicePendingRevenue).toBe(200);
    expect(a.tableDineInRevenue).toBe(200);
    expect(a.stayLinkedDineInRevenue).toBe(200);
    expect(a.walkInDineInRevenue).toBe(0);
    expect(a.takeawayRevenue).toBe(100);
    expect(a.combinedHotelRevenue).toBe(500); // 300 + 200
    expect(a.combinedStayRevenue).toBe(500);
    expect(a.totalPropertyRevenue).toBe(600); // 500 + 100
    expect(a.roomServiceRevenue + a.tableDineInRevenue).toBe(a.combinedHotelRevenue);
    expect(a.combinedHotelRevenue + a.takeawayRevenue).toBe(a.totalPropertyRevenue);
    expect(stay.body.id).toBeGreaterThan(0);
  });

  it("5. Discovery API exposes businessType, hotel/restaurant table QR URLs resolve cleanly, and Express forwards legacy www.bitebend.in/menu/:slug to menu.bitebend.in without hijacking /menu", async () => {
    const discoverRes = await reqJson(baseUrl, "GET", "/api/restaurants/discover");
    expect(discoverRes.status).toBe(200);
    expect(Array.isArray(discoverRes.body.restaurants)).toBe(true);
    const matchedHotel = discoverRes.body.restaurants.find((r: any) => r.slug === hotelSlug);
    if (matchedHotel) {
      expect(matchedHotel.businessType).toBe("hotel");
    }

    // Verify table QR URL builder for both hotel and restaurant (ignoring SITE_URL)
    const { getQrUrl } = await import("../routes/owner");
    const prevSiteUrl = process.env["SITE_URL"];
    const prevMenuUrl = process.env["MENU_URL"];
    const prevReplitDomain = process.env["REPLIT_DEV_DOMAIN"];
    process.env["SITE_URL"] = "https://www.bitebend.in";
    delete process.env["MENU_URL"];
    delete process.env["REPLIT_DEV_DOMAIN"];
    try {
      expect(getQrUrl(hotelSlug, diningTableId, "hotel")).toBe(
        `https://menu.bitebend.in/hotel/${hotelSlug}/table/${diningTableId}`,
      );
      expect(getQrUrl("spice-garden", 2, "restaurant")).toBe(
        "https://menu.bitebend.in/spice-garden/table/2",
      );
    } finally {
      if (prevSiteUrl === undefined) delete process.env["SITE_URL"];
      else process.env["SITE_URL"] = prevSiteUrl;
      if (prevMenuUrl === undefined) delete process.env["MENU_URL"];
      else process.env["MENU_URL"] = prevMenuUrl;
      if (prevReplitDomain === undefined) delete process.env["REPLIT_DEV_DOMAIN"];
      else process.env["REPLIT_DEV_DOMAIN"] = prevReplitDomain;
    }

    const qrRegenRes = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/tables/${diningTableId}/qr`,
      undefined,
      { Authorization: `Bearer ${hotelOwnerToken}` },
    );
    expect(qrRegenRes.status).toBe(200);
    expect(String(qrRegenRes.body.qrCodeUrl || "")).toMatch(/^data:image\/png;base64,/);

    // Helper using node:http so custom Host headers are not stripped by undici/fetch
    const requestWithHost = (urlPath: string, hostHeader: string) =>
      new Promise<{ status: number; location?: string }>((resolve, reject) => {
        const parsed = new URL(baseUrl);
        const r = http.request(
          {
            hostname: parsed.hostname,
            port: Number(parsed.port),
            path: urlPath,
            method: "GET",
            headers: { Host: hostHeader },
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                location: typeof res.headers.location === "string" ? res.headers.location : undefined,
              });
            });
          },
        );
        r.on("error", reject);
        r.end();
      });

    // Simulate legacy printed hotel QR on www.bitebend.in/menu/:slug hitting Express
    const legacyRes = await requestWithHost(`/menu/${hotelSlug}`, "www.bitebend.in");
    expect(legacyRes.status).toBe(302);
    expect(legacyRes.location).toBe(`https://menu.bitebend.in/menu/${hotelSlug}`);

    const legacyTableRes = await requestWithHost(`/menu/${hotelSlug}/table/4`, "www.bitebend.in");
    expect(legacyTableRes.status).toBe(302);
    expect(legacyTableRes.location).toBe(`https://menu.bitebend.in/menu/${hotelSlug}/table/4`);

    // Exact /menu on www.bitebend.in is NOT redirected to menu.bitebend.in
    const exactMenuRes = await requestWithHost("/menu", "www.bitebend.in");
    expect(exactMenuRes.status).not.toBe(302);
  });
});
