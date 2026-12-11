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
  process.env["SESSION_SECRET"] = "test-hotel-spaces-amenities-secret-012345";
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

describe("Hotel Spaces & QR + Service-Specific Menu + Complimentary Room Amenities", () => {
  let server: http.Server;
  let baseUrl = "";
  let db: ReturnType<typeof drizzle<typeof schema>>;

  // Hotel 1
  let hotelOwnerAuth: Record<string, string>;
  let hotelWaiterAuth: Record<string, string>;
  let hotelChefAuth: Record<string, string>;
  let hotelId = 0;
  let hotelSlug = "";
  let hotelCategoryId = 0;

  let biryaniItemId = 0; // Both Room Service + Dine-in (₹250)
  let juiceItemId = 0;   // Room Service ONLY (₹100)
  let buffetItemId = 0;  // Dine-in ONLY (₹400)

  let floor1Id = 0;
  let room101Id = 0;
  let room102Id = 0;
  let room103Id = 0;
  let tableT1Id = 0;
  let tableT2Id = 0;

  let towelAmenityId = 0;
  let soapAmenityId = 0;
  let waterAmenityId = 0;
  let inactiveAmenityId = 0;

  // Restaurant 2 (Regression + cross-tenant checks)
  let restOwnerAuth: Record<string, string>;
  let restWaiterAuth: Record<string, string>;
  let restId = 0;
  let restSlug = "";
  let restTableId = 0;
  let restItemId = 0;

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

    // Provision Hotel 1
    const regHotel = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Hotel Owner",
      email: "spaces-hotel@bitebend.local",
      password: "password123",
      restaurantName: "Royal Orchid Resort",
      restaurantPhone: "9820000001",
      restaurantAddress: "12 Marina Rd",
      restaurantCity: "Goa",
      businessType: "hotel",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(regHotel.status).toBe(201);
    hotelId = regHotel.body.user.restaurantId;
    hotelOwnerAuth = { Authorization: `Bearer ${regHotel.body.token}` };

    const [hotelRow] = await db
      .update(schema.restaurants)
      .set({
        isActive: true,
        approvalStatus: "approved",
        subscriptionStatus: "active",
        customerLimit: 500,
        customersUsed: 0,
        taxPercent: 5,
        subscriptionExpiresAt: new Date(Date.now() + 30 * 86400_000),
        seatingLabel: null,
        chefDashboardEnabled: true,
      })
      .where(eq(schema.restaurants.id, hotelId))
      .returning();
    hotelSlug = hotelRow.slug;

    // Staff for Hotel 1
    const [waiterStaff] = await db
      .insert(schema.restaurantStaff)
      .values({ restaurantId: hotelId, name: "Arjun Waiter", role: "waiter", pinHash: "hash", isActive: true })
      .returning();
    const [chefStaff] = await db
      .insert(schema.restaurantStaff)
      .values({ restaurantId: hotelId, name: "Vikram Chef", role: "chef", pinHash: "hash", isActive: true })
      .returning();
    hotelWaiterAuth = {
      Authorization: `Bearer ${generateStaffToken({
        staffId: waiterStaff.id,
        restaurantId: hotelId,
        role: "waiter",
        tokenVersion: waiterStaff.tokenVersion,
      })}`,
    };
    hotelChefAuth = {
      Authorization: `Bearer ${generateStaffToken({
        staffId: chefStaff.id,
        restaurantId: hotelId,
        role: "chef",
        tokenVersion: chefStaff.tokenVersion,
      })}`,
    };

    // Category + service-specific menu items
    const catRes = await reqJson(baseUrl, "POST", "/api/owner/categories", { name: "Main Kitchen", displayOrder: 1 }, hotelOwnerAuth);
    expect(catRes.status).toBe(201);
    hotelCategoryId = catRes.body.id;

    const biryaniRes = await reqJson(baseUrl, "POST", "/api/owner/menu-items", {
      categoryId: hotelCategoryId,
      name: "Chicken Biryani",
      price: 250,
      isVeg: false,
      availableForRoomService: true,
      availableForDineIn: true,
    }, hotelOwnerAuth);
    expect(biryaniRes.status).toBe(201);
    biryaniItemId = biryaniRes.body.id;

    const juiceRes = await reqJson(baseUrl, "POST", "/api/owner/menu-items", {
      categoryId: hotelCategoryId,
      name: "Fresh Juice",
      price: 100,
      isVeg: true,
      availableForRoomService: true,
      availableForDineIn: false,
    }, hotelOwnerAuth);
    expect(juiceRes.status).toBe(201);
    juiceItemId = juiceRes.body.id;

    const buffetRes = await reqJson(baseUrl, "POST", "/api/owner/menu-items", {
      categoryId: hotelCategoryId,
      name: "Dine-in Platter",
      price: 400,
      isVeg: true,
      availableForRoomService: false,
      availableForDineIn: true,
    }, hotelOwnerAuth);
    expect(buffetRes.status).toBe(201);
    buffetItemId = buffetRes.body.id;

    // Provision Restaurant 2 (Ordinary restaurant)
    const regRest = await reqJson(baseUrl, "POST", "/api/auth/register", {
      name: "Bistro Owner",
      email: "spaces-bistro@bitebend.local",
      password: "password123",
      restaurantName: "Corner Bistro",
      restaurantPhone: "9820000002",
      restaurantAddress: "5 Market St",
      restaurantCity: "Pune",
      cuisineType: "italian",
      businessType: "restaurant",
      termsAccepted: true,
      privacyAccepted: true,
    });
    expect(regRest.status).toBe(201);
    restId = regRest.body.user.restaurantId;
    restOwnerAuth = { Authorization: `Bearer ${regRest.body.token}` };

    const [restRow] = await db
      .update(schema.restaurants)
      .set({
        isActive: true,
        approvalStatus: "approved",
        subscriptionStatus: "active",
        customerLimit: 500,
        customersUsed: 0,
        taxPercent: 5,
        subscriptionExpiresAt: new Date(Date.now() + 30 * 86400_000),
        seatingLabel: "Table",
      })
      .where(eq(schema.restaurants.id, restId))
      .returning();
    restSlug = restRow.slug;

    const [restWaiter] = await db
      .insert(schema.restaurantStaff)
      .values({ restaurantId: restId, name: "Rest Waiter", role: "waiter", pinHash: "hash", isActive: true })
      .returning();
    restWaiterAuth = {
      Authorization: `Bearer ${generateStaffToken({
        staffId: restWaiter.id,
        restaurantId: restId,
        role: "waiter",
        tokenVersion: restWaiter.tokenVersion,
      })}`,
    };

    const restCat = await reqJson(baseUrl, "POST", "/api/owner/categories", { name: "Bistro Specials", displayOrder: 1 }, restOwnerAuth);
    expect(restCat.status).toBe(201);
    const restItem = await reqJson(baseUrl, "POST", "/api/owner/menu-items", {
      categoryId: restCat.body.id,
      name: "Pasta Alfredo",
      price: 220,
      isVeg: true,
    }, restOwnerAuth);
    expect(restItem.status).toBe(201);
    restItemId = restItem.body.id;

    const restTbl = await reqJson(baseUrl, "POST", "/api/owner/tables", { tableNumber: "R1", area: "Patio" }, restOwnerAuth);
    expect(restTbl.status).toBe(201);
    restTableId = restTbl.body.id;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await memClient.close();
  });

  it("Test 1: Hotel Dashboard / Spaces & QR — Common QR preserved, floors/rooms & dining areas/tables CRUD + session guards", async () => {
    // 1. Common hotel QR remains valid (/api/menu/:slug) even before tables exist
    const menuInit = await reqJson(baseUrl, "GET", `/api/menu/${hotelSlug}`);
    expect(menuInit.status).toBe(200);
    expect(menuInit.body.restaurant.businessType).toBe("hotel");

    // 2. Floors & rooms creation + editing + availability toggle
    const f1 = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "1st Floor", floorNumber: 1 }, hotelOwnerAuth);
    expect(f1.status).toBe(201);
    floor1Id = f1.body.id;

    const r101 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: floor1Id, roomNumber: "101", roomType: "Deluxe" }, hotelOwnerAuth);
    expect(r101.status).toBe(201);
    room101Id = r101.body.id;

    const r102 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: floor1Id, roomNumber: "102", roomType: "Suite" }, hotelOwnerAuth);
    expect(r102.status).toBe(201);
    room102Id = r102.body.id;

    const r103 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: floor1Id, roomNumber: "103" }, hotelOwnerAuth);
    expect(r103.status).toBe(201);
    room103Id = r103.body.id;

    // Toggle Room 103 inactive
    const r103Toggle = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/rooms/${room103Id}`, { isActive: false }, hotelOwnerAuth);
    expect(r103Toggle.status).toBe(200);
    expect(r103Toggle.body.isActive).toBe(false);

    // 3. Dining areas & tables creation (auto-sets seatingLabel = "Table" on hotel)
    const t1 = await reqJson(baseUrl, "POST", "/api/owner/tables", { tableNumber: "T1", area: "Main Dining" }, hotelOwnerAuth);
    expect(t1.status).toBe(201);
    expect(t1.body.isActive).toBe(true);
    tableT1Id = t1.body.id;

    const t2 = await reqJson(baseUrl, "POST", "/api/owner/tables", { tableNumber: "T2", area: "Main Dining" }, hotelOwnerAuth);
    expect(t2.status).toBe(201);
    tableT2Id = t2.body.id;

    // Duplicate table in same area rejected
    const dupTbl = await reqJson(baseUrl, "POST", "/api/owner/tables", { tableNumber: "t1", area: "main dining" }, hotelOwnerAuth);
    expect(dupTbl.status).toBe(409);
    expect(dupTbl.body.code).toBe("TABLE_ALREADY_EXISTS");

    // Rename dining area
    const renameArea = await reqJson(baseUrl, "PATCH", "/api/owner/tables/areas/rename", {
      fromArea: "Main Dining",
      toArea: "Poolside Lounge",
    }, hotelOwnerAuth);
    expect(renameArea.status).toBe(200);
    expect(renameArea.body.updatedCount).toBe(2);

    // Edit & disable/enable table T2
    const disableT2 = await reqJson(baseUrl, "PATCH", `/api/owner/tables/${tableT2Id}`, { isActive: false }, hotelOwnerAuth);
    expect(disableT2.status).toBe(200);
    expect(disableT2.body.isActive).toBe(false);

    // Create temporary table and delete it cleanly
    const tTemp = await reqJson(baseUrl, "POST", "/api/owner/tables", { tableNumber: "T99", area: "Poolside Lounge" }, hotelOwnerAuth);
    expect(tTemp.status).toBe(201);
    const delTemp = await reqJson(baseUrl, "DELETE", `/api/owner/tables/${tTemp.body.id}`, undefined, hotelOwnerAuth);
    expect(delTemp.status).toBe(204);

    // 4. Create complimentary amenities (and verify restaurant tenant is blocked)
    const restAmenityBlocked = await reqJson(baseUrl, "POST", "/api/owner/hotel/amenities", { name: "Towel", maxQuantity: 2 }, restOwnerAuth);
    expect(restAmenityBlocked.status).toBe(403);

    const a1 = await reqJson(baseUrl, "POST", "/api/owner/hotel/amenities", {
      name: "Towel",
      description: "Fresh bath towel",
      maxQuantity: 3,
      displayOrder: 1,
    }, hotelOwnerAuth);
    expect(a1.status).toBe(201);
    towelAmenityId = a1.body.id;

    const a2 = await reqJson(baseUrl, "POST", "/api/owner/hotel/amenities", {
      name: "Soap",
      description: "Artisanal soap bar",
      maxQuantity: 2,
      displayOrder: 2,
    }, hotelOwnerAuth);
    expect(a2.status).toBe(201);
    soapAmenityId = a2.body.id;

    const a3 = await reqJson(baseUrl, "POST", "/api/owner/hotel/amenities", {
      name: "Water Bottle",
      description: "1L mineral water",
      maxQuantity: 4,
      displayOrder: 3,
    }, hotelOwnerAuth);
    expect(a3.status).toBe(201);
    waterAmenityId = a3.body.id;

    const aInactive = await reqJson(baseUrl, "POST", "/api/owner/hotel/amenities", {
      name: "Iron Board",
      maxQuantity: 1,
      isActive: false,
      displayOrder: 4,
    }, hotelOwnerAuth);
    expect(aInactive.status).toBe(201);
    inactiveAmenityId = aInactive.body.id;
  });

  it("Test 2: Table Dine-in — Disabled tables hidden, service-specific item enforcement, open table edit/delete blocked", async () => {
    const publicRes = await reqJson(baseUrl, "GET", `/api/menu/${hotelSlug}`);
    expect(publicRes.status).toBe(200);

    // Only active table T1 is exposed; disabled T2 is hidden
    const visibleTables = publicRes.body.tables as Array<{ id: number; tableNumber: string; area: string }>;
    expect(visibleTables.map((t) => t.id)).toEqual([tableT1Id]);
    expect(visibleTables[0].area).toBe("Poolside Lounge");

    // Disabled table rejected when placing dine_in order
    const disabledOrder = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/orders`, {
      tableId: tableT2Id,
      tableNumber: "Poolside Lounge · T2",
      orderMode: "dine_in",
      customerName: "Walk-in Diner",
      customerPhone: "9811111111",
      items: [{ menuItemId: biryaniItemId, quantity: 1 }],
    });
    expect(disabledOrder.status).toBe(400);
    expect(disabledOrder.body.code).toBe("TABLE_DISABLED");

    // Room-service-only item (Fresh Juice) rejected on Table Dine-in
    const rsOnlyRejected = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/orders`, {
      tableId: tableT1Id,
      tableNumber: "Poolside Lounge · T1",
      orderMode: "dine_in",
      customerName: "Walk-in Diner",
      customerPhone: "9811111111",
      items: [{ menuItemId: juiceItemId, quantity: 1 }],
    });
    expect(rsOnlyRejected.status).toBe(400);
    expect(rsOnlyRejected.body.code).toBe("ITEM_UNAVAILABLE_FOR_SERVICE");

    // Valid Dine-in order succeeds (Biryani + Dine-in Platter)
    const dineInRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/orders`, {
      tableId: tableT1Id,
      tableNumber: "Poolside Lounge · T1",
      orderMode: "dine_in",
      customerName: "Walk-in Diner",
      customerPhone: "9811111111",
      items: [
        { menuItemId: biryaniItemId, quantity: 1 },
        { menuItemId: buffetItemId, quantity: 1 },
      ],
    });
    expect(dineInRes.status).toBe(201);
    expect(dineInRes.body.orderMode).toBe("dine_in");

    // Open dine-in table T1 cannot be edited, disabled, or deleted while in use
    const editBusy = await reqJson(baseUrl, "PATCH", `/api/owner/tables/${tableT1Id}`, { isActive: false }, hotelOwnerAuth);
    expect(editBusy.status).toBe(409);
    expect(editBusy.body.code).toBe("TABLE_IN_USE");

    const delBusy = await reqJson(baseUrl, "DELETE", `/api/owner/tables/${tableT1Id}`, undefined, hotelOwnerAuth);
    expect(delBusy.status).toBe(409);
    expect(delBusy.body.code).toBe("TABLE_IN_USE");

    // Menu items still retain their service availability metadata on public menu
    const allPublicItems = publicRes.body.categories.flatMap((c: any) => c.items);
    const pubBiryani = allPublicItems.find((i: any) => i.id === biryaniItemId);
    const pubJuice = allPublicItems.find((i: any) => i.id === juiceItemId);
    const pubBuffet = allPublicItems.find((i: any) => i.id === buffetItemId);
    expect(pubBiryani).toMatchObject({ availableForRoomService: true, availableForDineIn: true });
    expect(pubJuice).toMatchObject({ availableForRoomService: true, availableForDineIn: false });
    expect(pubBuffet).toMatchObject({ availableForRoomService: false, availableForDineIn: true });

    // Inactive amenities are excluded from public menu complimentaryAmenities
    const pubAmenities = publicRes.body.hotel.complimentaryAmenities as Array<{ id: number; name: string }>;
    expect(pubAmenities.map((a) => a.id)).toEqual([towelAmenityId, soapAmenityId, waterAmenityId]);
  });

  let stayAId = 0;
  let stayBId = 0;
  let towelReqId = 0;
  let soapReqId = 0;
  let waterReqId = 0;
  let roomServiceOrderId = 0;

  it("Test 3: Room Service & Amenities — Room access, phone lock, service availability, and complimentary validation", async () => {
    // Check in Room 101 (Guest A, phone locked) and Room 102 (Guest B, phone locked)
    const ciA = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", {
      roomId: room101Id,
      guestName: "Rohan Mehta",
      customerPhone: "9833330101",
      roomPhoneLock: true,
    }, hotelOwnerAuth);
    expect(ciA.status).toBe(201);
    stayAId = ciA.body.id;

    const ciB = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", {
      roomId: room102Id,
      guestName: "Priya Kapoor",
      customerPhone: "9833330102",
      roomPhoneLock: true,
    }, hotelOwnerAuth);
    expect(ciB.status).toBe(201);
    stayBId = ciB.body.id;

    // Room check-access denies wrong phone & allows checked-in phone
    const badAccess = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/rooms/${room101Id}/check-access`, {
      phone: "9899999999",
    });
    expect(badAccess.status).toBe(403);
    expect(badAccess.body.code).toBe("ROOM_LOCKED_PHONE_MISMATCH");

    const okAccess = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/rooms/${room101Id}/check-access`, {
      phone: "9833330101",
    });
    expect(okAccess.status).toBe(200);
    expect(okAccess.body.allowed).toBe(true);

    // Dine-in-only item (Dine-in Platter) rejected for Room Service
    const dineInOnlyRejected = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/orders`, {
      orderMode: "room_service",
      hotelRoomId: room101Id,
      customerName: "Rohan Mehta",
      customerPhone: "9833330101",
      items: [{ menuItemId: buffetItemId, quantity: 1 }],
    });
    expect(dineInOnlyRejected.status).toBe(400);
    expect(dineInOnlyRejected.body.code).toBe("ITEM_UNAVAILABLE_FOR_SERVICE");

    // Room Service food order succeeds: Chicken Biryani (250) + Fresh Juice (100) = 350
    const rsFoodRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/orders`, {
      orderMode: "room_service",
      hotelRoomId: room101Id,
      customerName: "Rohan Mehta",
      customerPhone: "9833330101",
      items: [
        { menuItemId: biryaniItemId, quantity: 1 },
        { menuItemId: juiceItemId, quantity: 1 },
      ],
    });
    expect(rsFoodRes.status).toBe(201);
    expect(rsFoodRes.body.subtotal).toBe(350);
    expect(rsFoodRes.body.tax).toBe(18); // 5% of 350 rounded = 18
    expect(rsFoodRes.body.total).toBe(368);
    roomServiceOrderId = rsFoodRes.body.id;

    // Complimentary validation guards:
    // 1. Inactive room rejected
    const reqInactiveRoom = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room103Id,
      amenityId: towelAmenityId,
      quantity: 1,
      customerPhone: "9833330101",
    });
    expect(reqInactiveRoom.status).toBe(404);
    expect(reqInactiveRoom.body.code).toBe("ROOM_NOT_FOUND");

    // 2. Wrong guest phone on locked room rejected
    const reqWrongPhone = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room101Id,
      amenityId: towelAmenityId,
      quantity: 1,
      customerPhone: "9899999999",
    });
    expect(reqWrongPhone.status).toBe(403);
    expect(reqWrongPhone.body.code).toBe("ROOM_LOCKED_PHONE_MISMATCH");

    // 3. Inactive amenity rejected
    const reqInactiveAmenity = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room101Id,
      amenityId: inactiveAmenityId,
      quantity: 1,
      customerPhone: "9833330101",
    });
    expect(reqInactiveAmenity.status).toBe(404);
    expect(reqInactiveAmenity.body.code).toBe("AMENITY_UNAVAILABLE");

    // 4. Quantity exceeding maxQuantity rejected
    const reqOverMax = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room101Id,
      amenityId: towelAmenityId,
      quantity: 5, // maxQuantity = 3
      customerPhone: "9833330101",
    });
    expect(reqOverMax.status).toBe(400);
    expect(reqOverMax.body.code).toBe("AMENITY_MAX_QUANTITY_EXCEEDED");

    // 5. Valid complimentary requests for Session A (Towel, Soap, Water Bottle)
    const tr = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room101Id,
      amenityId: towelAmenityId,
      quantity: 2,
      customerName: "Rohan Mehta",
      customerPhone: "9833330101",
      notes: "Extra bath towels",
    });
    expect(tr.status).toBe(201);
    expect(tr.body.isComplimentary).toBe(true);
    expect(tr.body.chargeAmount).toBe(0);
    towelReqId = tr.body.id;

    const sr = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room101Id,
      amenityId: soapAmenityId,
      quantity: 1,
      customerPhone: "9833330101",
    });
    expect(sr.status).toBe(201);
    soapReqId = sr.body.id;

    const wr = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room101Id,
      amenityId: waterAmenityId,
      quantity: 2,
      customerPhone: "9833330101",
    });
    expect(wr.status).toBe(201);
    waterReqId = wr.body.id;

    // 6. Session B (Room 102): ONLY complimentary amenity request, ZERO food orders
    const sessionBReq = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room102Id,
      amenityId: waterAmenityId,
      quantity: 2,
      customerName: "Priya Kapoor",
      customerPhone: "9833330102",
    });
    expect(sessionBReq.status).toBe(201);

    // Guest A lists own amenity requests cleanly
    const listA = await reqJson(baseUrl, "GET", `/api/menu/${hotelId}/hotel/amenity-requests?roomId=${room101Id}&phone=9833330101`);
    expect(listA.status).toBe(200);
    expect(listA.body.requests).toHaveLength(3);
    expect(listA.body.requests.every((r: any) => r.chargeAmount === 0 && r.isComplimentary === true)).toBe(true);
  });

  it("Test 4: Strict Billing Isolation — Amenities never enter bills, consolidated checkout, settlements, or analytics", async () => {
    // Session A: Biryani (250) + Fresh Juice (100) + Towel (0) + Soap (0) + Water Bottle (0)
    const sumA = await reqJson(baseUrl, "GET", `/api/owner/hotel/stays/${stayAId}/checkout-summary`, undefined, hotelOwnerAuth);
    expect(sumA.status).toBe(200);
    expect(sumA.body.combinedSubtotal).toBe(350);
    expect(sumA.body.combinedTax).toBe(18);
    expect(sumA.body.totalPayableAmount).toBe(368);
    expect(sumA.body.roomServiceSection.orders).toHaveLength(1);
    expect(sumA.body.dineInSection.orders).toHaveLength(0);

    // Complete food order & confirm consolidated checkout settlement for Session A
    await db
      .update(schema.orders)
      .set({ status: "completed", updatedAt: new Date() })
      .where(eq(schema.orders.id, roomServiceOrderId));

    const confirmA = await reqJson(baseUrl, "POST", `/api/owner/hotel/stays/${stayAId}/checkout/confirm`, {
      idempotencyKey: "spaces-stay-a-checkout-1",
      paymentMethod: "cash",
      paymentStatus: "paid",
      expectedTotal: 368,
    }, hotelOwnerAuth);
    expect(confirmA.status).toBe(200);
    expect(confirmA.body.settlement.subtotalAmount).toBe(350);
    expect(confirmA.body.settlement.taxAmount).toBe(18);
    expect(confirmA.body.settlement.totalPayableAmount).toBe(368);
    expect(confirmA.body.settlement.items).toHaveLength(1);
    expect(confirmA.body.settlement.items[0].orderId).toBe(roomServiceOrderId);

    // Session B: ONLY complimentary amenity requests (zero food orders)
    const sumB = await reqJson(baseUrl, "GET", `/api/owner/hotel/stays/${stayBId}/checkout-summary`, undefined, hotelOwnerAuth);
    expect(sumB.status).toBe(200);
    expect(sumB.body.combinedSubtotal).toBe(0);
    expect(sumB.body.combinedTax).toBe(0);
    expect(sumB.body.totalPayableAmount).toBe(0);
    expect(sumB.body.roomServiceSection.orders).toHaveLength(0);
    expect(sumB.body.dineInSection.orders).toHaveLength(0);
    expect(sumB.body.canConfirmCheckout).toBe(true);

    // Room 102 checks out cleanly with ₹0 food obligations
    const coB = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${stayBId}/checkout`, {}, hotelOwnerAuth);
    expect(coB.status).toBe(200);
    expect(coB.body.status).toBe("checked_out");

    // Verify hotel revenue analytics counts ONLY food revenue (Room Service 368 paid; zero amenity revenue)
    const analytics = await reqJson(baseUrl, "GET", "/api/owner/hotel/analytics", undefined, hotelOwnerAuth);
    expect(analytics.status).toBe(200);
    expect(analytics.body.roomServiceRevenue).toBe(368);
    expect(analytics.body.roomServiceOrderCount).toBe(1);
    expect(analytics.body.tableDineInPendingRevenue).toBe(683);
    expect(analytics.body.tableDineInOrderCount).toBe(1);
    expect(analytics.body.consolidatedSettlementsCount).toBe(1);
    expect(analytics.body.consolidatedSettlementsPaidAmount).toBe(368);

    // Verify zero amenity items leaked into order_items, session_bills, or hotel_checkout_settlement_items
    const allOrderItems = await db.select().from(schema.orderItems);
    const leakedOrderItem = allOrderItems.find((i) => ["Towel", "Soap", "Water Bottle"].includes(i.name));
    expect(leakedOrderItem).toBeUndefined();
  });

  it("Test 5: Staff Workflow — Waiter manages complimentary room requests; Chef KDS remains food-only", async () => {
    // Restaurant staff blocked from hotel complimentary queue
    const restBlocked = await reqJson(baseUrl, "GET", "/api/staff/waiter/amenity-requests", undefined, restWaiterAuth);
    expect(restBlocked.status).toBe(403);
    expect(restBlocked.body.code).toBe("HOTEL_MODE_REQUIRED");

    // Hotel Waiter sees pending complimentary requests with Room number, amenity name, quantity
    const waiterList = await reqJson(baseUrl, "GET", "/api/staff/waiter/amenity-requests", undefined, hotelWaiterAuth);
    expect(waiterList.status).toBe(200);
    const towelRow = waiterList.body.find((r: any) => r.id === towelReqId);
    expect(towelRow).toMatchObject({
      roomNumber: "101",
      floorName: "1st Floor",
      amenityName: "Towel",
      quantity: 2,
      status: "pending",
    });

    // Waiter transitions Towel: pending -> processing -> delivered
    const procRes = await reqJson(baseUrl, "PATCH", `/api/staff/waiter/amenity-requests/${towelReqId}/status`, {
      status: "processing",
    }, hotelWaiterAuth);
    expect(procRes.status).toBe(200);
    expect(procRes.body.status).toBe("processing");

    const delivRes = await reqJson(baseUrl, "PATCH", `/api/staff/waiter/amenity-requests/${towelReqId}/status`, {
      status: "delivered",
    }, hotelWaiterAuth);
    expect(delivRes.status).toBe(200);
    expect(delivRes.body.status).toBe("delivered");

    // Delivered request cannot transition again
    const finalizedErr = await reqJson(baseUrl, "PATCH", `/api/staff/waiter/amenity-requests/${towelReqId}/status`, {
      status: "cancelled",
    }, hotelWaiterAuth);
    expect(finalizedErr.status).toBe(409);
    expect(finalizedErr.body.code).toBe("AMENITY_REQUEST_FINALIZED");

    // Waiter cancels Soap request
    const cancelRes = await reqJson(baseUrl, "PATCH", `/api/staff/waiter/amenity-requests/${soapReqId}/status`, {
      status: "cancelled",
    }, hotelWaiterAuth);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.status).toBe("cancelled");

    // Cross-tenant isolation: Restaurant waiter cannot mutate hotel amenity request
    const crossTenant = await reqJson(baseUrl, "PATCH", `/api/staff/waiter/amenity-requests/${waterReqId}/status`, {
      status: "processing",
    }, restWaiterAuth);
    expect(crossTenant.status).toBe(403);

    // Owner amenity request queue + status update also works
    const ownerQueue = await reqJson(baseUrl, "GET", "/api/owner/hotel/amenity-requests", undefined, hotelOwnerAuth);
    expect(ownerQueue.status).toBe(200);
    expect(ownerQueue.body.some((r: any) => r.id === waterReqId && r.status === "pending")).toBe(true);

    // Chef KDS NEVER receives complimentary amenity requests — only food orders
    const chefOrders = await reqJson(baseUrl, "GET", "/api/staff/chef/orders", undefined, hotelChefAuth);
    expect(chefOrders.status).toBe(200);
    const chefItemNames = chefOrders.body.flatMap((o: any) => o.items.map((i: any) => i.name));
    expect(chefItemNames).toContain("Chicken Biryani");
    expect(chefItemNames).not.toContain("Towel");
    expect(chefItemNames).not.toContain("Soap");
    expect(chefItemNames).not.toContain("Water Bottle");

    // Cannot delete amenity with historical requests (must disable instead)
    const delReferencedAmenity = await reqJson(baseUrl, "DELETE", `/api/owner/hotel/amenities/${towelAmenityId}`, undefined, hotelOwnerAuth);
    expect(delReferencedAmenity.status).toBe(409);
    expect(delReferencedAmenity.body.code).toBe("AMENITY_HAS_REQUESTS");
  });

  it("Test 6: Regression — Ordinary Restaurant Dine-in and Takeaway remain untouched", async () => {
    const restMenu = await reqJson(baseUrl, "GET", `/api/menu/${restSlug}`);
    expect(restMenu.status).toBe(200);
    expect(restMenu.body.restaurant.businessType).toBe("restaurant");
    expect(restMenu.body.hotel).toBeNull();
    expect(restMenu.body.tables.map((t: any) => t.id)).toEqual([restTableId]);

    // Ordinary restaurant Dine-in order succeeds
    const dineRes = await reqJson(baseUrl, "POST", `/api/menu/${restId}/orders`, {
      tableId: restTableId,
      tableNumber: "Patio · R1",
      orderMode: "dine_in",
      customerName: "Bistro Guest",
      customerPhone: "9844440001",
      items: [{ menuItemId: restItemId, quantity: 1 }],
    });
    expect(dineRes.status).toBe(201);
    expect(dineRes.body.orderMode).toBe("dine_in");

    // Ordinary restaurant Take Away order succeeds
    const takeRes = await reqJson(baseUrl, "POST", `/api/menu/${restId}/orders`, {
      orderMode: "takeaway",
      customerName: "Pickup Guest",
      customerPhone: "9844440002",
      items: [{ menuItemId: restItemId, quantity: 2 }],
    });
    expect(takeRes.status).toBe(201);
    expect(takeRes.body.orderMode).toBe("takeaway");
  });

  let floor2Id = 0;
  let room201Id = 0;
  let stay201Id = 0;
  const stay201Phone = "9855550201";

  it("Test 7 (DEFECT 1): Prevents deactivating a floor containing active stays while allowing activation, empty-floor deactivation, and other floor updates", async () => {
    const f2 = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "2nd Floor", floorNumber: 2 }, hotelOwnerAuth);
    expect(f2.status).toBe(201);
    floor2Id = f2.body.id;

    const r201 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: floor2Id, roomNumber: "201", roomType: "Deluxe" }, hotelOwnerAuth);
    expect(r201.status).toBe(201);
    room201Id = r201.body.id;

    // 1. Deactivating floor with NO active stays succeeds
    const deactEmpty = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/floors/${floor2Id}`, { isActive: false }, hotelOwnerAuth);
    expect(deactEmpty.status).toBe(200);
    expect(deactEmpty.body.isActive).toBe(false);

    // 2. Reactivating floor succeeds
    const reactivate = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/floors/${floor2Id}`, { isActive: true }, hotelOwnerAuth);
    expect(reactivate.status).toBe(200);
    expect(reactivate.body.isActive).toBe(true);

    // 3. Check in a guest into Room 201 on Floor 2
    const ci = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", {
      roomId: room201Id,
      guestName: "Kavita Nair",
      customerPhone: stay201Phone,
      roomPhoneLock: true,
    }, hotelOwnerAuth);
    expect(ci.status).toBe(201);
    stay201Id = ci.body.id;

    // 4. Attempting to deactivate floor while active stay exists -> 409 FLOOR_HAS_ACTIVE_STAYS
    const deactBlocked = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/floors/${floor2Id}`, { isActive: false }, hotelOwnerAuth);
    expect(deactBlocked.status).toBe(409);
    expect(deactBlocked.body.code).toBe("FLOOR_HAS_ACTIVE_STAYS");

    // Floor remains active and stay remains active (untouched)
    const [floorRow] = await db.select().from(schema.hotelFloors).where(eq(schema.hotelFloors.id, floor2Id));
    expect(floorRow?.isActive).toBe(true);
    const [stayRow] = await db.select().from(schema.hotelStaySessions).where(eq(schema.hotelStaySessions.id, stay201Id));
    expect(stayRow?.status).toBe("active");

    // 5. Other floor updates (name / floorNumber / isActive: true) continue to work
    const renameFloor = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/floors/${floor2Id}`, {
      name: "2nd Floor Wing",
      floorNumber: 20,
      isActive: true,
    }, hotelOwnerAuth);
    expect(renameFloor.status).toBe(200);
    expect(renameFloor.body.name).toBe("2nd Floor Wing");
    expect(renameFloor.body.floorNumber).toBe(20);
    expect(renameFloor.body.isActive).toBe(true);
  });

  it("Test 8 (DEFECT 2): Enforces floor active status in room-service check-access, ordering, and amenity requests without modifying existing stays", async () => {
    // Active room + active floor (Room 201 on Floor 2): access, room-service order, and amenity request succeed
    const okAccess = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/rooms/${room201Id}/check-access`, {
      phone: stay201Phone,
    });
    expect(okAccess.status).toBe(200);
    expect(okAccess.body.allowed).toBe(true);

    const okOrder = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/orders`, {
      orderMode: "room_service",
      hotelRoomId: room201Id,
      customerName: "Kavita Nair",
      customerPhone: stay201Phone,
      items: [{ menuItemId: biryaniItemId, quantity: 1 }],
    });
    expect(okOrder.status).toBe(201);

    // Create Floor 3 (active) + Room 301 (active), check in a stay, then simulate floor disabled in DB
    const f3 = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "3rd Floor", floorNumber: 3 }, hotelOwnerAuth);
    expect(f3.status).toBe(201);
    const floor3Id = f3.body.id as number;

    const r301 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: floor3Id, roomNumber: "301" }, hotelOwnerAuth);
    expect(r301.status).toBe(201);
    const room301Id = r301.body.id as number;

    const ci301 = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", {
      roomId: room301Id,
      guestName: "Floor3 Guest",
      customerPhone: "9855550301",
      roomPhoneLock: true,
    }, hotelOwnerAuth);
    expect(ci301.status).toBe(201);
    const stay301Id = ci301.body.id as number;

    // Simulate deactivated floor (e.g. legacy/admin state) while room301.isActive remains true
    await db
      .update(schema.hotelFloors)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(schema.hotelFloors.id, floor3Id));

    // Active room + inactive floor: check-access, room-service placeOrder, and amenity request are all blocked
    const blockedAccess = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/rooms/${room301Id}/check-access`, {
      phone: "9855550301",
    });
    expect(blockedAccess.status).toBe(404);
    expect(blockedAccess.body.code).toBe("ROOM_NOT_FOUND");

    const blockedOrder = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/orders`, {
      orderMode: "room_service",
      hotelRoomId: room301Id,
      customerName: "Floor3 Guest",
      customerPhone: "9855550301",
      items: [{ menuItemId: biryaniItemId, quantity: 1 }],
    });
    expect(blockedOrder.status).toBe(404);
    expect(blockedOrder.body.code).toBe("ROOM_NOT_FOUND");

    const blockedAmenity = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room301Id,
      amenityId: towelAmenityId,
      quantity: 1,
      customerPhone: "9855550301",
    });
    expect(blockedAmenity.status).toBe(404);
    expect(blockedAmenity.body.code).toBe("ROOM_NOT_FOUND");

    // Existing stay record was NOT terminated or modified
    const [stay301] = await db.select().from(schema.hotelStaySessions).where(eq(schema.hotelStaySessions.id, stay301Id));
    expect(stay301?.status).toBe("active");

    // Inactive room on active floor (room103Id) remains blocked
    const inactiveRoomAccess = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/rooms/${room103Id}/check-access`, {
      phone: stay201Phone,
    });
    expect(inactiveRoomAccess.status).toBe(404);
    expect(inactiveRoomAccess.body.code).toBe("ROOM_NOT_FOUND");
  });

  it("Test 9 (DEFECT 3 + Take Away Preservation): Preserves roomPhoneLock amenity-history protection, keeps OTP inactive, and preserves Hotel Take Away API capability", async () => {
    // Submit an amenity request for locked Room 201
    const req201 = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room201Id,
      amenityId: towelAmenityId,
      quantity: 1,
      customerName: "Kavita Nair",
      customerPhone: stay201Phone,
      notes: "Need extra towel",
    });
    expect(req201.status).toBe(201);

    // 1. Missing phone on locked room -> 400 PHONE_REQUIRED, zero history exposed
    const noPhoneList = await reqJson(baseUrl, "GET", `/api/menu/${hotelId}/hotel/amenity-requests?roomId=${room201Id}`);
    expect(noPhoneList.status).toBe(400);
    expect(noPhoneList.body.code).toBe("PHONE_REQUIRED");
    expect(noPhoneList.body.requests).toBeUndefined();

    // 2. Wrong phone on locked room -> 403 ROOM_LOCKED_PHONE_MISMATCH, zero history exposed
    const wrongPhoneList = await reqJson(baseUrl, "GET", `/api/menu/${hotelId}/hotel/amenity-requests?roomId=${room201Id}&phone=9899999999`);
    expect(wrongPhoneList.status).toBe(403);
    expect(wrongPhoneList.body.code).toBe("ROOM_LOCKED_PHONE_MISMATCH");
    expect(wrongPhoneList.body.requests).toBeUndefined();

    // 3. Authorized phone retrieves amenity history cleanly without OTP
    const okList = await reqJson(baseUrl, "GET", `/api/menu/${hotelId}/hotel/amenity-requests?roomId=${room201Id}&phone=${stay201Phone}`);
    expect(okList.status).toBe(200);
    expect(okList.body.requests).toHaveLength(1);
    expect(okList.body.requests[0]).toMatchObject({
      roomId: room201Id,
      amenityName: "Towel",
      notes: "Need extra towel",
    });

    // 4. OTP infrastructure remains inactive
    const publicMenu = await reqJson(baseUrl, "GET", `/api/menu/${hotelSlug}`);
    expect(publicMenu.status).toBe(200);
    expect(publicMenu.body.hotel.otpRequired).toBe(false);

    const otpAttempt = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/verify-phone/request-otp`, {
      phone: stay201Phone,
      roomId: room201Id,
    });
    expect(otpAttempt.status).toBe(403);
    expect(otpAttempt.body.code).toBe("HOTEL_OTP_DISABLED");

    // 5. Hotel backend Take Away API capability remains preserved
    const hotelTakeawayRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/orders`, {
      orderMode: "takeaway",
      customerName: "Walk-in Hotel Takeaway",
      customerPhone: "9866660001",
      items: [{ menuItemId: biryaniItemId, quantity: 1 }],
    });
    expect(hotelTakeawayRes.status).toBe(201);
    expect(hotelTakeawayRes.body.orderMode).toBe("takeaway");
  });

  it("Test 10 (DEFECT 4): Room reassignment atomically updates active amenity-request room/floor snapshots while preserving statuses, timestamps, historical requests, and other stays", async () => {
    // Check in an unrelated stay on Room 101 with a pending amenity request
    const otherStayRes = await reqJson(baseUrl, "POST", "/api/owner/hotel/stays/check-in", {
      roomId: room101Id,
      guestName: "Other Stay Guest",
      customerPhone: "9877770101",
      roomPhoneLock: true,
    }, hotelOwnerAuth);
    expect(otherStayRes.status).toBe(201);
    const otherStayId = otherStayRes.body.id as number;

    const otherAmenityRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room101Id,
      amenityId: waterAmenityId,
      quantity: 1,
      customerPhone: "9877770101",
      notes: "Other stay water",
    });
    expect(otherAmenityRes.status).toBe(201);
    const otherAmenityId = otherAmenityRes.body.id as number;

    // Create destination Floor 4 + Room 401
    const f4 = await reqJson(baseUrl, "POST", "/api/owner/hotel/floors", { name: "4th Floor", floorNumber: 4 }, hotelOwnerAuth);
    expect(f4.status).toBe(201);
    const floor4Id = f4.body.id as number;

    const r401 = await reqJson(baseUrl, "POST", "/api/owner/hotel/rooms", { floorId: floor4Id, roomNumber: "401", roomType: "Suite" }, hotelOwnerAuth);
    expect(r401.status).toBe(201);
    const room401Id = r401.body.id as number;

    // Create 3 amenity requests on stay201 (Room 201, "2nd Floor Wing"):
    // - reqPending (stays pending)
    // - reqProcessing (moved to processing)
    // - reqDelivered (moved to delivered — historical record)
    const reqPendingRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room201Id,
      amenityId: soapAmenityId,
      quantity: 2,
      customerPhone: stay201Phone,
      notes: "Pending soap note",
    });
    expect(reqPendingRes.status).toBe(201);
    const reqPendingId = reqPendingRes.body.id as number;

    const reqProcessingRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room201Id,
      amenityId: waterAmenityId,
      quantity: 3,
      customerPhone: stay201Phone,
      notes: "Processing water note",
    });
    expect(reqProcessingRes.status).toBe(201);
    const reqProcessingId = reqProcessingRes.body.id as number;

    const reqDeliveredRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelId}/hotel/amenity-requests`, {
      roomId: room201Id,
      amenityId: towelAmenityId,
      quantity: 1,
      customerPhone: stay201Phone,
      notes: "Historical delivered towel",
    });
    expect(reqDeliveredRes.status).toBe(201);
    const reqDeliveredId = reqDeliveredRes.body.id as number;

    await reqJson(baseUrl, "PATCH", `/api/staff/waiter/amenity-requests/${reqProcessingId}/status`, { status: "processing" }, hotelWaiterAuth);
    await reqJson(baseUrl, "PATCH", `/api/staff/waiter/amenity-requests/${reqDeliveredId}/status`, { status: "delivered" }, hotelWaiterAuth);

    const [beforePending] = await db.select().from(schema.hotelAmenityRequests).where(eq(schema.hotelAmenityRequests.id, reqPendingId));
    const [beforeProcessing] = await db.select().from(schema.hotelAmenityRequests).where(eq(schema.hotelAmenityRequests.id, reqProcessingId));
    const [beforeDelivered] = await db.select().from(schema.hotelAmenityRequests).where(eq(schema.hotelAmenityRequests.id, reqDeliveredId));

    // Invalid reassignment (target room occupied by otherStay) fails with no partial updates
    const invalidReassign = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${stay201Id}/reassign-room`, {
      targetRoomId: room101Id,
    }, hotelOwnerAuth);
    expect(invalidReassign.status).toBe(409);
    expect(invalidReassign.body.code).toBe("TARGET_ROOM_OCCUPIED");

    const [afterInvalidPending] = await db.select().from(schema.hotelAmenityRequests).where(eq(schema.hotelAmenityRequests.id, reqPendingId));
    expect(afterInvalidPending?.roomId).toBe(room201Id);
    expect(afterInvalidPending?.roomNumberSnapshot).toBe("201");

    // Valid reassignment from Room 201 ("2nd Floor Wing") -> Room 401 ("4th Floor")
    const reassignRes = await reqJson(baseUrl, "PATCH", `/api/owner/hotel/stays/${stay201Id}/reassign-room`, {
      targetRoomId: room401Id,
    }, hotelOwnerAuth);
    expect(reassignRes.status).toBe(200);
    expect(reassignRes.body).toMatchObject({
      id: stay201Id,
      roomId: room401Id,
      floorId: floor4Id,
      roomNumber: "401",
      floorName: "4th Floor",
    });

    const [afterPending] = await db.select().from(schema.hotelAmenityRequests).where(eq(schema.hotelAmenityRequests.id, reqPendingId));
    const [afterProcessing] = await db.select().from(schema.hotelAmenityRequests).where(eq(schema.hotelAmenityRequests.id, reqProcessingId));
    const [afterDelivered] = await db.select().from(schema.hotelAmenityRequests).where(eq(schema.hotelAmenityRequests.id, reqDeliveredId));
    const [afterOther] = await db.select().from(schema.hotelAmenityRequests).where(eq(schema.hotelAmenityRequests.id, otherAmenityId));

    // Active (pending & processing) amenity requests now show destination room & floor snapshots, preserving details & timestamps
    expect(afterPending).toMatchObject({
      roomId: room401Id,
      floorId: floor4Id,
      roomNumberSnapshot: "401",
      floorNameSnapshot: "4th Floor",
      amenityNameSnapshot: "Soap",
      quantity: 2,
      notes: "Pending soap note",
      status: "pending",
    });
    expect(afterPending?.requestedAt.getTime()).toBe(beforePending?.requestedAt.getTime());
    expect(afterPending?.updatedAt.getTime()).toBe(beforePending?.updatedAt.getTime());

    expect(afterProcessing).toMatchObject({
      roomId: room401Id,
      floorId: floor4Id,
      roomNumberSnapshot: "401",
      floorNameSnapshot: "4th Floor",
      amenityNameSnapshot: "Water Bottle",
      quantity: 3,
      notes: "Processing water note",
      status: "processing",
    });
    expect(afterProcessing?.requestedAt.getTime()).toBe(beforeProcessing?.requestedAt.getTime());
    expect(afterProcessing?.updatedAt.getTime()).toBe(beforeProcessing?.updatedAt.getTime());

    // Historical delivered request retains original Room 201 / 2nd Floor Wing snapshot
    expect(afterDelivered).toMatchObject({
      roomId: room201Id,
      floorId: floor2Id,
      roomNumberSnapshot: "201",
      floorNameSnapshot: "2nd Floor Wing",
      status: "delivered",
    });
    expect(afterDelivered?.updatedAt.getTime()).toBe(beforeDelivered?.updatedAt.getTime());

    // Unrelated stay request remains untouched
    expect(afterOther).toMatchObject({
      hotelStaySessionId: otherStayId,
      roomId: room101Id,
      roomNumberSnapshot: "101",
      floorNameSnapshot: "1st Floor",
      status: "pending",
    });

    // Waiter queue shows reassigned pending/processing requests under Room 401
    const waiterQueue = await reqJson(baseUrl, "GET", "/api/staff/waiter/amenity-requests", undefined, hotelWaiterAuth);
    expect(waiterQueue.status).toBe(200);
    const waiterPending = waiterQueue.body.find((r: any) => r.id === reqPendingId);
    expect(waiterPending).toMatchObject({
      roomId: room401Id,
      roomNumber: "401",
      floorName: "4th Floor",
      status: "pending",
    });
  });
});
