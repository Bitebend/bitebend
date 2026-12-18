import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";
import express from "express";

let mockDbUser: { id: number; role: string; restaurantId: number } | null = null;

vi.mock("@workspace/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => (mockDbUser ? [mockDbUser] : [])),
        })),
      })),
    })),
    insert: vi.fn(),
    update: vi.fn(),
  },
  users: { id: "id" },
  paymentScreenshotInbox: {
    id: "id",
    restaurantId: "restaurantId",
    imageHash: "imageHash",
    matchStatus: "matchStatus",
    matchedBillId: "matchedBillId",
    createdAt: "createdAt",
  },
  sessionBills: {
    id: "id",
    status: "status",
  },
}));

vi.mock("../middlewares/auth", () => ({
  requireOwner: (req: any, _res: any, next: any) => {
    req.user = { id: 10, email: "owner@test.com", role: "owner", restaurantId: 42 };
    next();
  },
}));

vi.mock("../lib/bridgeManager", () => ({
  getBridgeState: vi.fn(() => "stopped"),
  isBridgeManaged: vi.fn(() => false),
}));

describe("WhatsApp Recovery Routes, Error Propagation & Socket Proxy Auth", () => {
  const originalEnv = { ...process.env };
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      BRIDGE_URL: "http://127.0.0.1:3999",
      BRIDGE_API_SECRET: "super-secret-bridge-key",
      SESSION_SECRET: "session-secret-fallback-test",
    };
    mockDbUser = null;
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  async function withRouterServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
    const router = (await import("../routes/whatsappBridge")).default;
    const app = express();
    app.use(express.json());
    app.use(router);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    try {
      return await fn(`http://127.0.0.1:${addr.port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("rejects cross-tenant restaurantId access with 403 TENANT_MISMATCH on all owner WhatsApp routes", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as any;

    await withRouterServer(async (baseUrl) => {
      const checks = [
        originalFetch(`${baseUrl}/owner/whatsapp/connect`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ restaurantId: 99 }),
        }),
        originalFetch(`${baseUrl}/owner/whatsapp/disconnect`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ restaurantId: 99 }),
        }),
        originalFetch(`${baseUrl}/owner/whatsapp/refresh?restaurantId=99`, {
          method: "POST",
        }),
        originalFetch(`${baseUrl}/owner/whatsapp/status?restaurantId=99`),
        originalFetch(`${baseUrl}/owner/whatsapp/qr-status?restaurantId=99`),
        originalFetch(`${baseUrl}/owner/whatsapp/socket-token?restaurantId=99`),
      ];

      const responses = await Promise.all(checks);
      for (const res of responses) {
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.code).toBe("TENANT_MISMATCH");
      }
    });

    // Cross-tenant requests must be blocked BEFORE touching the bridge
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("validates connect mode and forwards verified tenant headers to the Bridge", async () => {
    const capturedCalls: Array<{ url: string; method: string; headers: any; body: any }> = [];
    globalThis.fetch = vi.fn(async (url: any, opts: any) => {
      capturedCalls.push({
        url: String(url),
        method: opts?.method ?? "GET",
        headers: opts?.headers ?? {},
        body: opts?.body ? JSON.parse(opts.body) : undefined,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          started: true,
          restaurantId: 42,
          status: "initialising",
          lifecycleState: "starting",
        }),
      } as any;
    });

    await withRouterServer(async (baseUrl) => {
      const badMode = await originalFetch(`${baseUrl}/owner/whatsapp/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "invalid_mode" }),
      });
      expect(badMode.status).toBe(400);

      const resumeRes = await originalFetch(`${baseUrl}/owner/whatsapp/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(resumeRes.status).toBe(200);

      const freshRes = await originalFetch(`${baseUrl}/owner/whatsapp/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "fresh_qr" }),
      });
      expect(freshRes.status).toBe(200);

      const refreshRes = await originalFetch(`${baseUrl}/owner/whatsapp/refresh`, {
        method: "POST",
      });
      expect(refreshRes.status).toBe(200);
      const refreshBody = await refreshRes.json();
      expect(refreshBody.wsToken).toBeTruthy();
    });

    expect(capturedCalls).toHaveLength(3);
    expect(capturedCalls[0].url).toBe("http://127.0.0.1:3999/api/whatsapp/connect");
    expect(capturedCalls[0].body).toEqual({ restaurantId: 42, mode: "resume" });
    expect(capturedCalls[0].headers["x-verified-restaurant-id"]).toBe("42");
    expect(capturedCalls[0].headers["x-bridge-secret"]).toBe("super-secret-bridge-key");

    expect(capturedCalls[1].body).toEqual({ restaurantId: 42, mode: "fresh_qr" });
    expect(capturedCalls[2].url).toBe("http://127.0.0.1:3999/api/whatsapp/refresh/42");
  });

  it("propagates Bridge HTTP 401 as 502 BRIDGE_AUTH_FAILED, HTTP 409 conflict, timeouts as 504, and tenant mismatches as 502", async () => {
    await withRouterServer(async (baseUrl) => {
      // 1. Bridge 401 Unauthorised -> 502 BRIDGE_AUTH_FAILED (never masked as not_initialised)
      globalThis.fetch = vi.fn(async () => ({
        ok: false,
        status: 401,
        json: async () => ({ success: false, error: "Unauthorised" }),
      })) as any;

      const status401 = await originalFetch(`${baseUrl}/owner/whatsapp/status`);
      expect(status401.status).toBe(502);
      const status401Body = await status401.json();
      expect(status401Body.code).toBe("BRIDGE_AUTH_FAILED");

      const qr401 = await originalFetch(`${baseUrl}/owner/whatsapp/qr-status`);
      expect(qr401.status).toBe(502);
      expect((await qr401.json()).code).toBe("BRIDGE_AUTH_FAILED");

      // 2. Bridge 409 SESSION_STILL_ACTIVE -> forwarded cleanly
      globalThis.fetch = vi.fn(async () => ({
        ok: false,
        status: 409,
        json: async () => ({
          success: false,
          conflict: true,
          errorCode: "SESSION_STILL_ACTIVE",
          error: "WhatsApp is currently connected.",
        }),
      })) as any;

      const conflictRes = await originalFetch(`${baseUrl}/owner/whatsapp/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "fresh_qr" }),
      });
      expect(conflictRes.status).toBe(409);
      const conflictBody = await conflictRes.json();
      expect(conflictBody.code).toBe("SESSION_STILL_ACTIVE");
      expect(conflictBody.conflict).toBe(true);

      // 3. Bridge Timeout -> 504 BRIDGE_TIMEOUT
      globalThis.fetch = vi.fn(async () => {
        const err = new Error("The operation timed out");
        err.name = "TimeoutError";
        throw err;
      }) as any;

      const timeoutRes = await originalFetch(`${baseUrl}/owner/whatsapp/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "resume" }),
      });
      expect(timeoutRes.status).toBe(504);
      expect((await timeoutRes.json()).code).toBe("BRIDGE_TIMEOUT");

      // 4. Bridge response with mismatched restaurantId -> 502 TENANT_VERIFICATION_FAILED
      globalThis.fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ success: true, restaurantId: 999, status: "connected" }),
      })) as any;

      const mismatchRes = await originalFetch(`${baseUrl}/owner/whatsapp/status`);
      expect(mismatchRes.status).toBe(502);
      expect((await mismatchRes.json()).code).toBe("TENANT_VERIFICATION_FAILED");
    });
  });

  it("enforces Socket.IO proxy authentication, wsToken validation, and cross-tenant isolation", async () => {
    const {
      createWhatsAppSocketToken,
      verifyWhatsAppSocketToken,
      authorizeWhatsAppProxyRequest,
      attachVerifiedProxyHeaders,
    } = await import("../lib/whatsappSocketAuth");

    const wsToken42 = createWhatsAppSocketToken({ restaurantId: 42, userId: 10 });
    expect(verifyWhatsAppSocketToken(wsToken42)?.restaurantId).toBe(42);
    expect(verifyWhatsAppSocketToken(wsToken42.slice(0, -2) + "ab")).toBeNull();

    // Missing restaurantId -> 400
    const missingId = await authorizeWhatsAppProxyRequest({
      url: "/whatsapp-bridge/socket.io/?EIO=4&transport=polling",
      headers: {},
    } as any);
    expect(missingId).toEqual({
      ok: false,
      status: 400,
      error: "Valid restaurantId query parameter is required",
    });

    // Missing auth -> 401
    const unauth = await authorizeWhatsAppProxyRequest({
      url: "/whatsapp-bridge/socket.io/?EIO=4&restaurantId=42",
      headers: {},
    } as any);
    expect(unauth).toEqual({ ok: false, status: 401, error: "Unauthorized" });

    // Cross-tenant wsToken (42 trying to access 99) -> 403
    const crossTenant = await authorizeWhatsAppProxyRequest({
      url: `/whatsapp-bridge/socket.io/?EIO=4&restaurantId=99&token=${encodeURIComponent(wsToken42)}`,
      headers: {},
    } as any);
    expect(crossTenant).toEqual({
      ok: false,
      status: 403,
      error: "Forbidden: cross-tenant Socket.IO access denied",
    });

    // Valid matching wsToken -> ok: true
    const validAuth = await authorizeWhatsAppProxyRequest({
      url: `/whatsapp-bridge/socket.io/?EIO=4&restaurantId=42&token=${encodeURIComponent(wsToken42)}`,
      headers: {},
    } as any);
    expect(validAuth).toEqual({ ok: true, restaurantId: 42 });

    // Session cookie owner fallback: wrong tenant -> 403, matching tenant -> ok: true
    mockDbUser = { id: 10, role: "owner", restaurantId: 42 };
    const sessionMismatch = await authorizeWhatsAppProxyRequest({
      url: "/whatsapp-bridge/socket.io/?EIO=4&restaurantId=77",
      headers: {},
      session: { userId: 10 },
    } as any);
    expect(sessionMismatch.ok).toBe(false);
    if (!sessionMismatch.ok) expect(sessionMismatch.status).toBe(403);

    const sessionMatch = await authorizeWhatsAppProxyRequest({
      url: "/whatsapp-bridge/socket.io/?EIO=4&restaurantId=42",
      headers: {},
      session: { userId: 10 },
    } as any);
    expect(sessionMatch).toEqual({ ok: true, restaurantId: 42 });

    // Proxy header injection verification
    const headersSet: Record<string, string> = {};
    attachVerifiedProxyHeaders(
      {
        setHeader(name: string, val: string) {
          headersSet[name] = val;
        },
      },
      { verifiedWhatsAppRestaurantId: 42 } as any,
    );
    expect(headersSet["x-bridge-secret"]).toBe("super-secret-bridge-key");
    expect(headersSet["x-verified-restaurant-id"]).toBe("42");
  });
});
