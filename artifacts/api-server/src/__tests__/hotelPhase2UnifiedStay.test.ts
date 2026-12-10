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
  process.env["SESSION_SECRET"] = "test-hotel-phase2-secret-0123456789abcdef";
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

describe("Phase 2 — Unified Hotel Stay Session (Room Service + Hotel Restaurant Dine-in Categories & Walk-in Isolation)", () => {
  let server: http.Server;
  let baseUrl = "";
  let db: ReturnType<typeof drizzle<typeof schema>>;

  let ownerAuth: Record<string, string>;
  let waiterAuth: Record<string, string>;
  let chefAuth: Record<string, string>;
  let hotelId = 0;
  let hotelSlug = "";
  let waiterId = 0;
  let floorId = 0;
  let room101Id = 0;
  let room102Id = 0;
  let tableT1Id = 0;
  let tableT2Id = 0;
  let item100Id = 0;
  let item200Id = 0;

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
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    delete process.env["ENABLE_HOTEL_PHONE_OTP"];

    const reg = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Phase2 Owner",
      email: "phase2-owner@hotel.local",
      password: "password123",
      restaurantName: "Phase2 Grand Stay",
      restaurantPhone: "9810000001",
      restaurantAddress: "100 Palace Ave",
      restaurantCity: "Jaipur",
      businessType: "hotel",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(reg.status).toBe(201);
    hotelId = reg.body.user.restaurantId;
    ownerAuth = { Authorization: `Bearer ${reg.body.token}` };

    const [hotelRow] = await db
      .update(schema.restaurants)
      .set({
        isActive: true,
        approvalStatus: "approved",
        subscriptionStatus: "active",
        customerLimit: 500,
        customersUsed: 0,
        taxPercent: 0,
        subscriptionExpiresAt: new Date(Date.now() + 30 * 86400_000),
        seatingLabel: "Table",
        chefDashboardEnabled: true,
      })
      .where(eq(schema.restaurants.id, hotelId))
      .returning();
    hotelSlug = hotelRow.slug;

    const [cat] = await db
      .insert(schema.menuCategories)
      .values({ restaurantId: hotelId, name: "All Day", displayOrder: 1, isActive: true })
      .returning();

    const [m1] = await db
      .insert(schema.menuItems)
      .values({ restaurantId: hotelId, categoryId: cat.id, name: "Masala Chai", price: 100, isVeg: true, isAvailable: true, displayOrder: 1 })
      .returning();
    const [m2] = await db
      .insert(schema.menuItems)
      .values({ restaurantId: hotelId, categoryId: cat.id, name: "Paneer Platter", price: 200, isVeg: true, isAvailable: true, displayOrder: 2 })
      .returning();
    item100Id = m1.id;
    item200Id = m2.id;

    const [t1] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId: hotelId, tableNumber: "T1", area: "Garden", isOccupied: false })
      .returning();
    const [t2] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId: hotelId, tableNumber: "T2", area: "Hall", isOccupied: false })
      .returning();
    tableT1Id = t1.id;
    tableT2Id = t2.id;

    const [waiter] = await db
      .insert(schema.restaurantStaff)
      .values({ restaurantId: hotelId, name: "Waiter Dev", role: "waiter", isActive: true })
      .returning();
    waiterId = waiter.id;
    waiterAuth = {
      Authorization: `Bearer ${generateStaffToken({ staffId: waiter.id, restaurantId: hotelId, role: "waiter", tokenVersion: waiter.tokenVersion })}`,
    };

    const [chef] = await db
      .insert(schema.restaurantStaff)
      .values({ restaurantId: hotelId, name: "Chef Asha", role: "chef", isActive: true })
      .returning();
    chefAuth = {
      Authorization: `Bearer ${generateStaffToken({ staffId: chef.id, restaurantId: hotelId, role: "chef", tokenVersion: chef.tokenVersion })}`,
    };

    const fl = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "Floor 1", floorNumber: 1 }, ownerAuth);
    expect(fl.status).toBe(201);
    floorId = fl.body.id;

    const r1 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId, roomNumber: "101", roomType: "Deluxe" }, ownerAuth);
    const r2 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId, roomNumber: "102", roomType: "Suite" }, ownerAuth);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    room101Id = r1.body.id;
    room102Id = r2.body.id;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });

  beforeEach(() => {
    delete process.env["ENABLE_HOTEL_PHONE_OTP"];
  });

  it("1. Supports repeated Room Service orders inside one stay, preserves individual orders/waiter inheritance, creates zero session_bills, and settles cleanly", async () => {
    const guestPhone = "9820000101";
    const checkIn = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", {
      roomId: room101Id,
      customerPhone: guestPhone,
      guestName: "Aarav",
      roomPhoneLock: true,
    }, ownerAuth);
    expect(checkIn.status).toBe(201);
    const stayId = checkIn.body.id as number;

    const rs1 = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Aarav",
      customerPhone: guestPhone,
      orderMode: "room_service",
      hotelRoomId: room101Id,
      paymentMethod: "cash",
      items: [{ menuItemId: item100Id, quantity: 1 }],
    });
    expect(rs1.status).toBe(201);
    expect(rs1.body.tableId).toBeNull();
    expect(rs1.body.hotelStaySessionId).toBe(stayId);
    const rsSessionId = rs1.body.sessionId as number;

    const assign = await reqJson(baseUrl, "POST", `/api/owner/sessions/${rsSessionId}/assign-waiter`, { waiterId }, ownerAuth);
    expect(assign.status).toBe(200);

    // Second Room Service order reuses single RS operational anchor and inherits assigned waiter
    const rs2 = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Aarav",
      customerPhone: guestPhone,
      orderMode: "room_service",
      hotelRoomId: room101Id,
      paymentMethod: "cash",
      items: [{ menuItemId: item200Id, quantity: 1 }],
    });
    expect(rs2.status).toBe(201);
    expect(rs2.body.tableId).toBeNull();
    expect(rs2.body.hotelStaySessionId).toBe(stayId);
    expect(rs2.body.sessionId).toBe(rsSessionId);
    expect(rs2.body.assignedWaiterId).toBe(waiterId);

    // Kitchen + Waiter workflow preserves both order IDs and amounts independently
    expect((await reqJson(baseUrl, "POST", `/api/staff/waiter/orders/${rs1.body.id}/start-prep`, {}, waiterAuth)).status).toBe(200);
    expect((await reqJson(baseUrl, "POST", `/api/staff/chef/orders/${rs1.body.id}/ready`, {}, chefAuth)).status).toBe(200);
    expect((await reqJson(baseUrl, "POST", `/api/staff/waiter/orders/${rs1.body.id}/complete`, {}, waiterAuth)).status).toBe(200);

    expect((await reqJson(baseUrl, "POST", `/api/staff/waiter/orders/${rs2.body.id}/start-prep`, {}, waiterAuth)).status).toBe(200);
    expect((await reqJson(baseUrl, "POST", `/api/staff/chef/orders/${rs2.body.id}/ready`, {}, chefAuth)).status).toBe(200);
    expect((await reqJson(baseUrl, "POST", `/api/staff/waiter/orders/${rs2.body.id}/complete`, {}, waiterAuth)).status).toBe(200);

    // Zero independent session_bills generated; anchor stays operational without blocking stay settlement
    const rsBills = await db.select().from(schema.sessionBills).where(eq(schema.sessionBills.sessionId, rsSessionId));
    expect(rsBills).toHaveLength(0);

    // Legacy settle-combined retired (410); single consolidated checkout settles ₹300 (100 + 200) and checks out cleanly
    const legacy = await reqJson(baseUrl, "POST", `/api/owner/hotel/stays/${stayId}/settle-combined`, {}, ownerAuth);
    expect(legacy.status).toBe(410);
    expect(legacy.body.code).toBe("LEGACY_SETTLEMENT_RETIRED");

    const settle = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
      { idempotencyKey: "p2-t1-confirm", paymentMethod: "cash", paymentStatus: "paid", expectedTotal: 300 },
      ownerAuth,
    );
    expect(settle.status).toBe(200);
    expect(settle.body.checkedOut).toBe(true);
    expect(settle.body.finalBillNumber).toMatch(/^HCB-/);
    expect(settle.body.settlement.settledAmount).toBe(300);
    expect(settle.body.stay.status).toBe("checked_out");
  });

  it("2. Implements Option A for Stay-Linked Dine-In visits: releases physical table cleanly when all orders terminate, handles partial-order cancellation + shared-table guard, and allows repeat visits", async () => {
    const guestPhone = "9820000102";
    const checkIn = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", {
      roomId: room101Id,
      customerPhone: guestPhone,
      guestName: "Bhavya",
      roomPhoneLock: false,
    }, ownerAuth);
    expect(checkIn.status).toBe(201);
    const stayId = checkIn.body.id as number;
    try {
      // Visit 1 at Table T1
      const di1 = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "Bhavya",
        customerPhone: guestPhone,
        orderMode: "dine_in",
        tableId: tableT1Id,
        tableNumber: "Garden · T1",
        linkToHotelStay: true,
        paymentMethod: "cash",
        items: [{ menuItemId: item100Id, quantity: 1 }],
      });
      expect(di1.status).toBe(201);
      const visit1SessionId = di1.body.sessionId as number;
      expect(di1.body.hotelStaySessionId).toBe(stayId);
      expect(di1.body.tableId).toBe(tableT1Id);

      const [t1Occupied] = await db.select().from(schema.restaurantTables).where(eq(schema.restaurantTables.id, tableT1Id));
      expect(t1Occupied.isOccupied).toBe(true);

      // Waiter completes Visit 1 order
      await reqJson(baseUrl, "POST", `/api/owner/orders/${di1.body.id}/assign-waiter`, { waiterId }, ownerAuth);
      await reqJson(baseUrl, "POST", `/api/staff/waiter/orders/${di1.body.id}/start-prep`, {}, waiterAuth);
      await reqJson(baseUrl, "POST", `/api/staff/chef/orders/${di1.body.id}/ready`, {}, chefAuth);
      const completeVisit1 = await reqJson(baseUrl, "POST", `/api/staff/waiter/orders/${di1.body.id}/complete`, {}, waiterAuth);
      expect(completeVisit1.status).toBe(200);

      // Option A assertions: visit 1 operational session closed, T1 released, NO session_bill, stay still active
      const [visit1Row] = await db.select().from(schema.tableSessions).where(eq(schema.tableSessions.id, visit1SessionId));
      expect(visit1Row.status).toBe("closed");

      const [t1Released] = await db.select().from(schema.restaurantTables).where(eq(schema.restaurantTables.id, tableT1Id));
      expect(t1Released.isOccupied).toBe(false);

      const visit1Bills = await db.select().from(schema.sessionBills).where(eq(schema.sessionBills.sessionId, visit1SessionId));
      expect(visit1Bills).toHaveLength(0);

      const [stayActive] = await db.select().from(schema.hotelStaySessions).where(eq(schema.hotelStaySessions.id, stayId));
      expect(stayActive.status).toBe("active");

      // Owner sessions list must NOT mark the unpaid released visit as Paid
      const sessionsRes = await reqJson(baseUrl, "GET", `/api/owner/sessions?staySessionId=${stayId}`, undefined, ownerAuth);
      expect(sessionsRes.status).toBe(200);
      const listedVisit1 = sessionsRes.body.find((s: any) => s.id === visit1SessionId);
      expect(listedVisit1).toBeTruthy();
      expect(listedVisit1.status).toBe("closed");
      expect(listedVisit1.isPaidSession).toBe(false);

      // Repeat Visit 2 at the SAME Table T1 is allowed (session-status unlocked & new operational session opened)
      const statusCheck = await reqJson(
        baseUrl,
        "GET",
        `/api/menu/${hotelSlug}/session-status?mode=dine_in&linkToHotelStay=true&phone=${guestPhone}&tableId=${tableT1Id}`,
      );
      expect(statusCheck.status).toBe(200);
      expect(statusCheck.body.locked).toBe(false);

      const di2A = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "Bhavya",
        customerPhone: guestPhone,
        orderMode: "dine_in",
        tableId: tableT1Id,
        tableNumber: "Garden · T1",
        linkToHotelStay: true,
        paymentMethod: "cash",
        items: [{ menuItemId: item100Id, quantity: 1 }],
      });
      expect(di2A.status).toBe(201);
      const visit2SessionId = di2A.body.sessionId as number;
      expect(visit2SessionId).not.toBe(visit1SessionId);

      // Second order in Visit 2
      const di2B = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "Bhavya",
        customerPhone: guestPhone,
        orderMode: "dine_in",
        tableId: tableT1Id,
        tableNumber: "Garden · T1",
        linkToHotelStay: true,
        paymentMethod: "cash",
        items: [{ menuItemId: item200Id, quantity: 1 }],
      });
      expect(di2B.status).toBe(201);
      expect(di2B.body.sessionId).toBe(visit2SessionId);

      // Cancel di2A via Owner PUT — Visit 2 must stay active and T1 occupied while di2B is non-terminal
      const cancelA = await reqJson(baseUrl, "PUT", `/api/owner/orders/${di2A.body.id}`, { status: "cancelled" }, ownerAuth);
      expect(cancelA.status).toBe(200);

      const [visit2Mid] = await db.select().from(schema.tableSessions).where(eq(schema.tableSessions.id, visit2SessionId));
      expect(visit2Mid.status).toBe("active");
      const [t1StillOccupied] = await db.select().from(schema.restaurantTables).where(eq(schema.restaurantTables.id, tableT1Id));
      expect(t1StillOccupied.isOccupied).toBe(true);

      // Advance di2B to completed via Owner PUT -> Visit 2 closes and T1 releases!
      expect((await reqJson(baseUrl, "PUT", `/api/owner/orders/${di2B.body.id}`, { status: "preparing" }, ownerAuth)).status).toBe(200);
      expect((await reqJson(baseUrl, "PUT", `/api/owner/orders/${di2B.body.id}`, { status: "ready" }, ownerAuth)).status).toBe(200);
      expect((await reqJson(baseUrl, "PUT", `/api/owner/orders/${di2B.body.id}`, { status: "completed" }, ownerAuth)).status).toBe(200);

      const [visit2Closed] = await db.select().from(schema.tableSessions).where(eq(schema.tableSessions.id, visit2SessionId));
      expect(visit2Closed.status).toBe("closed");
      const [t1ReleasedAgain] = await db.select().from(schema.restaurantTables).where(eq(schema.restaurantTables.id, tableT1Id));
      expect(t1ReleasedAgain.isOccupied).toBe(false);

      // Shared-table guard: if an awaiting_payment walk-in session still holds T2, closing stay-linked Visit 3 on T2 does NOT clear T2.isOccupied
      const walkInOnT2 = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "WalkIn T2",
        customerPhone: "9899900011",
        orderMode: "dine_in",
        tableId: tableT2Id,
        tableNumber: "Hall · T2",
        paymentMethod: "cash",
        items: [{ menuItemId: item100Id, quantity: 1 }],
      });
      expect(walkInOnT2.status).toBe(201);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${walkInOnT2.body.id}`, { status: "preparing" }, ownerAuth);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${walkInOnT2.body.id}`, { status: "ready" }, ownerAuth);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${walkInOnT2.body.id}`, { status: "completed" }, ownerAuth);
      const walkInBillT2 = await reqJson(baseUrl, "POST", `/api/owner/sessions/${walkInOnT2.body.sessionId}/bill`, {}, ownerAuth);
      expect(walkInBillT2.status).toBe(201);

      const stayOnT2 = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
        customerName: "Bhavya",
        customerPhone: guestPhone,
        orderMode: "dine_in",
        tableId: tableT2Id,
        tableNumber: "Hall · T2",
        linkToHotelStay: true,
        paymentMethod: "cash",
        items: [{ menuItemId: item100Id, quantity: 1 }],
      });
      expect(stayOnT2.status).toBe(201);

      await reqJson(baseUrl, "PUT", `/api/owner/orders/${stayOnT2.body.id}`, { status: "preparing" }, ownerAuth);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${stayOnT2.body.id}`, { status: "ready" }, ownerAuth);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${stayOnT2.body.id}`, { status: "completed" }, ownerAuth);

      const [visit3Closed] = await db.select().from(schema.tableSessions).where(eq(schema.tableSessions.id, stayOnT2.body.sessionId));
      expect(visit3Closed.status).toBe("closed");
      const [t2StillOccupied] = await db.select().from(schema.restaurantTables).where(eq(schema.restaurantTables.id, tableT2Id));
      expect(t2StillOccupied.isOccupied).toBe(true);

      // Clean up walkInOnT2 bill
      await reqJson(baseUrl, "PATCH", `/api/owner/sessions/${walkInOnT2.body.sessionId}/bill/mark-paid`, {}, ownerAuth);
    } finally {
      await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${stayId}/checkout`, { force: true }, ownerAuth);
    }
  });

  it("3. Handles mixed sequences (Room Service -> Dine-in (Option A released) -> Room Service) under one stay umbrella and rejects stay orders post-checkout", async () => {
    const guestPhone = "9820000103";
    const checkIn = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", {
      roomId: room102Id,
      customerPhone: guestPhone,
      guestName: "Charu",
      roomPhoneLock: true,
    }, ownerAuth);
    expect(checkIn.status).toBe(201);
    const stayId = checkIn.body.id as number;

    // 1. Room Service #1 (₹100)
    const rs1 = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Charu",
      customerPhone: guestPhone,
      orderMode: "room_service",
      hotelRoomId: room102Id,
      paymentMethod: "cash",
      items: [{ menuItemId: item100Id, quantity: 1 }],
    });
    expect(rs1.status).toBe(201);

    // 2. Hotel Restaurant Dine-in (₹200) -> Option A release
    const di1 = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Charu",
      customerPhone: guestPhone,
      orderMode: "dine_in",
      tableId: tableT1Id,
      tableNumber: "Garden · T1",
      linkToHotelStay: true,
      paymentMethod: "cash",
      items: [{ menuItemId: item200Id, quantity: 1 }],
    });
    expect(di1.status).toBe(201);

    await reqJson(baseUrl, "PUT", `/api/owner/orders/${di1.body.id}`, { status: "preparing" }, ownerAuth);
    await reqJson(baseUrl, "PUT", `/api/owner/orders/${di1.body.id}`, { status: "ready" }, ownerAuth);
    await reqJson(baseUrl, "PUT", `/api/owner/orders/${di1.body.id}`, { status: "completed" }, ownerAuth);

    const [t1AfterRelease] = await db.select().from(schema.restaurantTables).where(eq(schema.restaurantTables.id, tableT1Id));
    expect(t1AfterRelease.isOccupied).toBe(false);

    // 3. Room Service #2 after Option A dine-in release (₹100)
    const rs2 = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Charu",
      customerPhone: guestPhone,
      orderMode: "room_service",
      hotelRoomId: room102Id,
      paymentMethod: "cash",
      items: [{ menuItemId: item100Id, quantity: 1 }],
    });
    expect(rs2.status).toBe(201);
    expect(rs2.body.hotelStaySessionId).toBe(stayId);
    expect(rs2.body.sessionId).toBe(rs1.body.sessionId);

    // Complete both RS orders
    for (const id of [rs1.body.id, rs2.body.id]) {
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${id}`, { status: "preparing" }, ownerAuth);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${id}`, { status: "ready" }, ownerAuth);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${id}`, { status: "completed" }, ownerAuth);
    }

    // Stay detail preserves all 3 orders distinctly categorized under one stay umbrella
    const stayDetail = await reqJson(baseUrl, "GET", `/api/owner/hotel/stays/${stayId}`, undefined, ownerAuth);
    expect(stayDetail.status).toBe(200);
    expect(stayDetail.body.stay.status).toBe("active");
    expect(stayDetail.body.orders).toHaveLength(3);
    const rsCount = stayDetail.body.orders.filter((o: any) => o.orderMode === "room_service").length;
    const diCount = stayDetail.body.orders.filter((o: any) => o.orderMode === "dine_in").length;
    expect(rsCount).toBe(2);
    expect(diCount).toBe(1);

    // Single consolidated checkout settlement (100 + 200 + 100 = 400)
    const settle = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
      { idempotencyKey: "p2-t3-confirm", paymentMethod: "cash", paymentStatus: "paid", expectedTotal: 400 },
      ownerAuth,
    );
    expect(settle.status).toBe(200);
    expect(settle.body.checkedOut).toBe(true);
    expect(settle.body.finalBillNumber).toMatch(/^HCB-/);
    expect(settle.body.settlement.settledAmount).toBe(400);
    expect(settle.body.stay.status).toBe("checked_out");

    // Post-checkout: both new Room Service and new stay-linked Dine-in are blocked
    const postRs = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Charu",
      customerPhone: guestPhone,
      orderMode: "room_service",
      hotelRoomId: room102Id,
      paymentMethod: "cash",
      items: [{ menuItemId: item100Id, quantity: 1 }],
    });
    expect(postRs.status).toBe(409);
    expect(postRs.body.code).toBe("ROOM_NOT_CHECKED_IN");

    const postDi = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Charu",
      customerPhone: guestPhone,
      orderMode: "dine_in",
      tableId: tableT1Id,
      tableNumber: "Garden · T1",
      linkToHotelStay: true,
      paymentMethod: "cash",
      items: [{ menuItemId: item100Id, quantity: 1 }],
    });
    expect(postDi.status).toBe(404);
    expect(postDi.body.code).toBe("NO_ACTIVE_STAY");
  });

  it("4. Blocks independent session_bills generation/send/approve/mark-paid for Room Service and Stay-Linked Dine-In sessions", async () => {
    const guestPhone = "9820000104";
    const checkIn = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", {
      roomId: room101Id,
      customerPhone: guestPhone,
      guestName: "Divya",
      roomPhoneLock: false,
    }, ownerAuth);
    expect(checkIn.status).toBe(201);
    const stayId = checkIn.body.id as number;

    const rs = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Divya",
      customerPhone: guestPhone,
      orderMode: "room_service",
      hotelRoomId: room101Id,
      paymentMethod: "cash",
      items: [{ menuItemId: item100Id, quantity: 1 }],
    });
    const di = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Divya",
      customerPhone: guestPhone,
      orderMode: "dine_in",
      tableId: tableT1Id,
      tableNumber: "Garden · T1",
      linkToHotelStay: true,
      paymentMethod: "cash",
      items: [{ menuItemId: item200Id, quantity: 1 }],
    });

    for (const id of [rs.body.id, di.body.id]) {
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${id}`, { status: "preparing" }, ownerAuth);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${id}`, { status: "ready" }, ownerAuth);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${id}`, { status: "completed" }, ownerAuth);
    }

    for (const sid of [rs.body.sessionId, di.body.sessionId]) {
      const gen = await reqJson(baseUrl, "POST", `/api/owner/sessions/${sid}/bill`, {}, ownerAuth);
      expect(gen.status).toBe(409);
      expect(gen.body.code).toBe("STAY_SESSION_USES_CONSOLIDATED_BILLING");

      const send = await reqJson(baseUrl, "POST", `/api/owner/sessions/${sid}/bill/send`, {}, ownerAuth);
      expect(send.status).toBe(409);
      expect(send.body.code).toBe("STAY_SESSION_USES_CONSOLIDATED_BILLING");

      const approve = await reqJson(baseUrl, "PATCH", `/api/owner/sessions/${sid}/bill/approve`, {}, ownerAuth);
      expect(approve.status).toBe(409);
      expect(approve.body.code).toBe("STAY_SESSION_USES_CONSOLIDATED_BILLING");

      const markPaid = await reqJson(baseUrl, "PATCH", `/api/owner/sessions/${sid}/bill/mark-paid`, {}, ownerAuth);
      expect(markPaid.status).toBe(409);
      expect(markPaid.body.code).toBe("STAY_SESSION_USES_CONSOLIDATED_BILLING");
    }

    await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${stayId}/checkout`, { force: true }, ownerAuth);
  });

  it("5. Strictly isolates Walk-In Dine-In & Takeaway from Hotel Stay billing, preserves Rule 4 bill lock for walk-ins without blocking stay orders, and keeps manual payment override working", async () => {
    const sharedPhone = "9820000105";
    const checkIn = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", {
      roomId: room101Id,
      customerPhone: sharedPhone,
      guestName: "Eshan",
      roomPhoneLock: false,
    }, ownerAuth);
    expect(checkIn.status).toBe(201);
    const stayId = checkIn.body.id as number;

    // Walk-in Dine-in with SAME phone as checked-in guest, WITHOUT linkToHotelStay -> MUST remain hotelStaySessionId: null
    const walkInDineIn = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Eshan WalkIn",
      customerPhone: sharedPhone,
      orderMode: "dine_in",
      tableId: tableT2Id,
      tableNumber: "Hall · T2",
      paymentMethod: "cash",
      items: [{ menuItemId: item100Id, quantity: 1 }],
    });
    expect(walkInDineIn.status).toBe(201);
    expect(walkInDineIn.body.hotelStaySessionId).toBeNull();
    const walkInSessionId = walkInDineIn.body.sessionId as number;

    // Walk-in Takeaway with SAME phone -> hotelStaySessionId: null & manual paid override works
    const walkInTakeaway = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Eshan Takeaway",
      customerPhone: sharedPhone,
      orderMode: "takeaway",
      paymentMethod: "cash",
      items: [{ menuItemId: item200Id, quantity: 1 }],
    });
    expect(walkInTakeaway.status).toBe(201);
    expect(walkInTakeaway.body.hotelStaySessionId).toBeNull();

    const manualPaid = await reqJson(baseUrl, "PATCH", `/api/owner/orders/${walkInTakeaway.body.id}`, {
      paymentStatus: "paid",
    }, ownerAuth);
    expect(manualPaid.status).toBe(200);
    expect(manualPaid.body.paymentStatus).toBe("paid");

    // Waiter completes walk-in dine-in order -> walk-in table_sessions stays ACTIVE & table stays OCCUPIED
    await reqJson(baseUrl, "POST", `/api/owner/orders/${walkInDineIn.body.id}/assign-waiter`, { waiterId }, ownerAuth);
    await reqJson(baseUrl, "POST", `/api/staff/waiter/orders/${walkInDineIn.body.id}/start-prep`, {}, waiterAuth);
    await reqJson(baseUrl, "POST", `/api/staff/chef/orders/${walkInDineIn.body.id}/ready`, {}, chefAuth);
    await reqJson(baseUrl, "POST", `/api/staff/waiter/orders/${walkInDineIn.body.id}/complete`, {}, waiterAuth);

    const [walkInSessionAfterWaiter] = await db.select().from(schema.tableSessions).where(eq(schema.tableSessions.id, walkInSessionId));
    expect(walkInSessionAfterWaiter.status).toBe("active");
    const [t2StillHeld] = await db.select().from(schema.restaurantTables).where(eq(schema.restaurantTables.id, tableT2Id));
    expect(t2StillHeld.isOccupied).toBe(true);

    // Owner generates walk-in bill -> triggers Rule 4 lock ONLY for walk-in mode, NOT for stay-linked modes!
    const walkInBill = await reqJson(baseUrl, "POST", `/api/owner/sessions/${walkInSessionId}/bill`, {}, ownerAuth);
    expect(walkInBill.status).toBe(201);

    const walkInStatus = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/${hotelSlug}/session-status?mode=dine_in&phone=${sharedPhone}&tableId=${tableT2Id}`,
    );
    expect(walkInStatus.status).toBe(200);
    expect(walkInStatus.body.locked).toBe(true);
    expect(walkInStatus.body.lockType).toBe("bill_locked");

    const blockedWalkInOrder = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Eshan WalkIn",
      customerPhone: sharedPhone,
      orderMode: "dine_in",
      tableId: tableT2Id,
      tableNumber: "Hall · T2",
      paymentMethod: "cash",
      items: [{ menuItemId: item100Id, quantity: 1 }],
    });
    expect(blockedWalkInOrder.status).toBe(402);
    expect(blockedWalkInOrder.body.code).toBe("BILL_ALREADY_GENERATED");

    // Meanwhile, SAME guest phone ordering Room Service or Stay-Linked Dine-In is NOT blocked by walk-in bill lock
    const rsStatus = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/${hotelSlug}/session-status?mode=room_service&phone=${sharedPhone}`,
    );
    expect(rsStatus.status).toBe(200);
    expect(rsStatus.body.locked).toBe(false);

    const stayDineStatus = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/${hotelSlug}/session-status?mode=dine_in&linkToHotelStay=true&phone=${sharedPhone}&tableId=${tableT1Id}`,
    );
    expect(stayDineStatus.status).toBe(200);
    expect(stayDineStatus.body.locked).toBe(false);

    const allowedStayRs = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Eshan",
      customerPhone: sharedPhone,
      orderMode: "room_service",
      hotelRoomId: room101Id,
      paymentMethod: "cash",
      items: [{ menuItemId: item100Id, quantity: 1 }],
    });
    expect(allowedStayRs.status).toBe(201);
    expect(allowedStayRs.body.hotelStaySessionId).toBe(stayId);

    const allowedStayDi = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      customerName: "Eshan",
      customerPhone: sharedPhone,
      orderMode: "dine_in",
      tableId: tableT1Id,
      tableNumber: "Garden · T1",
      linkToHotelStay: true,
      paymentMethod: "cash",
      items: [{ menuItemId: item200Id, quantity: 1 }],
    });
    expect(allowedStayDi.status).toBe(201);
    expect(allowedStayDi.body.hotelStaySessionId).toBe(stayId);

    // Mark walk-in bill paid -> closes walk-in session & releases T2 cleanly
    const walkInPaid = await reqJson(baseUrl, "PATCH", `/api/owner/sessions/${walkInSessionId}/bill/mark-paid`, {}, ownerAuth);
    expect(walkInPaid.status).toBe(200);
    const [walkInSessionPaid] = await db.select().from(schema.tableSessions).where(eq(schema.tableSessions.id, walkInSessionId));
    expect(walkInSessionPaid.status).toBe("closed");
    const [walkInBillPaid] = await db.select().from(schema.sessionBills).where(eq(schema.sessionBills.sessionId, walkInSessionId));
    expect(walkInBillPaid.status).toBe("paid");
    const [t2Released] = await db.select().from(schema.restaurantTables).where(eq(schema.restaurantTables.id, tableT2Id));
    expect(t2Released.isOccupied).toBe(false);

    // Stay detail & settlement NEVER include walk-in dine-in (₹100) or takeaway (₹200)
    for (const id of [allowedStayRs.body.id, allowedStayDi.body.id]) {
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${id}`, { status: "preparing" }, ownerAuth);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${id}`, { status: "ready" }, ownerAuth);
      await reqJson(baseUrl, "PUT", `/api/owner/orders/${id}`, { status: "completed" }, ownerAuth);
    }

    const stayDetail = await reqJson(baseUrl, "GET", `/api/owner/hotel/stays/${stayId}`, undefined, ownerAuth);
    expect(stayDetail.status).toBe(200);
    const stayOrderIds = stayDetail.body.orders.map((o: any) => o.id);
    expect(stayOrderIds).not.toContain(walkInDineIn.body.id);
    expect(stayOrderIds).not.toContain(walkInTakeaway.body.id);

    const staySettle = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stayId}/checkout/confirm`,
      { idempotencyKey: "p2-t5-confirm", paymentMethod: "cash", paymentStatus: "paid", expectedTotal: 300 },
      ownerAuth,
    );
    expect(staySettle.status).toBe(200);
    expect(staySettle.body.checkedOut).toBe(true);
    expect(staySettle.body.finalBillNumber).toMatch(/^HCB-/);
    expect(staySettle.body.settlement.settledAmount).toBe(300); // ₹100 RS + ₹200 Stay Dine-In ONLY
  });
});
