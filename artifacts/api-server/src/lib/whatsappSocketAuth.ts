import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Request } from "express";
import { getWhatsAppBridgeConfig } from "./whatsappConfig";
import { getSessionSecret, verifyToken } from "./token";
import { db, users } from "@workspace/db";
import { eq } from "drizzle-orm";

const SOCKET_TOKEN_TTL_MS = 10 * 60 * 1000; // 10 minutes

export interface WhatsAppSocketTokenPayload {
  restaurantId: number;
  userId: number;
  exp: number;
}

function getSigningSecret(): string {
  const { bridgeApiSecret } = getWhatsAppBridgeConfig();
  return bridgeApiSecret || getSessionSecret();
}

function safeTimingEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createWhatsAppSocketToken(params: {
  restaurantId: number;
  userId: number;
}): string {
  const payload: WhatsAppSocketTokenPayload = {
    restaurantId: params.restaurantId,
    userId: params.userId,
    exp: Date.now() + SOCKET_TOKEN_TTL_MS,
  };
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(data)
    .digest("base64url");
  return `${data}.${sig}`;
}

export function verifyWhatsAppSocketToken(
  token: string,
): WhatsAppSocketTokenPayload | null {
  if (!token || typeof token !== "string") return null;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return null;
  const data = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!data || !sig) return null;

  const expectedSig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(data)
    .digest("base64url");
  if (!safeTimingEqual(sig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(data, "base64url").toString("utf8"),
    ) as Partial<WhatsAppSocketTokenPayload>;
    if (
      typeof parsed.restaurantId !== "number" ||
      !Number.isInteger(parsed.restaurantId) ||
      parsed.restaurantId <= 0 ||
      typeof parsed.userId !== "number" ||
      typeof parsed.exp !== "number" ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    return {
      restaurantId: parsed.restaurantId,
      userId: parsed.userId,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export type ProxyAuthResult =
  | { ok: true; restaurantId: number }
  | { ok: false; status: 400 | 401 | 403; error: string };

export async function authorizeWhatsAppProxyRequest(
  req: IncomingMessage & { session?: { userId?: number } },
): Promise<ProxyAuthResult> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const rawRestaurantId = url.searchParams.get("restaurantId");
  const restaurantId = rawRestaurantId ? parseInt(rawRestaurantId, 10) : NaN;

  if (!Number.isInteger(restaurantId) || restaurantId <= 0) {
    return { ok: false, status: 400, error: "Valid restaurantId query parameter is required" };
  }

  // 1. Short-lived signed socket token (used by cross-origin Portal WebSocket & polling)
  const rawToken =
    url.searchParams.get("token") ||
    (typeof req.headers["x-wa-socket-token"] === "string"
      ? req.headers["x-wa-socket-token"]
      : undefined);

  if (rawToken) {
    const payload = verifyWhatsAppSocketToken(rawToken);
    if (!payload) {
      return { ok: false, status: 401, error: "Invalid or expired WhatsApp socket token" };
    }
    if (payload.restaurantId !== restaurantId) {
      return { ok: false, status: 403, error: "Forbidden: cross-tenant Socket.IO access denied" };
    }
    return { ok: true, restaurantId };
  }

  // 2. Fallback: Express session cookie or Authorization Bearer token
  let userId: number | undefined = req.session?.userId;
  if (!userId) {
    const rawAuth =
      req.headers.authorization ||
      (typeof req.headers["x-auth-token"] === "string" ? req.headers["x-auth-token"] : undefined);
    if (rawAuth) {
      const tokenStr = rawAuth.startsWith("Bearer ") ? rawAuth.slice(7).trim() : rawAuth.trim();
      const verified = verifyToken(tokenStr);
      if (verified?.userId) userId = verified.userId;
    }
  }

  if (!userId) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  try {
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user || user.role !== "owner") {
      return { ok: false, status: 403, error: "Forbidden" };
    }
    if (user.restaurantId !== restaurantId) {
      return { ok: false, status: 403, error: "Forbidden: cross-tenant Socket.IO access denied" };
    }
    return { ok: true, restaurantId };
  } catch {
    return { ok: false, status: 401, error: "Unauthorized" };
  }
}

export function attachVerifiedProxyHeaders(
  proxyReq: { setHeader: (name: string, value: string) => void },
  req: IncomingMessage,
): void {
  const verifiedRestaurantId = (req as Request & { verifiedWhatsAppRestaurantId?: number })
    .verifiedWhatsAppRestaurantId;
  const { bridgeApiSecret } = getWhatsAppBridgeConfig();
  if (bridgeApiSecret) {
    proxyReq.setHeader("x-bridge-secret", bridgeApiSecret);
  }
  if (verifiedRestaurantId) {
    proxyReq.setHeader("x-verified-restaurant-id", String(verifiedRestaurantId));
  }
}
