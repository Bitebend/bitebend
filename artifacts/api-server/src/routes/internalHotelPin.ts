import crypto from "node:crypto";
import { Router, type Request, type Response, type RequestHandler } from "express";
import { and, desc, eq } from "drizzle-orm";
import {
  db,
  hotelStaySessions,
  internalRequestNonces,
  restaurants,
} from "@workspace/db";
import { sha256Hex } from "../lib/hotelGuestPinCrypto";
import {
  activatePinFromInvite,
  changePinFromMessaging,
  completePinResetFromMessaging,
  inspectActivationInvite,
  inspectResetToken,
} from "../lib/hotelGuestPinService";
import { respondSecurityContention } from "../lib/securityTx";

const router = Router();
const MAX_CLOCK_SKEW_MS = 60 * 1000;
const NONCE_TTL_MS = 5 * 60 * 1000;

function getHmacSecret(): string | null {
  const explicit = process.env["CHAT_INTERNAL_HMAC_SECRET"]?.trim();
  if (explicit) return explicit;
  const isAiStudio = Boolean(
    process.env["APPLET_ID"] || process.env["DEFAULT_APP_PORT"],
  );
  if (process.env["NODE_ENV"] === "production" && !isAiStudio) {
    return null;
  }
  return process.env["SESSION_SECRET"]?.trim() || "bitebend-dev-chat-handoff-hmac-secret";
}

const requireS2SHmac: RequestHandler = async (req, res, next) => {
  const secret = getHmacSecret();
  if (!secret) {
    res.status(503).json({ error: "HMAC secret not configured", code: "HMAC_NOT_CONFIGURED" });
    return;
  }
  const tsHeader = String(req.headers["x-bitebend-ts"] ?? "");
  const nonceHeader = String(req.headers["x-bitebend-nonce"] ?? "");
  const sigHeader = String(req.headers["x-bitebend-sig"] ?? "");

  const tsMs = Number(tsHeader);
  if (!tsHeader || !Number.isFinite(tsMs) || !nonceHeader || nonceHeader.length < 16 || !sigHeader) {
    res.status(401).json({ error: "Missing S2S authentication headers", code: "UNAUTHORIZED" });
    return;
  }
  if (Math.abs(Date.now() - tsMs) > MAX_CLOCK_SKEW_MS) {
    res.status(401).json({ error: "Request timestamp outside allowed clock skew", code: "STALE_TIMESTAMP" });
    return;
  }

  const method = req.method.toUpperCase();
  const fullPath = `${req.baseUrl}${req.path}`;
  let bodyCanonical = "";
  if (method !== "GET" && method !== "HEAD" && method !== "DELETE") {
    const rawBody = (req as Request & { rawBody?: string }).rawBody;
    if (typeof rawBody === "string") {
      bodyCanonical = rawBody;
    } else if (req.body && typeof req.body === "object" && Object.keys(req.body).length > 0) {
      bodyCanonical = JSON.stringify(req.body);
    }
  }

  const signingInput = `${method}\n${fullPath}\n${tsHeader}\n${nonceHeader}\n${sha256Hex(bodyCanonical)}`;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(signingInput, "utf8")
    .digest("hex");

  const sigBuf = Buffer.from(sigHeader, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    res.status(401).json({ error: "Invalid HMAC signature", code: "INVALID_SIGNATURE" });
    return;
  }

  const nonceHash = sha256Hex(nonceHeader);
  const nonceExpiresAt = new Date(Date.now() + NONCE_TTL_MS);
  const insertedNonce = await db
    .insert(internalRequestNonces)
    .values({ nonceHash, expiresAt: nonceExpiresAt })
    .onConflictDoNothing({ target: internalRequestNonces.nonceHash })
    .returning({ nonceHash: internalRequestNonces.nonceHash });

  if (insertedNonce.length === 0) {
    res.status(409).json({ error: "Replay nonce rejected", code: "REPLAY_DETECTED" });
    return;
  }

  next();
};

router.use("/internal/hotel-pin", requireS2SHmac);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isValidTokenString(v: unknown): v is string {
  return typeof v === "string" && v.length >= 16 && v.length <= 256;
}

function isValidUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

router.post("/internal/hotel-pin/invites/inspect", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (
    !isValidTokenString(b["rawToken"]) ||
    (b["chatAccountId"] !== undefined && b["chatAccountId"] !== null && !isValidUuid(b["chatAccountId"]))
  ) {
    res.status(400).json({ valid: false, code: "INVALID_REQUEST", error: "Invalid token parameter." });
    return;
  }
  const result = await inspectActivationInvite({
    rawToken: b["rawToken"],
    chatAccountId: (b["chatAccountId"] as string | null | undefined) ?? undefined,
  });
  res.status(result.status).json(result);
});

router.post("/internal/hotel-pin/activate", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (
    !isValidTokenString(b["rawToken"]) ||
    !isValidUuid(b["chatAccountId"]) ||
    typeof b["pin"] !== "string" ||
    typeof b["confirmPin"] !== "string"
  ) {
    res.status(400).json({ ok: false, code: "INVALID_REQUEST", error: "Invalid activation payload." });
    return;
  }
  try {
    const result = await activatePinFromInvite({
      rawToken: b["rawToken"],
      chatAccountId: b["chatAccountId"],
      pin: b["pin"],
      confirmPin: b["confirmPin"],
    });
    res.status(result.status).json(result);
  } catch (err) {
    if (respondSecurityContention(res, err)) return;
    throw err;
  }
});

router.post("/internal/hotel-pin/resets/inspect", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (!isValidTokenString(b["rawToken"]) || !isValidUuid(b["chatAccountId"])) {
    res.status(400).json({ valid: false, code: "INVALID_REQUEST", error: "Invalid reset token payload." });
    return;
  }
  const result = await inspectResetToken({
    rawToken: b["rawToken"],
    chatAccountId: b["chatAccountId"],
  });
  res.status(result.status).json(result);
});

router.post("/internal/hotel-pin/reset", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  if (
    !isValidTokenString(b["rawToken"]) ||
    !isValidUuid(b["chatAccountId"]) ||
    typeof b["pin"] !== "string" ||
    typeof b["confirmPin"] !== "string"
  ) {
    res.status(400).json({ ok: false, code: "INVALID_REQUEST", error: "Invalid reset payload." });
    return;
  }
  try {
    const result = await completePinResetFromMessaging({
      rawToken: b["rawToken"],
      chatAccountId: b["chatAccountId"],
      pin: b["pin"],
      confirmPin: b["confirmPin"],
    });
    res.status(result.status).json(result);
  } catch (err) {
    if (respondSecurityContention(res, err)) return;
    throw err;
  }
});

router.post("/internal/hotel-pin/change", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const restaurantId = Number(b["restaurantId"]);
  const staySessionId = Number(b["staySessionId"]);
  if (
    !Number.isInteger(restaurantId) ||
    restaurantId <= 0 ||
    !Number.isInteger(staySessionId) ||
    staySessionId <= 0 ||
    !isValidUuid(b["chatAccountId"]) ||
    typeof b["currentPin"] !== "string" ||
    typeof b["newPin"] !== "string" ||
    typeof b["confirmPin"] !== "string"
  ) {
    res.status(400).json({ ok: false, code: "INVALID_REQUEST", error: "Invalid change PIN payload." });
    return;
  }
  try {
    const result = await changePinFromMessaging({
      restaurantId,
      staySessionId,
      chatAccountId: b["chatAccountId"],
      currentPin: b["currentPin"],
      newPin: b["newPin"],
      confirmPin: b["confirmPin"],
    });
    res.status(result.status).json(result);
  } catch (err) {
    if (respondSecurityContention(res, err)) return;
    throw err;
  }
});

router.get("/internal/hotel-pin/stays/by-account/:accountId", async (req: Request, res: Response) => {
  const accountId = String(req.params.accountId ?? "").trim();
  if (!accountId) {
    res.status(400).json({ error: "Invalid accountId" });
    return;
  }
  const rows = await db
    .select({
      restaurantId: hotelStaySessions.restaurantId,
      hotelName: restaurants.name,
      hotelSlug: restaurants.slug,
      staySessionId: hotelStaySessions.id,
      roomId: hotelStaySessions.roomId,
      roomNumber: hotelStaySessions.roomNumberSnapshot,
      floorName: hotelStaySessions.floorNameSnapshot,
      pinStatus: hotelStaySessions.pinStatus,
      pinVersion: hotelStaySessions.pinVersion,
      stayStatus: hotelStaySessions.status,
      checkedInAt: hotelStaySessions.checkedInAt,
      checkedOutAt: hotelStaySessions.checkedOutAt,
    })
    .from(hotelStaySessions)
    .innerJoin(restaurants, eq(restaurants.id, hotelStaySessions.restaurantId))
    .where(and(eq(hotelStaySessions.linkedChatAccountId, accountId)))
    .orderBy(desc(hotelStaySessions.checkedInAt))
    .limit(20);

  res.json({
    stays: rows.map((r) => ({
      ...r,
      checkedInAt: r.checkedInAt.toISOString(),
      checkedOutAt: r.checkedOutAt?.toISOString() ?? null,
    })),
  });
});

export default router;
