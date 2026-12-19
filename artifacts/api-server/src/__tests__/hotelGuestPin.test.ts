import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import express from "express";
import { fileURLToPath } from "node:url";
import type { PGlite as PGliteType } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import * as schema from "@workspace/db/schema";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { memClient, memPool } = await vi.hoisted(async () => {
  process.env["SESSION_SECRET"] = "test-hotel-guest-pin-session-secret-01234567";
  process.env["PROFILE_PIN_PEPPER"] = "test-pin-pepper-v1";
  process.env["PROFILE_PIN_PEPPER_VERSION"] = "1";
  process.env["PROFILE_PIN_OTP_PEPPER"] = "test-otp-pepper-v1";
  process.env["PROFILE_PIN_OTP_PEPPER_VERSION"] = "1";
  process.env["PROFILE_PIN_TOKEN_SECRET"] = "test-profile-pin-token-secret";
  process.env["HOTEL_GUEST_PIN_PEPPER"] = "test-hotel-guest-pin-pepper-01";
  process.env["HOTEL_GUEST_PIN_PEPPER_VERSION"] = "1";
  process.env["HOTEL_STAY_PIN_TOKEN_SECRET"] = "test-hotel-stay-pin-token-secret";
  process.env["HOTEL_PIN_INTERNAL_HMAC_SECRET"] = "test-hotel-pin-hmac-secret-0123456";
  process.env["CHAT_INTERNAL_HMAC_SECRET"] = "test-hotel-pin-hmac-secret-0123456";
  process.env["CHAT_APP_URL"] = "https://chat.bitebend.in";
  process.env["CHAT_PUBLIC_URL"] = "https://chat.bitebend.in";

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
  sendWhatsAppMessage: vi.fn().mockResolvedValue({ success: false, error: "WhatsApp Bridge is not connected" }),
  sendWhatsAppImage: vi.fn().mockResolvedValue({ success: true }),
  buildStatusMessage: vi.fn().mockReturnValue("mock-msg"),
  buildBillImageCaption: vi.fn().mockReturnValue("mock-bill"),
  sanitizeWhatsappNumber: vi.fn((p: string) => p),
  sendNewOrderPushToOwner: vi.fn().mockResolvedValue({ success: true }),
}));

import app from "../app";
import { resolveChatPublicBaseUrl, sha256Hex } from "../lib/hotelGuestPinCrypto";
import { resolveChatApiInternalUrls } from "../lib/chatSecurityClient";

const GUEST_ACCT_1 = "11111111-1111-4111-8111-111111111111";
const GUEST_ACCT_2 = "22222222-2222-4222-8222-222222222222";
const GUEST_ACCT_DIYA = "33333333-3333-4333-8333-333333333333";

async function reqJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any; headers: Headers }> {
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
  return { status: res.status, body: parsed, headers: res.headers };
}

function s2sHeaders(method: string, fullPath: string, body: unknown) {
  const secret = process.env["CHAT_INTERNAL_HMAC_SECRET"]!;
  const rawBody = JSON.stringify(body ?? {});
  const ts = String(Date.now());
  const nonce = crypto.randomBytes(16).toString("hex");
  const signingInput = `${method.toUpperCase()}\n${fullPath}\n${ts}\n${nonce}\n${sha256Hex(rawBody)}`;
  const sig = crypto.createHmac("sha256", secret).update(signingInput, "utf8").digest("hex");
  return {
    "x-bitebend-ts": ts,
    "x-bitebend-nonce": nonce,
    "x-bitebend-sig": sig,
  };
}

describe("Hotel Guest Room PIN, WhatsApp Activation Invite, Messaging Reset & Active Room Sessions", () => {
  let server: http.Server;
  let baseUrl = "";
  let mockChatServer: http.Server;
  let db: ReturnType<typeof drizzle<typeof schema>>;

  const sentResetLinks: Array<{
    staySessionId: number;
    guestAccountId: string;
    resetUrl: string;
    roomNumber: string;
  }> = [];
  const sentStayEvents: Array<{
    staySessionId: number;
    guestAccountId: string;
    eventKind: string;
    pinStatus: string;
  }> = [];

  let hotelOwnerAuth: Record<string, string>;
  let hotelId = 0;
  let hotelSlug = "";
  let floor1Id = 0;
  let room101Id = 0;
  let room102Id = 0;
  let tableT1Id = 0;
  let menuItemId = 0;
  let amenityId = 0;

  let stay1Id = 0;
  let activationToken = "";
  let resetToken = "";
  let pinProofToken = "";

  beforeAll(async () => {
    const chatApp = express();
    chatApp.use(express.json());
    chatApp.post("/api/internal/hotel-chat/send-reset-link", (req, res) => {
      const b = req.body as any;
      sentResetLinks.push({
        staySessionId: b.staySessionId,
        guestAccountId: b.guestAccountId,
        resetUrl: b.resetUrl,
        roomNumber: b.roomNumber,
      });
      res.json({ ok: true, conversationId: "conv-hotel-1", messageId: "msg-reset-1" });
    });
    chatApp.post("/api/internal/hotel-chat/notify-stay-event", (req, res) => {
      const b = req.body as any;
      sentStayEvents.push({
        staySessionId: b.staySessionId,
        guestAccountId: b.guestAccountId,
        eventKind: b.eventKind,
        pinStatus: b.pinStatus,
      });
      res.json({ ok: true, conversationId: "conv-hotel-1", messageId: "msg-evt-1" });
    });
    mockChatServer = http.createServer(chatApp);
    await new Promise<void>((r) => mockChatServer.listen(0, "127.0.0.1", r));
    const chatAddr = mockChatServer.address() as { port: number };
    process.env["CHAT_API_INTERNAL_URL"] = `http://127.0.0.1:${chatAddr.port}`;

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
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const [ownerUser] = await db
      .insert(schema.users)
      .values({
        name: "Hotel Owner",
        email: "pinowner@hotel.test",
        passwordHash: "hash",
        role: "owner",
      })
      .returning();

    const [hotel] = await db
      .insert(schema.restaurants)
      .values({
        ownerId: ownerUser.id,
        name: "Grand Plaza Hotel",
        slug: "grand-plaza-pin-test",
        email: "hotel@grandplaza.test",
        businessType: "hotel",
        hotelOrderHandlingMode: "combined",
        seatingLabel: "Table",
        cuisineType: "multi_cuisine",
        address: "100 Plaza Road",
        city: "Mumbai",
        phone: "9988776655",
        taxPercent: 5,
        isActive: true,
        approvalStatus: "approved",
        subscriptionStatus: "active",
        customerLimit: 500,
        customersUsed: 0,
        subscriptionExpiresAt: new Date(Date.now() + 30 * 86400_000),
      })
      .returning();
    hotelId = hotel.id;
    hotelSlug = hotel.slug;

    await db
      .update(schema.users)
      .set({ restaurantId: hotelId })
      .where(eq(schema.users.id, ownerUser.id));

    const sid = crypto.randomBytes(16).toString("hex");
    await memClient.query(
      `INSERT INTO sessions (sid, sess, expire) VALUES ($1, $2, NOW() + interval '1 day')`,
      [sid, JSON.stringify({ cookie: { originalMaxAge: 86400000 }, userId: ownerUser.id })],
    );
    const sig = crypto
      .createHmac("sha256", process.env["SESSION_SECRET"]!)
      .update(sid)
      .digest("base64")
      .replace(/=+$/, "");
    const signedCookie = `s:${sid}.${sig}`;
    hotelOwnerAuth = { Cookie: `connect.sid=${encodeURIComponent(signedCookie)}` };

    const [floor1] = await db
      .insert(schema.hotelFloors)
      .values({ restaurantId: hotelId, name: "Floor 1", floorNumber: 1, isActive: true })
      .returning();
    floor1Id = floor1.id;

    const [r101] = await db
      .insert(schema.hotelRooms)
      .values({ restaurantId: hotelId, floorId: floor1Id, roomNumber: "101", isActive: true })
      .returning();
    room101Id = r101.id;

    const [r102] = await db
      .insert(schema.hotelRooms)
      .values({ restaurantId: hotelId, floorId: floor1Id, roomNumber: "102", isActive: true })
      .returning();
    room102Id = r102.id;

    const [t1] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId: hotelId, tableNumber: "T1", area: "Lobby Cafe", isActive: true })
      .returning();
    tableT1Id = t1.id;

    const [cat] = await db
      .insert(schema.menuCategories)
      .values({ restaurantId: hotelId, name: "All Day", displayOrder: 1, isActive: true })
      .returning();

    const [item] = await db
      .insert(schema.menuItems)
      .values({
        restaurantId: hotelId,
        categoryId: cat.id,
        name: "Paneer Tikka",
        price: 300,
        isVeg: true,
        isAvailable: true,
        availableForRoomService: true,
        availableForDineIn: true,
      })
      .returning();
    menuItemId = item.id;

    const [amenity] = await db
      .insert(schema.hotelComplimentaryAmenities)
      .values({
        restaurantId: hotelId,
        name: "Extra Pillows",
        maxQuantity: 3,
        isActive: true,
      })
      .returning();
    amenityId = amenity.id;
  });

  afterAll(async () => {
    server.close();
    mockChatServer.close();
    await memClient.close();
  });

  it("checks in a guest with initial pinStatus not_linked and rejects unauthenticated S2S calls", async () => {
    const checkInRes = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      {
        roomId: room101Id,
        customerPhone: "9876543210",
        guestName: "Aarav Mehta",
        roomPhoneLock: true,
      },
      hotelOwnerAuth,
    );
    expect(checkInRes.status).toBe(201);
    stay1Id = checkInRes.body.id;
    expect(checkInRes.body.pinStatus).toBe("not_linked");

    const badS2s = await reqJson(baseUrl, "POST", "/api/internal/hotel-pin/invites/inspect", {
      rawToken: "test-token-1234567890",
    });
    expect(badS2s.status).toBe(401);
  });

  it("generates WhatsApp-only activation invite without exposing PINs and reports honest Bridge status", async () => {
    const inviteRes = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stay1Id}/pin/activation-invite`,
      {},
      hotelOwnerAuth,
    );
    expect(inviteRes.status).toBe(200);
    expect(inviteRes.body.deliveredViaBridge).toBe(false);
    expect(inviteRes.body.whatsappShareUrl).toContain("https://wa.me/");
    expect(inviteRes.body.inviteUrl).toContain("https://chat.bitebend.in/hotel-invite?token=");
    expect(inviteRes.body.whatsappMessage).toContain("Bitebend Messaging");
    expect(inviteRes.body.whatsappMessage).not.toMatch(/PIN:\s*\d{4}/i);
    expect(inviteRes.body.pinStatus).toBe("invitation_pending");

    const urlObj = new URL(inviteRes.body.inviteUrl);
    activationToken = urlObj.searchParams.get("token")!;
    expect(activationToken.length).toBeGreaterThan(20);

    const [invRow] = await db
      .select()
      .from(schema.hotelStayInvitations)
      .where(eq(schema.hotelStayInvitations.staySessionId, stay1Id));
    expect(invRow.tokenHash).not.toBe(activationToken);
    expect(invRow.invitationType).toBe("activation");

    const inspectPath = "/api/internal/hotel-pin/invites/inspect";
    const previewBody = { rawToken: activationToken };
    const previewHeaders = s2sHeaders("POST", inspectPath, previewBody);
    const previewRes = await reqJson(baseUrl, "POST", inspectPath, previewBody, previewHeaders);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.valid).toBe(true);
    expect(previewRes.body.roomNumber).toBe("101");
    expect(previewRes.body.customerPhone).toBeUndefined();
    expect(previewRes.body.maskedPhone).toMatch(/^[•*]+3210$/);

    // Replaying exact same nonce must be rejected 409
    const replay = await reqJson(baseUrl, "POST", inspectPath, previewBody, previewHeaders);
    expect(replay.status).toBe(409);
  });

  it("claims single-use invite via Messaging S2S, stores salted bcrypt hash, and rejects token replay", async () => {
    const activatePath = "/api/internal/hotel-pin/activate";
    const activateBody = {
      rawToken: activationToken,
      chatAccountId: GUEST_ACCT_1,
      pin: "4829",
      confirmPin: "4829",
    };
    const actRes = await reqJson(
      baseUrl,
      "POST",
      activatePath,
      activateBody,
      s2sHeaders("POST", activatePath, activateBody),
    );
    expect(actRes.status).toBe(200);
    expect(actRes.body.ok).toBe(true);
    expect(actRes.body.pinStatus).toBe("linked");
    expect(actRes.body.pinVersion).toBeGreaterThanOrEqual(2);

    const [stayRow] = await db
      .select()
      .from(schema.hotelStaySessions)
      .where(eq(schema.hotelStaySessions.id, stay1Id));
    expect(stayRow.pinStatus).toBe("linked");
    expect(stayRow.linkedChatAccountId).toBe(GUEST_ACCT_1);
    expect(stayRow.pinHash).toBeTruthy();
    expect(stayRow.pinHash).toMatch(/^\$2[aby]\$/);
    expect(stayRow.pinHash).not.toContain("4829");

    const replayBody = {
      rawToken: activationToken,
      chatAccountId: GUEST_ACCT_2,
      pin: "1234",
      confirmPin: "1234",
    };
    const replayRes = await reqJson(
      baseUrl,
      "POST",
      activatePath,
      replayBody,
      s2sHeaders("POST", activatePath, replayBody),
    );
    expect(replayRes.status).toBe(409);
    expect(replayRes.body.code).toBe("INVITE_ALREADY_USED");
  });

  it("enforces Room PIN on Room Service & Stay-Linked Dine-in while keeping Walk-in Dine-in and Complimentary Amenities PIN-free", async () => {
    const menuRes = await reqJson(baseUrl, "GET", `/api/menu/${hotelSlug}`);
    expect(menuRes.status).toBe(200);
    const r101Meta = menuRes.body.hotel.rooms.find((r: any) => r.id === room101Id);
    const r102Meta = menuRes.body.hotel.rooms.find((r: any) => r.id === room102Id);
    expect(r101Meta.pinRequired).toBe(true);
    expect(r101Meta.pinStatus).toBe("linked");
    expect(r102Meta.pinRequired).toBe(false);

    const accessNoPin = await reqJson(
      baseUrl,
      "POST",
      `/api/menu/${hotelSlug}/hotel/rooms/${room101Id}/check-access`,
      { phone: "9876543210" },
    );
    expect(accessNoPin.status).toBe(401);
    expect(accessNoPin.body.code).toBe("ROOM_PIN_REQUIRED");

    const rsNoPin = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      orderMode: "room_service",
      hotelRoomId: room101Id,
      customerName: "Aarav",
      customerPhone: "9876543210",
      items: [{ menuItemId, quantity: 1 }],
    });
    expect(rsNoPin.status).toBe(401);
    expect(rsNoPin.body.code).toBe("ROOM_PIN_REQUIRED");

    const stayDineInNoPin = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      orderMode: "dine_in",
      tableId: tableT1Id,
      tableNumber: "Lobby Cafe · T1",
      linkToHotelStay: true,
      customerName: "Aarav",
      customerPhone: "9876543210",
      items: [{ menuItemId, quantity: 1 }],
    });
    expect(stayDineInNoPin.status).toBe(401);
    expect(stayDineInNoPin.body.code).toBe("ROOM_PIN_REQUIRED");

    const amenityRes = await reqJson(
      baseUrl,
      "POST",
      `/api/menu/${hotelSlug}/hotel/amenity-requests`,
      {
        roomId: room101Id,
        amenityId,
        quantity: 2,
        customerPhone: "9876543210",
        customerName: "Aarav",
      },
    );
    expect(amenityRes.status).toBe(201);
    expect(amenityRes.body.isComplimentary).toBe(true);
    expect(amenityRes.body.chargeAmount).toBe(0);

    const walkInRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/orders`, {
      orderMode: "dine_in",
      tableId: tableT1Id,
      tableNumber: "Lobby Cafe · T1",
      customerName: "Walk-in Guest",
      customerPhone: "9111222333",
      items: [{ menuItemId, quantity: 1 }],
    });
    expect(walkInRes.status).toBe(201);
  });

  it("enforces progressive lockout on 5 wrong PIN attempts, then verifies correct PIN and authorizes orders", async () => {
    for (let i = 1; i <= 4; i++) {
      const bad = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/stays/verify-pin`, {
        roomId: room101Id,
        customerPhone: "9876543210",
        pin: "0000",
      });
      expect(bad.status).toBe(401);
      expect(bad.body.code).toBe("ROOM_PIN_INVALID");
    }
    const fifth = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/stays/verify-pin`, {
      roomId: room101Id,
      customerPhone: "9876543210",
      pin: "0000",
    });
    expect(fifth.status).toBe(429);
    expect(fifth.body.code).toBe("ROOM_PIN_LOCKED");

    const lockedGood = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/stays/verify-pin`, {
      roomId: room101Id,
      customerPhone: "9876543210",
      pin: "4829",
    });
    expect(lockedGood.status).toBe(429);

    await db
      .update(schema.hotelStaySessions)
      .set({ pinLockedUntil: null })
      .where(eq(schema.hotelStaySessions.id, stay1Id));

    const verifyRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/stays/verify-pin`, {
      roomId: room101Id,
      customerPhone: "9876543210",
      pin: "4829",
    });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.ok).toBe(true);
    expect(verifyRes.body.proofToken).toBeTruthy();
    pinProofToken = verifyRes.body.proofToken;

    const accessOk = await reqJson(
      baseUrl,
      "POST",
      `/api/menu/${hotelSlug}/hotel/rooms/${room101Id}/check-access`,
      { phone: "9876543210" },
      { "x-hotel-stay-pin-token": pinProofToken },
    );
    expect(accessOk.status).toBe(200);
    expect(accessOk.body.allowed).toBe(true);

    const rsOk = await reqJson(
      baseUrl,
      "POST",
      `/api/menu/${hotelSlug}/orders`,
      {
        orderMode: "room_service",
        hotelRoomId: room101Id,
        customerName: "Aarav",
        customerPhone: "9876543210",
        items: [{ menuItemId, quantity: 1 }],
      },
      { "x-hotel-stay-pin-token": pinProofToken },
    );
    expect(rsOk.status).toBe(201);
  });

  it("supports Forgot PIN immediate invalidation, rejects staff account override, and delivers reset link exclusively to linked Messaging account", async () => {
    const forgotRes = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/stays/forgot-pin`, {
      roomId: room101Id,
      customerPhone: "9876543210",
    });
    expect(forgotRes.status).toBe(200);
    expect(forgotRes.body.pinStatus).toBe("reset_requested");
    expect(forgotRes.body.message).toContain("Bitebend Messaging");

    const rsAfterForgot = await reqJson(
      baseUrl,
      "POST",
      `/api/menu/${hotelSlug}/orders`,
      {
        orderMode: "room_service",
        hotelRoomId: room101Id,
        customerName: "Aarav",
        customerPhone: "9876543210",
        items: [{ menuItemId, quantity: 1 }],
      },
      { "x-hotel-stay-pin-token": pinProofToken },
    );
    expect(rsAfterForgot.status).toBe(403);
    expect(rsAfterForgot.body.code).toBe("ROOM_PIN_RESET_PENDING");

    const overrideRes = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stay1Id}/pin/send-reset-link`,
      { chatAccountId: "attacker-acct" },
      hotelOwnerAuth,
    );
    expect(overrideRes.status).toBe(403);
    expect(overrideRes.body.code).toBe("CANNOT_OVERRIDE_MESSAGING_ACCOUNT");

    const dispatchRes = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stay1Id}/pin/send-reset-link`,
      {},
      hotelOwnerAuth,
    );
    expect(dispatchRes.status).toBe(200);
    expect(dispatchRes.body.ok).toBe(true);
    expect(dispatchRes.body.deliveryChannel).toBe("bitebend_messaging");
    expect(dispatchRes.body.pinStatus).toBe("reset_link_sent");
    expect(sentResetLinks.length).toBe(1);
    expect(sentResetLinks[0].guestAccountId).toBe(GUEST_ACCT_1);

    const resetUrl = new URL(sentResetLinks[0].resetUrl);
    resetToken = resetUrl.searchParams.get("token")!;
    expect(resetToken).toBeTruthy();

    const resetPath = "/api/internal/hotel-pin/reset";
    const wrongAcctReset = {
      rawToken: resetToken,
      chatAccountId: GUEST_ACCT_2,
      pin: "7391",
      confirmPin: "7391",
    };
    const wrongAcctRes = await reqJson(
      baseUrl,
      "POST",
      resetPath,
      wrongAcctReset,
      s2sHeaders("POST", resetPath, wrongAcctReset),
    );
    expect(wrongAcctRes.status).toBe(403);

    const goodReset = {
      rawToken: resetToken,
      chatAccountId: GUEST_ACCT_1,
      pin: "7391",
      confirmPin: "7391",
    };
    const goodResetRes = await reqJson(
      baseUrl,
      "POST",
      resetPath,
      goodReset,
      s2sHeaders("POST", resetPath, goodReset),
    );
    expect(goodResetRes.status).toBe(200);
    expect(goodResetRes.body.pinStatus).toBe("linked");

    const oldPinTry = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/stays/verify-pin`, {
      roomId: room101Id,
      customerPhone: "9876543210",
      pin: "4829",
    });
    expect(oldPinTry.status).toBe(401);

    const newPinTry = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/stays/verify-pin`, {
      roomId: room101Id,
      customerPhone: "9876543210",
      pin: "7391",
    });
    expect(newPinTry.status).toBe(200);
    pinProofToken = newPinTry.body.proofToken;
  });

  it("allows guest Change Room PIN inside official thread, supports room move & Active Sessions masked list, and invalidates PIN at checkout", async () => {
    const changePath = "/api/internal/hotel-pin/change";
    const changeBody = {
      restaurantId: hotelId,
      staySessionId: stay1Id,
      chatAccountId: GUEST_ACCT_1,
      currentPin: "7391",
      newPin: "9154",
      confirmPin: "9154",
    };
    const chRes = await reqJson(
      baseUrl,
      "POST",
      changePath,
      changeBody,
      s2sHeaders("POST", changePath, changeBody),
    );
    expect(chRes.status).toBe(200);
    expect(chRes.body.ok).toBe(true);

    const oldProofRes = await reqJson(
      baseUrl,
      "POST",
      `/api/menu/${hotelSlug}/hotel/rooms/${room101Id}/check-access`,
      { phone: "9876543210" },
      { "x-hotel-stay-pin-token": pinProofToken },
    );
    expect(oldProofRes.status).toBe(401);

    const verifyChanged = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/stays/verify-pin`, {
      roomId: room101Id,
      customerPhone: "9876543210",
      pin: "9154",
    });
    expect(verifyChanged.status).toBe(200);
    const updatedProofToken = verifyChanged.body.proofToken;

    const moveRes = await reqJson(
      baseUrl,
      "PATCH",
      `/api/owner/hotel/stays/${stay1Id}/reassign-room`,
      { targetRoomId: room102Id },
      hotelOwnerAuth,
    );
    expect(moveRes.status).toBe(200);
    expect(moveRes.body.roomId).toBe(room102Id);

    const activeRes = await reqJson(
      baseUrl,
      "GET",
      `/api/owner/hotel/active-sessions?q=102&pinStatus=linked`,
      undefined,
      hotelOwnerAuth,
    );
    expect(activeRes.status).toBe(200);
    expect(activeRes.body.items.length).toBe(1);
    const s = activeRes.body.items[0];
    expect(s.customerPhoneMasked).toMatch(/^[•*]+3210$/);
    expect(s.customerPhoneMasked).not.toBe("919876543210");
    expect(s.pinHash).toBeUndefined();
    expect(s.linkedChatAccountId).toBeUndefined();
    expect(s.messagingLinked).toBe(true);
    expect(activeRes.body.summaryCounts.pinLinkedCount).toBe(1);

    const checkoutRes = await reqJson(
      baseUrl,
      "PATCH",
      `/api/owner/hotel/stays/${stay1Id}/checkout`,
      { force: true },
      hotelOwnerAuth,
    );
    expect(checkoutRes.status).toBe(200);
    expect(checkoutRes.body.status).toBe("checked_out");
    expect(checkoutRes.body.pinStatus).toBe("expired");

    const [checkedOutStay] = await db
      .select()
      .from(schema.hotelStaySessions)
      .where(eq(schema.hotelStaySessions.id, stay1Id));
    expect(checkedOutStay.pinStatus).toBe("expired");
    expect(checkedOutStay.pinHash).toBeNull();
    await vi.waitFor(() => {
      expect(sentStayEvents.some((e) => e.staySessionId === stay1Id && e.eventKind === "checked_out")).toBe(true);
    });

    const postCheckoutVerify = await reqJson(
      baseUrl,
      "POST",
      `/api/menu/${hotelSlug}/hotel/stays/verify-pin`,
      { roomId: room102Id, customerPhone: "9876543210", pin: "9154" },
      { "x-hotel-stay-pin-token": updatedProofToken },
    );
    expect(postCheckoutVerify.status).toBe(404);

    const historyRes = await reqJson(
      baseUrl,
      "GET",
      `/api/owner/hotel/stays/history`,
      undefined,
      hotelOwnerAuth,
    );
    expect(historyRes.status).toBe(200);
    expect(historyRes.body.items.length).toBe(1);
    expect(historyRes.body.items[0].pinStatus).toBe("expired");
    expect(historyRes.body.items[0].customerPhoneMasked).toMatch(/^[•*]+3210$/);
  });

  it("allows staff to revoke an active Guest Room PIN from the dashboard", async () => {
    const checkIn2 = await reqJson(
      baseUrl,
      "POST",
      "/api/owner/hotel/stays/check-in",
      { roomId: room101Id, customerPhone: "9898989898", guestName: "Diya Kapoor" },
      hotelOwnerAuth,
    );
    expect(checkIn2.status).toBe(201);
    const stay2Id = checkIn2.body.id;

    const inv2 = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stay2Id}/pin/activation-invite`,
      {},
      hotelOwnerAuth,
    );
    expect(inv2.status).toBe(200);
    const tok2 = new URL(inv2.body.inviteUrl).searchParams.get("token")!;
    const activatePath = "/api/internal/hotel-pin/activate";
    const act2Body = { rawToken: tok2, chatAccountId: GUEST_ACCT_DIYA, pin: "2580", confirmPin: "2580" };
    const act2Res = await reqJson(baseUrl, "POST", activatePath, act2Body, s2sHeaders("POST", activatePath, act2Body));
    expect(act2Res.status).toBe(200);

    const revokeRes = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/hotel/stays/${stay2Id}/pin/revoke`,
      {},
      hotelOwnerAuth,
    );
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body.pinStatus).toBe("revoked");

    const verifyRevoked = await reqJson(baseUrl, "POST", `/api/menu/${hotelSlug}/hotel/stays/verify-pin`, {
      roomId: room101Id,
      customerPhone: "9898989898",
      pin: "2580",
    });
    expect(verifyRevoked.status).toBe(403);
    expect(verifyRevoked.body.code).toBe("ROOM_PIN_REVOKED");
  });

  it("resolves production Messaging base URL to https://chat.bitebend.in even behind container proxies/APPLET_ID, formats clickable WhatsApp paragraph URLs, and keeps local/preview overrides working", async () => {
    const savedEnv = {
      CHAT_APP_URL: process.env["CHAT_APP_URL"],
      CHAT_PUBLIC_URL: process.env["CHAT_PUBLIC_URL"],
      VITE_CHAT_URL: process.env["VITE_CHAT_URL"],
      CHAT_APP_ORIGIN: process.env["CHAT_APP_ORIGIN"],
      NODE_ENV: process.env["NODE_ENV"],
      APPLET_ID: process.env["APPLET_ID"],
      VITEST: process.env["VITEST"],
      SITE_URL: process.env["SITE_URL"],
      REPLIT_DEV_DOMAIN: process.env["REPLIT_DEV_DOMAIN"],
    };

    try {
      // 1. Production host header overrides accidental localhost env vars
      process.env["CHAT_APP_URL"] = "http://localhost:5174";
      process.env["VITE_CHAT_URL"] = "http://127.0.0.1:5174";
      delete process.env["CHAT_PUBLIC_URL"];
      delete process.env["CHAT_APP_ORIGIN"];
      process.env["APPLET_ID"] = "applet-container-id";
      expect(
        resolveChatPublicBaseUrl({ headers: { "x-forwarded-host": "portal.bitebend.in" } } as any),
      ).toBe("https://chat.bitebend.in");

      // 2. Proxy host localhost:3000 with SITE_URL pointing to bitebend.in also resolves to production Messaging URL
      process.env["SITE_URL"] = "https://www.bitebend.in";
      expect(
        resolveChatPublicBaseUrl({ headers: { host: "localhost:3000" } } as any),
      ).toBe("https://chat.bitebend.in");
      delete process.env["SITE_URL"];

      // 3. NODE_ENV=production without VITEST & without localhost-override defaults to https://chat.bitebend.in even with APPLET_ID set
      delete process.env["CHAT_APP_URL"];
      delete process.env["VITE_CHAT_URL"];
      delete process.env["VITEST"];
      process.env["NODE_ENV"] = "production";
      expect(resolveChatPublicBaseUrl({ headers: { host: "localhost:3000" } } as any)).toBe(
        "https://chat.bitebend.in",
      );

      // 4. Local development with localhost request and no override keeps http://localhost:5174
      process.env["NODE_ENV"] = "development";
      delete process.env["REPLIT_DEV_DOMAIN"];
      expect(resolveChatPublicBaseUrl({ headers: { host: "localhost:3000" } } as any)).toBe(
        "http://localhost:5174",
      );

      // 5. Preview environment uses explicit preview override if configured, avoiding localhost:5174
      process.env["CHAT_APP_URL"] = "https://chat-preview.run.app/";
      expect(
        resolveChatPublicBaseUrl({ headers: { host: "ais-dev-demo.run.app" } } as any),
      ).toBe("https://chat-preview.run.app");

      // 6. Real invitation endpoint on bitebend.in request headers produces blank-line-separated standalone HTTPS URL for WhatsApp clickability
      process.env["CHAT_APP_URL"] = "http://localhost:5174";
      process.env["CHAT_PUBLIC_URL"] = "http://localhost:5174";
      process.env["VITEST"] = savedEnv.VITEST ?? "true";
      const checkIn3 = await reqJson(
        baseUrl,
        "POST",
        "/api/owner/hotel/stays/check-in",
        { roomId: room102Id, customerPhone: "9811112233", guestName: "Mehek" },
        hotelOwnerAuth,
      );
      expect(checkIn3.status).toBe(201);

      const prodInviteRes = await reqJson(
        baseUrl,
        "POST",
        `/api/owner/hotel/stays/${checkIn3.body.id}/pin/activation-invite`,
        {},
        {
          ...hotelOwnerAuth,
          "x-forwarded-host": "portal.bitebend.in",
          origin: "https://portal.bitebend.in",
        },
      );
      expect(prodInviteRes.status).toBe(200);
      expect(prodInviteRes.body.inviteUrl).toMatch(/^https:\/\/chat\.bitebend\.in\/hotel-invite\?token=[A-Za-z0-9_-]+$/);
      expect(prodInviteRes.body.whatsappMessage).toContain(
        `\n\n${prodInviteRes.body.inviteUrl}\n\n`,
      );
      expect(prodInviteRes.body.whatsappMessage).not.toContain("localhost");
      expect(prodInviteRes.body.whatsappShareUrl).toContain(
        encodeURIComponent(prodInviteRes.body.inviteUrl),
      );

      // 7. Complete end-to-end invite -> inspect -> activate -> verify dashboard shows Linked status
      const tokenMatch = String(prodInviteRes.body.inviteUrl).match(/token=([^&]+)/);
      expect(tokenMatch?.[1]).toBeTruthy();
      const rawInviteToken = decodeURIComponent(tokenMatch![1]!);

      const inspectPath = "/api/internal/hotel-pin/invites/inspect";
      const inspectBody = { rawToken: rawInviteToken, chatAccountId: GUEST_ACCT_DIYA };
      const inspectRes = await reqJson(
        baseUrl,
        "POST",
        inspectPath,
        inspectBody,
        s2sHeaders("POST", inspectPath, inspectBody),
      );
      expect(inspectRes.status).toBe(200);
      expect(inspectRes.body.valid).toBe(true);
      expect(inspectRes.body.guestName).toBe("Mehek");
      expect(inspectRes.body.pinStatus).toBe("invitation_pending");

      const activatePath = "/api/internal/hotel-pin/activate";
      const activateBody = {
        rawToken: rawInviteToken,
        chatAccountId: GUEST_ACCT_DIYA,
        pin: "3478",
        confirmPin: "3478",
      };
      const activateRes = await reqJson(
        baseUrl,
        "POST",
        activatePath,
        activateBody,
        s2sHeaders("POST", activatePath, activateBody),
      );
      expect(activateRes.status).toBe(200);
      expect(activateRes.body.ok).toBe(true);
      expect(activateRes.body.pinStatus).toBe("linked");

      // Reusing consumed token must fail cleanly
      const replayRes = await reqJson(
        baseUrl,
        "POST",
        inspectPath,
        inspectBody,
        s2sHeaders("POST", inspectPath, inspectBody),
      );
      expect(replayRes.status).toBe(409);
      expect(replayRes.body.code).toBe("INVITE_ALREADY_USED");

      // Hotel Dashboard stays listing and stay PIN status endpoint must report Linked status for Mehek
      const staysRes = await reqJson(
        baseUrl,
        "GET",
        "/api/owner/hotel/stays",
        undefined,
        hotelOwnerAuth,
      );
      expect(staysRes.status).toBe(200);
      const mehekStay = (staysRes.body as any[]).find((s) => s.id === checkIn3.body.id);
      expect(mehekStay).toBeTruthy();
      expect(mehekStay.pinStatus).toBe("linked");
      expect(mehekStay.pinHash).toBeUndefined();

      const pinStatusRes = await reqJson(
        baseUrl,
        "GET",
        `/api/owner/hotel/stays/${checkIn3.body.id}/pin/status`,
        undefined,
        hotelOwnerAuth,
      );
      expect(pinStatusRes.status).toBe(200);
      expect(pinStatusRes.body.pinStatus).toBe("linked");

      // 8. Symmetric production Chat API internal URL resolution uses https://chat-api.bitebend.in
      delete process.env["APPLET_ID"];
      delete process.env["DEFAULT_APP_PORT"];
      delete process.env["CHAT_API_INTERNAL_URL"];
      delete process.env["VITE_CHAT_API_URL"];
      process.env["NODE_ENV"] = "production";
      expect(resolveChatApiInternalUrls()).toEqual(["https://chat-api.bitebend.in"]);

      process.env["CHAT_API_INTERNAL_URL"] = "http://chat-api.bitebend.in/api/";
      expect(resolveChatApiInternalUrls()).toEqual(["https://chat-api.bitebend.in"]);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
