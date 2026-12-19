import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import crypto from "node:crypto";
import express from "express";

vi.hoisted(() => {
  process.env["CHAT_PGLITE_DIR"] = ":memory:";
  process.env["CHAT_INTERNAL_HMAC_SECRET"] = "test-hotel-pin-chat-secret-0123456789";
  process.env["CHAT_PHONE_PEPPER"] = "test-chat-phone-pepper";
  process.env["CHAT_ADMIN_SECRET"] = "test-chat-admin-secret";
  process.env["CHAT_HOTEL_RESET_SEAL_KEY"] = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  delete process.env["DATABASE_URL"];
  delete process.env["CHAT_DATABASE_URL"];
});

import { createChatApp } from "../app";
import { chatPool, ensureChatDbReady } from "../db";
import { sha256Hex } from "../lib/crypto";
import {
  inspectHotelInviteS2S,
  normalizeInternalServiceUrl,
  resolveApiServerCandidates,
} from "../lib/hmacClient";

function extractCookieJar(prevCookie: string, setCookieHeaders: string[]): string {
  const map = new Map<string, string>();
  if (prevCookie) {
    for (const part of prevCookie.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0) map.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }
  for (const header of setCookieHeaders) {
    const kv = header.split(";")[0];
    const eq = kv.indexOf("=");
    if (eq <= 0) continue;
    const name = kv.slice(0, eq).trim();
    const val = kv.slice(eq + 1).trim();
    if (!val || header.toLowerCase().includes("max-age=0")) {
      map.delete(name);
    } else {
      map.set(name, val);
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function makeDevicePayload(matrixDeviceId: string) {
  return {
    deviceLabel: "Vitest Browser",
    matrixDeviceId,
    deviceKeysJson: {
      keys: {
        [`ed25519:${matrixDeviceId}`]: `ed_${matrixDeviceId}`,
        [`curve25519:${matrixDeviceId}`]: `curve_${matrixDeviceId}`,
      },
    },
    oneTimeKeys: {
      "signed_curve25519:AA0": { key: `otpk_${matrixDeviceId}_0` },
    },
    fallbackKey: {
      "signed_curve25519:FB1": { key: `fb_${matrixDeviceId}` },
    },
  };
}

describe("Bitebend Chat-API Official Hotel Stay Thread, Invite Activation & Sealed Reset Links", () => {
  let server: http.Server;
  let baseUrl: string;
  let mockApiServer: http.Server;

  let guest1Cookie = "";
  let guest1AccountId = "";
  let guest2Cookie = "";
  let officialConversationId = "";

  const VALID_INVITE_TOKEN = "valid-invite-token-1234567890";
  const SECRET_RESET_TOKEN = "secret-reset-token-1234567890";

  const mockStayState = {
    restaurantId: 42,
    hotelName: "Ocean View Hotel",
    hotelSlug: "ocean-view-hotel",
    staySessionId: 501,
    roomId: 12,
    roomNumber: "204",
    floorName: "Floor 2",
    pinStatus: "invitation_pending",
    pinVersion: 0,
    stayStatus: "active",
    guestAccountId: null as string | null,
    resetTokenUsed: false,
  };

  beforeAll(async () => {
    const mockApp = express();
    mockApp.use(express.json());

    mockApp.post("/api/internal/hotel-pin/invites/inspect", (req, res) => {
      const { rawToken } = req.body as { rawToken?: string };
      if (rawToken !== VALID_INVITE_TOKEN) {
        res.status(404).json({ valid: false, code: "INVITE_INVALID", error: "Invalid invite" });
        return;
      }
      res.json({
        valid: true,
        restaurantId: mockStayState.restaurantId,
        hotelName: mockStayState.hotelName,
        hotelSlug: mockStayState.hotelSlug,
        staySessionId: mockStayState.staySessionId,
        roomId: mockStayState.roomId,
        roomNumber: mockStayState.roomNumber,
        floorName: mockStayState.floorName,
        maskedPhone: "******4321",
        pinStatus: mockStayState.pinStatus,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
    });

    mockApp.post("/api/internal/hotel-pin/activate", (req, res) => {
      const { rawToken, chatAccountId } = req.body as { rawToken?: string; chatAccountId?: string };
      if (rawToken !== VALID_INVITE_TOKEN) {
        res.status(404).json({ ok: false, code: "INVITE_INVALID", error: "Invalid invite" });
        return;
      }
      mockStayState.guestAccountId = chatAccountId ?? null;
      mockStayState.pinStatus = "linked";
      mockStayState.pinVersion = 1;
      res.json({
        ok: true,
        restaurantId: mockStayState.restaurantId,
        hotelName: mockStayState.hotelName,
        hotelSlug: mockStayState.hotelSlug,
        staySessionId: mockStayState.staySessionId,
        roomId: mockStayState.roomId,
        roomNumber: mockStayState.roomNumber,
        floorName: mockStayState.floorName,
        guestAccountId: chatAccountId,
        pinStatus: mockStayState.pinStatus,
        pinVersion: mockStayState.pinVersion,
        stayStatus: mockStayState.stayStatus,
      });
    });

    mockApp.post("/api/internal/hotel-pin/reset", (req, res) => {
      const { rawToken, chatAccountId } = req.body as { rawToken?: string; chatAccountId?: string };
      if (rawToken !== SECRET_RESET_TOKEN || mockStayState.resetTokenUsed) {
        res.status(409).json({ ok: false, code: "RESET_INVALID", error: "Invalid or used reset" });
        return;
      }
      if (chatAccountId !== mockStayState.guestAccountId) {
        res.status(403).json({ ok: false, code: "CHAT_ACCOUNT_MISMATCH", error: "Account mismatch" });
        return;
      }
      mockStayState.resetTokenUsed = true;
      mockStayState.pinStatus = "linked";
      mockStayState.pinVersion += 1;
      res.json({
        ok: true,
        restaurantId: mockStayState.restaurantId,
        hotelName: mockStayState.hotelName,
        hotelSlug: mockStayState.hotelSlug,
        staySessionId: mockStayState.staySessionId,
        roomId: mockStayState.roomId,
        roomNumber: mockStayState.roomNumber,
        floorName: mockStayState.floorName,
        guestAccountId: chatAccountId,
        pinStatus: mockStayState.pinStatus,
        pinVersion: mockStayState.pinVersion,
        stayStatus: mockStayState.stayStatus,
      });
    });

    mockApp.post("/api/internal/hotel-pin/change", (req, res) => {
      const { chatAccountId } = req.body as { chatAccountId?: string };
      if (chatAccountId !== mockStayState.guestAccountId) {
        res.status(403).json({ ok: false, code: "CHAT_ACCOUNT_MISMATCH", error: "Unauthorized" });
        return;
      }
      mockStayState.pinVersion += 1;
      res.json({
        ok: true,
        restaurantId: mockStayState.restaurantId,
        hotelName: mockStayState.hotelName,
        hotelSlug: mockStayState.hotelSlug,
        staySessionId: mockStayState.staySessionId,
        roomId: mockStayState.roomId,
        roomNumber: mockStayState.roomNumber,
        floorName: mockStayState.floorName,
        guestAccountId: chatAccountId,
        pinStatus: "linked",
        pinVersion: mockStayState.pinVersion,
        stayStatus: "active",
      });
    });

    mockApiServer = http.createServer(mockApp);
    await new Promise<void>((r) => mockApiServer.listen(0, "127.0.0.1", r));
    const addrMock = mockApiServer.address() as { port: number };
    process.env["API_SERVER_INTERNAL_URL"] = `http://127.0.0.1:${addrMock.port}`;

    await ensureChatDbReady();
    server = http.createServer(createChatApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    guest1AccountId = crypto.randomUUID();
    const r1 = await fetch(`${baseUrl}/api/chat/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        proposedAccountId: guest1AccountId,
        displayName: "Guest One",
        mobileNumber: "9876543210",
        device: makeDevicePayload("DEV_G1"),
      }),
    });
    expect(r1.status).toBe(201);
    guest1Cookie = extractCookieJar("", r1.headers.getSetCookie?.() ?? []);

    const r2 = await fetch(`${baseUrl}/api/chat/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        proposedAccountId: crypto.randomUUID(),
        displayName: "Guest Two",
        mobileNumber: "9811112222",
        device: makeDevicePayload("DEV_G2"),
      }),
    });
    expect(r2.status).toBe(201);
    guest2Cookie = extractCookieJar("", r2.headers.getSetCookie?.() ?? []);
  });

  afterAll(async () => {
    server.close();
    mockApiServer.close();
    await chatPool.end();
  });

  it("previews invite, activates PIN into official hotel thread, and blocks freeform replies & participant edits", async () => {
    const previewRes = await fetch(`${baseUrl}/api/chat/hotel/invites/preview?token=${VALID_INVITE_TOKEN}`);
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as any;
    expect(previewJson.roomNumber).toBe("204");

    const actRes = await fetch(`${baseUrl}/api/chat/hotel/invites/claim-and-activate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: guest1Cookie },
      body: JSON.stringify({
        token: VALID_INVITE_TOKEN,
        pin: "4829",
        confirmPin: "4829",
      }),
    });
    expect(actRes.status).toBe(200);
    const actJson = (await actRes.json()) as any;
    expect(actJson.ok).toBe(true);
    officialConversationId = actJson.conversationId;
    expect(officialConversationId).toBeTruthy();

    const convsRes = await fetch(`${baseUrl}/api/chat/conversations`, {
      headers: { Cookie: guest1Cookie },
    });
    expect(convsRes.status).toBe(200);
    const convsJson = (await convsRes.json()) as { conversations: any[] };
    const hotelConv = convsJson.conversations.find((c) => c.id === officialConversationId);
    expect(hotelConv).toBeTruthy();
    expect(hotelConv.kind).toBe("hotel_stay_official");
    expect(hotelConv.hotelStay.roomNumber).toBe("204");
    expect(hotelConv.hotelStay.pinStatus).toBe("linked");

    const freeformRes = await fetch(`${baseUrl}/api/chat/conversations/${officialConversationId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: guest1Cookie },
      body: JSON.stringify({ eventType: "m.room.message", body: "Hello?" }),
    });
    expect(freeformRes.status).toBe(403);
    const freeformErr = (await freeformRes.json()) as any;
    expect(freeformErr.code).toBe("HOTEL_THREAD_READONLY");

    const modMembersRes = await fetch(`${baseUrl}/api/chat/conversations/${officialConversationId}/members`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: guest1Cookie },
      body: JSON.stringify({ username: "guest2" }),
    });
    expect(modMembersRes.status).toBe(403);
  });

  it("seals resetUrl with AES-256-GCM in DB and unseals ONLY for verified guest account recipient", async () => {
    const endpointPath = "/api/internal/hotel-chat/send-reset-link";
    const resetPayload = {
      restaurantId: mockStayState.restaurantId,
      staySessionId: mockStayState.staySessionId,
      roomId: mockStayState.roomId,
      roomNumber: mockStayState.roomNumber,
      floorName: mockStayState.floorName,
      hotelName: mockStayState.hotelName,
      hotelSlug: mockStayState.hotelSlug,
      guestAccountId: guest1AccountId,
      pinVersion: 2,
      invitationId: 77,
      rawResetToken: SECRET_RESET_TOKEN,
      resetUrl: `https://chat.bitebend.in/hotel-reset?token=${SECRET_RESET_TOKEN}`,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    const raw = JSON.stringify(resetPayload);
    const ts = String(Date.now());
    const nonce = crypto.randomBytes(16).toString("hex");
    const signingInput = `POST\n${endpointPath}\n${ts}\n${nonce}\n${sha256Hex(raw)}`;
    const sig = crypto
      .createHmac("sha256", process.env["CHAT_INTERNAL_HMAC_SECRET"]!)
      .update(signingInput, "utf8")
      .digest("hex");

    const s2sRes = await fetch(`${baseUrl}${endpointPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bitebend-ts": ts,
        "x-bitebend-nonce": nonce,
        "x-bitebend-sig": sig,
      },
      body: raw,
    });
    expect(s2sRes.status).toBe(200);

    const resetPayload2 = {
      ...resetPayload,
      pinVersion: 3,
      invitationId: 78,
      rawResetToken: `${SECRET_RESET_TOKEN}-v2`,
      resetUrl: `https://chat.bitebend.in/hotel-reset?token=${SECRET_RESET_TOKEN}-v2`,
    };
    const raw2 = JSON.stringify(resetPayload2);
    const ts2 = String(Date.now());
    const nonce2 = crypto.randomBytes(16).toString("hex");
    const sig2 = crypto
      .createHmac("sha256", process.env["CHAT_INTERNAL_HMAC_SECRET"]!)
      .update(`POST\n${endpointPath}\n${ts2}\n${nonce2}\n${sha256Hex(raw2)}`, "utf8")
      .digest("hex");

    const s2sRes2 = await fetch(`${baseUrl}${endpointPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bitebend-ts": ts2,
        "x-bitebend-nonce": nonce2,
        "x-bitebend-sig": sig2,
      },
      body: raw2,
    });
    expect(s2sRes2.status).toBe(200);

    const g1MsgsRes = await fetch(`${baseUrl}/api/chat/conversations/${officialConversationId}/messages`, {
      headers: { Cookie: guest1Cookie },
    });
    expect(g1MsgsRes.status).toBe(200);
    const g1MsgsJson = (await g1MsgsRes.json()) as { messages: any[] };
    const resetMsgs = g1MsgsJson.messages.filter((m) => m.payloadJson?.kind === "hotel_pin_reset_link");
    expect(resetMsgs).toHaveLength(2);
    expect(resetMsgs[0].payloadJson.resetLinkStatus).toBe("superseded");
    expect(resetMsgs[0].payloadJson.resetUrl).toBeUndefined();
    expect(resetMsgs[1].payloadJson.resetLinkStatus).toBe("active");
    expect(resetMsgs[1].payloadJson.resetUrl).toBe(resetPayload2.resetUrl);
    expect(resetMsgs[1].payloadJson.sealedResetUrl).toBeUndefined();

    const g2MsgsRes = await fetch(`${baseUrl}/api/chat/conversations/${officialConversationId}/messages`, {
      headers: { Cookie: guest2Cookie },
    });
    expect(g2MsgsRes.status).toBe(403);

    const compRes = await fetch(`${baseUrl}/api/chat/hotel/resets/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: guest1Cookie },
      body: JSON.stringify({
        token: SECRET_RESET_TOKEN,
        pin: "7391",
        confirmPin: "7391",
      }),
    });
    expect(compRes.status).toBe(200);

    // After reset completion (pinStatus=linked), even the latest reset link must become "completed" with resetUrl stripped
    const afterCompleteRes = await fetch(`${baseUrl}/api/chat/conversations/${officialConversationId}/messages`, {
      headers: { Cookie: guest1Cookie },
    });
    expect(afterCompleteRes.status).toBe(200);
    const afterCompleteJson = (await afterCompleteRes.json()) as { messages: any[] };
    const postResetMsgs = afterCompleteJson.messages.filter((m) => m.payloadJson?.kind === "hotel_pin_reset_link");
    expect(postResetMsgs[0].payloadJson.resetLinkStatus).toBe("superseded");
    expect(postResetMsgs[1].payloadJson.resetLinkStatus).toBe("completed");
    expect(postResetMsgs[1].payloadJson.resetUrl).toBeUndefined();

    const chRes = await fetch(`${baseUrl}/api/chat/hotel/stays/${mockStayState.staySessionId}/pin/change`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: guest1Cookie },
      body: JSON.stringify({
        restaurantId: mockStayState.restaurantId,
        currentPin: "7391",
        newPin: "9154",
        confirmPin: "9154",
      }),
    });
    expect(chRes.status).toBe(200);
  });

  it("resolves production central API URL to https://api.bitebend.in instead of localhost:3000 and normalizes/upgrades misconfigured URLs", async () => {
    const savedEnv = {
      NODE_ENV: process.env["NODE_ENV"],
      APPLET_ID: process.env["APPLET_ID"],
      DEFAULT_APP_PORT: process.env["DEFAULT_APP_PORT"],
      VITEST: process.env["VITEST"],
      API_SERVER_INTERNAL_URL: process.env["API_SERVER_INTERNAL_URL"],
      API_SERVER_URL: process.env["API_SERVER_URL"],
    };

    try {
      delete process.env["APPLET_ID"];
      delete process.env["DEFAULT_APP_PORT"];
      delete process.env["API_SERVER_INTERNAL_URL"];
      delete process.env["API_SERVER_URL"];
      process.env["NODE_ENV"] = "production";

      // Production chat-api without API_SERVER_INTERNAL_URL must target https://api.bitebend.in (never localhost:3000)
      expect(resolveApiServerCandidates()).toEqual(["https://api.bitebend.in"]);

      // Strips trailing /api and enforces HTTPS on Bitebend public domains
      expect(normalizeInternalServiceUrl("api.bitebend.in/api/")).toEqual({
        url: "https://api.bitebend.in",
        isPrivateOrLocal: false,
      });
      expect(normalizeInternalServiceUrl("http://api.bitebend.in/api")).toEqual({
        url: "https://api.bitebend.in",
        isPrivateOrLocal: false,
      });

      process.env["API_SERVER_INTERNAL_URL"] = "https://api.bitebend.in/api/";
      expect(resolveApiServerCandidates()).toEqual(["https://api.bitebend.in"]);

      // Unset VITEST with private/localhost internal URL adds https://api.bitebend.in as network fallback
      delete process.env["VITEST"];
      process.env["API_SERVER_INTERNAL_URL"] = "http://localhost:3000";
      expect(resolveApiServerCandidates()).toEqual([
        "http://localhost:3000",
        "https://api.bitebend.in",
      ]);

      // In local development without override, keeps localhost:3000
      process.env["NODE_ENV"] = "development";
      delete process.env["API_SERVER_INTERNAL_URL"];
      expect(resolveApiServerCandidates()).toEqual(["http://localhost:3000"]);
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("returns explicit 503 API_SERVER_UNREACHABLE only when no target is reachable, and verifies live S2S invite inspect when reachable", async () => {
    const prevUrl = process.env["API_SERVER_INTERNAL_URL"];
    try {
      // Confirm reachable mock returns 200 valid preview
      const okPreview = await inspectHotelInviteS2S(VALID_INVITE_TOKEN, guest1AccountId);
      expect(okPreview.ok).toBe(true);
      expect(okPreview.status).toBe(200);
      expect(okPreview.data["roomNumber"]).toBe("204");

      // Bind an ephemeral port and immediately close it to guarantee ECONNREFUSED
      const deadServer = http.createServer();
      await new Promise<void>((r) => deadServer.listen(0, "127.0.0.1", r));
      const deadPort = (deadServer.address() as { port: number }).port;
      await new Promise<void>((r) => deadServer.close(() => r()));

      process.env["API_SERVER_INTERNAL_URL"] = `http://127.0.0.1:${deadPort}`;
      const unreachable = await inspectHotelInviteS2S(VALID_INVITE_TOKEN, guest1AccountId);
      expect(unreachable.ok).toBe(false);
      expect(unreachable.status).toBe(503);
      expect(unreachable.data["code"]).toBe("API_SERVER_UNREACHABLE");
    } finally {
      if (prevUrl === undefined) delete process.env["API_SERVER_INTERNAL_URL"];
      else process.env["API_SERVER_INTERNAL_URL"] = prevUrl;
    }
  });
});
