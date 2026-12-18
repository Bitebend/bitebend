import { Router } from "express";
import { requireOwner } from "../middlewares/auth";
import { logger } from "../lib/logger";
import { db, paymentScreenshotInbox, sessionBills } from "@workspace/db";
import { eq, and, desc } from "drizzle-orm";
import { emitSessionScreenshotEvent, emitScreenshotInboxEvent } from "../lib/orderEvents";
import { matchAndAttachScreenshot } from "../lib/screenshotMatcher";
import { getBridgeState, isBridgeManaged } from "../lib/bridgeManager";
import { createWhatsAppSocketToken } from "../lib/whatsappSocketAuth";
import type { Request, RequestHandler, Response } from "express";

const router = Router();

import { getWhatsAppBridgeConfig, validateWhatsAppConfig } from "../lib/whatsappConfig";
export { getWhatsAppBridgeConfig, validateWhatsAppConfig };

const BRIDGE_REQUEST_TIMEOUT_MS = 15_000;
const BRIDGE_MUTATION_TIMEOUT_MS = 20_000;

export class BridgeHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly payload?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "BridgeHttpError";
  }
}

export class BridgeTimeoutError extends Error {
  constructor(message = "WhatsApp service request timed out") {
    super(message);
    this.name = "BridgeTimeoutError";
  }
}

function isWebhookAuthorized(reqSecret: string | undefined): boolean {
  const { webhookSecret } = getWhatsAppBridgeConfig();
  if (process.env.NODE_ENV === "production") {
    return Boolean(reqSecret && webhookSecret && reqSecret === webhookSecret);
  }
  if (webhookSecret) {
    return reqSecret === webhookSecret;
  }
  return true;
}

function bridgeHeaders(verifiedRestaurantId?: number): Record<string, string> {
  const { bridgeApiSecret } = getWhatsAppBridgeConfig();
  return {
    "Content-Type": "application/json",
    ...(bridgeApiSecret ? { "x-bridge-secret": bridgeApiSecret } : {}),
    ...(verifiedRestaurantId ? { "x-verified-restaurant-id": String(verifiedRestaurantId) } : {}),
  };
}

async function callBridge(
  path: string,
  method: string,
  body?: unknown,
  opts?: { verifiedRestaurantId?: number; timeoutMs?: number },
): Promise<Record<string, unknown>> {
  const { bridgeUrl } = getWhatsAppBridgeConfig();
  const timeoutMs = opts?.timeoutMs ?? BRIDGE_REQUEST_TIMEOUT_MS;

  let res: globalThis.Response;
  try {
    res = await fetch(`${bridgeUrl}${path}`, {
      method,
      headers: bridgeHeaders(opts?.verifiedRestaurantId),
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const e = err as Error;
    if (e?.name === "TimeoutError" || e?.name === "AbortError" || /timed?\s*out/i.test(e?.message ?? "")) {
      throw new BridgeTimeoutError("WhatsApp service did not respond in time. Please try again.");
    }
    throw err;
  }

  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    data = {};
  }

  if (res.ok === false) {
    const bridgeErr = typeof data.error === "string" ? data.error : `WhatsApp Bridge error (HTTP ${res.status})`;
    const bridgeCode =
      typeof data.errorCode === "string"
        ? data.errorCode
        : res.status === 401
          ? "BRIDGE_AUTH_FAILED"
          : `BRIDGE_HTTP_${res.status}`;
    throw new BridgeHttpError(
      res.status === 401 ? 502 : res.status,
      res.status === 401
        ? "WhatsApp Bridge authentication failed. Check BRIDGE_API_SECRET configuration."
        : bridgeErr,
      bridgeCode,
      data,
    );
  }

  if (
    opts?.verifiedRestaurantId &&
    typeof data.restaurantId === "number" &&
    data.restaurantId !== opts.verifiedRestaurantId
  ) {
    throw new BridgeHttpError(
      502,
      "Tenant verification failed on WhatsApp Bridge response.",
      "TENANT_VERIFICATION_FAILED",
    );
  }

  return data;
}

function resolveVerifiedOwnerTenant(
  req: Request,
  res: Response,
): { restaurantId: number; userId: number } | null {
  const restaurantId = req.user?.restaurantId;
  const userId = req.user?.id ?? 0;

  if (!restaurantId || !Number.isInteger(restaurantId) || restaurantId <= 0) {
    res.status(400).json({ error: "No restaurant associated with this account" });
    return null;
  }

  const bodyTenant = (req.body as { restaurantId?: unknown } | undefined)?.restaurantId;
  const queryTenant = req.query?.restaurantId;
  const paramTenant = req.params?.restaurantId;

  for (const supplied of [bodyTenant, queryTenant, paramTenant]) {
    if (supplied !== undefined && supplied !== null && supplied !== "") {
      const parsed = Number(supplied);
      if (!Number.isInteger(parsed) || parsed !== restaurantId) {
        res.status(403).json({
          error: "Forbidden: cross-tenant WhatsApp access denied",
          code: "TENANT_MISMATCH",
        });
        return null;
      }
    }
  }

  return { restaurantId, userId };
}

function handleBridgeActionError(
  err: unknown,
  res: Response,
  opts: {
    restaurantId: number;
    unreachableStatus?: number;
    unreachableMessage?: string;
  },
): void {
  if (err instanceof BridgeTimeoutError) {
    res.status(504).json({
      success: false,
      restaurantId: opts.restaurantId,
      error: err.message,
      code: "BRIDGE_TIMEOUT",
      bridgeReachable: true,
    });
    return;
  }

  if (err instanceof BridgeHttpError) {
    res.status(err.status).json({
      success: false,
      restaurantId: opts.restaurantId,
      ...(err.payload ?? {}),
      error: err.message,
      code: err.code ?? "BRIDGE_ERROR",
      bridgeReachable: true,
    });
    return;
  }

  const bridgeState = getBridgeState();
  const managed = isBridgeManaged();
  if (managed && (bridgeState === "starting" || bridgeState === "restarting")) {
    res.json({
      success: true,
      restaurantId: opts.restaurantId,
      status: "initialising",
      lifecycleState: "starting",
      bridgeReachable: true,
      bridgeStarting: true,
    });
    return;
  }

  res.status(opts.unreachableStatus ?? 503).json({
    success: false,
    restaurantId: opts.restaurantId,
    error: opts.unreachableMessage ?? "WhatsApp Bridge is not available.",
    code: "BRIDGE_UNREACHABLE",
    bridgeReachable: false,
  });
}

export function normalizeInboundPhone(
  customerPhone: string,
  senderJid?: string,
): string | null {
  const digits = customerPhone.replace(/\D/g, "").replace(/^0+/, "");
  if (!digits) return null;

  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  if (digits.length === 11 && digits.startsWith("0")) return `91${digits.slice(1)}`;

  const senderUser = senderJid?.split("@")[0] ?? "";
  const isOpaqueLid = Boolean(senderJid?.endsWith("@lid") && digits === senderUser);
  if (!isOpaqueLid && digits.length >= 10 && digits.length <= 15) {
    return digits;
  }

  return null;
}

function sniffImageMimeFromBuffer(buf: Buffer): string | null {
  if (buf.byteLength < 3) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return "image/png";
  if (
    buf.byteLength >= 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) return "image/webp";
  if (
    buf.byteLength >= 6 &&
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) return "image/gif";
  return null;
}

export function sanitizeScreenshotDataUrl(
  rawUrl: string,
): { ok: true; dataUrl: string } | { ok: false; error: string } {
  const match = rawUrl.match(/^data:([^;,]+)?(?:;[^,]*)?,(.*)$/is);
  if (!match) {
    return { ok: false, error: "Invalid image data URI format" };
  }
  const rawMime = (match[1] ?? "").trim().toLowerCase();
  const base64Payload = (match[2] ?? "").replace(/\s+/g, "");
  if (!base64Payload) {
    return { ok: false, error: "Empty payment screenshot image data" };
  }
  const decoded = Buffer.from(base64Payload, "base64");
  if (decoded.byteLength === 0) {
    return { ok: false, error: "Corrupt or empty payment screenshot image payload" };
  }
  const sniffed = sniffImageMimeFromBuffer(decoded);
  const mime = sniffed ?? (rawMime.startsWith("image/") ? rawMime : "image/jpeg");
  return { ok: true, dataUrl: `data:${mime};base64,${base64Payload}` };
}

// ── Owner: trigger WhatsApp QR / connect / retry ──────────────────────────────
const connectHandler: RequestHandler = async (req, res) => {
  const tenant = resolveVerifiedOwnerTenant(req, res);
  if (!tenant) return;

  const rawMode = (req.body as { mode?: unknown } | undefined)?.mode;
  if (rawMode !== undefined && rawMode !== "resume" && rawMode !== "fresh_qr") {
    res.status(400).json({ error: 'mode must be "resume" or "fresh_qr"' });
    return;
  }
  const mode = rawMode ?? "resume";

  try {
    const data = await callBridge(
      "/api/whatsapp/connect",
      "POST",
      { restaurantId: tenant.restaurantId, mode },
      { verifiedRestaurantId: tenant.restaurantId, timeoutMs: BRIDGE_MUTATION_TIMEOUT_MS },
    );
    res.json({ ...data, bridgeReachable: true });
  } catch (err) {
    handleBridgeActionError(err, res, {
      restaurantId: tenant.restaurantId,
      unreachableStatus: 503,
      unreachableMessage: "WhatsApp Bridge is not available.",
    });
  }
};

// ── Owner: disconnect & wipe old session explicitly ───────────────────────────
const disconnectHandler: RequestHandler = async (req, res) => {
  const tenant = resolveVerifiedOwnerTenant(req, res);
  if (!tenant) return;

  try {
    const data = await callBridge(
      "/api/whatsapp/disconnect",
      "POST",
      { restaurantId: tenant.restaurantId },
      { verifiedRestaurantId: tenant.restaurantId, timeoutMs: BRIDGE_MUTATION_TIMEOUT_MS },
    );
    res.json({ ...data, bridgeReachable: true });
  } catch (err) {
    if (err instanceof BridgeTimeoutError) {
      res.status(504).json({ error: err.message, code: "BRIDGE_TIMEOUT" });
      return;
    }
    if (err instanceof BridgeHttpError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(503).json({ error: "WhatsApp Bridge unreachable", code: "BRIDGE_UNREACHABLE" });
  }
};

// ── Owner: non-destructive status refresh probe ───────────────────────────────
const refreshHandler: RequestHandler = async (req, res) => {
  const tenant = resolveVerifiedOwnerTenant(req, res);
  if (!tenant) return;
  const wsToken = createWhatsAppSocketToken(tenant);

  try {
    const data = await callBridge(
      `/api/whatsapp/refresh/${tenant.restaurantId}`,
      "POST",
      undefined,
      { verifiedRestaurantId: tenant.restaurantId, timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS },
    );
    res.json({ ...data, bridgeReachable: true, wsToken });
  } catch (err) {
    handleBridgeActionError(err, res, {
      restaurantId: tenant.restaurantId,
      unreachableStatus: 503,
      unreachableMessage: "WhatsApp Bridge unreachable",
    });
  }
};

// ── Owner: get current status + diagnostics + wsToken ─────────────────────────
const statusHandler: RequestHandler = async (req, res) => {
  const tenant = resolveVerifiedOwnerTenant(req, res);
  if (!tenant) return;
  const wsToken = createWhatsAppSocketToken(tenant);

  try {
    const data = await callBridge(
      `/api/whatsapp/status/${tenant.restaurantId}`,
      "GET",
      undefined,
      { verifiedRestaurantId: tenant.restaurantId },
    );
    res.json({ ...data, bridgeReachable: true, wsToken });
  } catch (err) {
    if (err instanceof BridgeHttpError || err instanceof BridgeTimeoutError) {
      const status = err instanceof BridgeTimeoutError ? 504 : err.status;
      const code = err instanceof BridgeTimeoutError ? "BRIDGE_TIMEOUT" : (err.code ?? "BRIDGE_ERROR");
      res.status(status).json({
        success: false,
        restaurantId: tenant.restaurantId,
        status: "auth_failed",
        lifecycleState: "error",
        bridgeReachable: true,
        error: err.message,
        code,
        wsToken,
      });
      return;
    }

    const bridgeState = getBridgeState();
    const managed = isBridgeManaged();

    if (managed && (bridgeState === "starting" || bridgeState === "restarting")) {
      res.json({
        success: true,
        status: "initialising",
        lifecycleState: "starting",
        bridgeReachable: true,
        bridgeStarting: true,
        restaurantId: tenant.restaurantId,
        wsToken,
      });
    } else {
      res.json({
        success: true,
        status: "not_initialised",
        lifecycleState: "disconnected",
        bridgeReachable: false,
        restaurantId: tenant.restaurantId,
        wsToken,
        lastError: {
          code: "BRIDGE_UNREACHABLE",
          message: "WhatsApp Bridge service is currently unreachable.",
          recoverable: true,
          occurredAt: new Date().toISOString(),
        },
      });
    }
  }
};

// ── Owner: get QR status (REST poll fallback) ──────────────────────────────────
const qrStatusHandler: RequestHandler = async (req, res) => {
  const tenant = resolveVerifiedOwnerTenant(req, res);
  if (!tenant) return;

  try {
    const data = await callBridge(
      `/api/whatsapp/qr-status/${tenant.restaurantId}`,
      "GET",
      undefined,
      { verifiedRestaurantId: tenant.restaurantId },
    );
    res.json({ ...data, bridgeReachable: true });
  } catch (err) {
    if (err instanceof BridgeHttpError || err instanceof BridgeTimeoutError) {
      const status = err instanceof BridgeTimeoutError ? 504 : err.status;
      const code = err instanceof BridgeTimeoutError ? "BRIDGE_TIMEOUT" : (err.code ?? "BRIDGE_ERROR");
      res.status(status).json({
        success: false,
        restaurantId: tenant.restaurantId,
        status: "auth_failed",
        lifecycleState: "error",
        qr: null,
        generatedAt: null,
        expiresAt: null,
        bridgeReachable: true,
        error: err.message,
        code,
      });
      return;
    }

    const bridgeState = getBridgeState();
    const managed = isBridgeManaged();

    if (managed && (bridgeState === "starting" || bridgeState === "restarting")) {
      res.json({
        success: true,
        restaurantId: tenant.restaurantId,
        status: "initialising",
        qr: null,
        generatedAt: null,
        expiresAt: null,
        bridgeReachable: true,
        bridgeStarting: true,
      });
    } else {
      res.json({
        success: false,
        restaurantId: tenant.restaurantId,
        status: "not_initialised",
        qr: null,
        generatedAt: null,
        expiresAt: null,
        bridgeReachable: false,
      });
    }
  }
};

const socketTokenHandler: RequestHandler = (req, res) => {
  const tenant = resolveVerifiedOwnerTenant(req, res);
  if (!tenant) return;
  const wsToken = createWhatsAppSocketToken(tenant);
  res.json({ success: true, restaurantId: tenant.restaurantId, wsToken });
};

router.post("/owner/whatsapp/connect",      requireOwner, connectHandler);
router.post("/owner/whatsapp/disconnect",   requireOwner, disconnectHandler);
router.post("/owner/whatsapp/refresh",      requireOwner, refreshHandler);
router.get("/owner/whatsapp/status",        requireOwner, statusHandler);
router.get("/owner/whatsapp/qr-status",     requireOwner, qrStatusHandler);
router.get("/owner/whatsapp/socket-token",  requireOwner, socketTokenHandler);

// ── Incoming webhook from the bridge (general messages) ───────────────────────
router.post("/whatsapp/incoming", ((req, res) => {
  const secret = req.headers["x-webhook-secret"];
  if (!isWebhookAuthorized(typeof secret === "string" ? secret : undefined)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const { restaurantId, customerPhone, messageType, text, imageUrl, timestamp } = req.body as {
    restaurantId: number;
    customerPhone: string;
    messageType: string;
    text?: string;
    imageUrl?: string;
    timestamp: string;
  };

  logger.info(
    { restaurantId, customerPhone, messageType, timestamp },
    "[whatsapp:incoming] message received"
  );

  void text; void imageUrl;

  res.json({ ok: true });
}) as RequestHandler);

// ── Payment screenshot webhook from the bridge ────────────────────────────────
// IMPORTANT: every screenshot is persisted in paymentScreenshotInbox BEFORE
// automatic matching. A failed/ambiguous match therefore remains visible in
// the owner's Payment Screenshot Inbox instead of being discarded.
router.post("/whatsapp/payment-screenshot", (async (req, res) => {
  const secret = req.headers["x-webhook-secret"];
  if (!isWebhookAuthorized(typeof secret === "string" ? secret : undefined)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const body = req.body as {
    restaurantId?: number;
    customerPhone?: string;
    senderJid?: string;
    imageUrl?: string;
    timestamp?: string;
  };

  const restaurantId = body.restaurantId;
  const customerPhone = body.customerPhone ?? "";
  const senderJid = body.senderJid;
  const imageUrl = body.imageUrl ?? "";
  const receivedAt = body.timestamp ? new Date(body.timestamp) : new Date();

  if (!restaurantId || !customerPhone || !imageUrl) {
    res.status(400).json({
      error: "restaurantId, customerPhone and imageUrl are required",
    });
    return;
  }

  if (Number.isNaN(receivedAt.getTime())) {
    res.status(400).json({ error: "timestamp must be a valid ISO date" });
    return;
  }

  logger.info(
    { restaurantId, customerPhone, senderJid, timestamp: receivedAt.toISOString() },
    "[whatsapp:payment-screenshot] screenshot received",
  );

  // Normalize the sender phone. For @lid messages the bridge may only be able
  // to provide an opaque LID number; those screenshots are still stored in the
  // inbox and can be manually attached by staff.
  const normalizedPhone = normalizeInboundPhone(customerPhone, senderJid);

  // Download the image into the database-owned data URL. We do this before
  // inserting the inbox row so the inbox always contains a usable screenshot.
  let screenshotDataUrl: string;
  if (imageUrl.startsWith("data:")) {
    const sanitized = sanitizeScreenshotDataUrl(imageUrl);
    if (!sanitized.ok) {
      logger.warn(
        { restaurantId, customerPhone, senderJid, error: sanitized.error },
        "[whatsapp:payment-screenshot] rejected invalid or empty data URI",
      );
      res.status(400).json({ error: sanitized.error });
      return;
    }
    screenshotDataUrl = sanitized.dataUrl;
  } else {
    try {
      const imageRes = await fetch(imageUrl, { signal: AbortSignal.timeout(15_000) });
      if (!imageRes.ok) throw new Error(`HTTP ${imageRes.status} fetching image`);
      const rawContentType = imageRes.headers.get("content-type") ?? "image/jpeg";
      const headerMime = rawContentType.split(";")[0]?.trim().toLowerCase() || "image/jpeg";
      const buffer = Buffer.from(await imageRes.arrayBuffer());
      if (buffer.byteLength === 0) {
        throw new Error("Bridge returned an empty image body");
      }
      const finalMime = sniffImageMimeFromBuffer(buffer) ?? (headerMime.startsWith("image/") ? headerMime : "image/jpeg");
      screenshotDataUrl = `data:${finalMime};base64,${buffer.toString("base64")}`;
    } catch (error) {
      logger.error(
        { restaurantId, imageUrl, error: (error as Error).message },
        "[whatsapp:payment-screenshot] failed to fetch image",
      );
      res.status(502).json({ error: "Failed to fetch image from bridge" });
      return;
    }
  }

  const { createHash } = await import("node:crypto");
  const imageHash = createHash("sha256").update(screenshotDataUrl).digest("hex");

  // Persist FIRST. Duplicate screenshots are retained for auditability.
  // Only skip auto-matching when an active matched bill is still awaiting_verification
  // or paid — if the prior copy was unmatched or its bill was rejected back to 'sent',
  // allow this resend to run through the matcher normally.
  const [existingDuplicate] = await db
    .select({
      id: paymentScreenshotInbox.id,
      matchStatus: paymentScreenshotInbox.matchStatus,
      matchedBillId: paymentScreenshotInbox.matchedBillId,
    })
    .from(paymentScreenshotInbox)
    .where(
      and(
        eq(paymentScreenshotInbox.restaurantId, restaurantId),
        eq(paymentScreenshotInbox.imageHash, imageHash),
      ),
    )
    .orderBy(desc(paymentScreenshotInbox.createdAt))
    .limit(1);

  let shouldSkipDuplicateMatch = false;
  if (existingDuplicate?.matchStatus === "matched") {
    if (existingDuplicate.matchedBillId) {
      const [priorBill] = await db
        .select({ status: sessionBills.status })
        .from(sessionBills)
        .where(eq(sessionBills.id, existingDuplicate.matchedBillId))
        .limit(1);
      shouldSkipDuplicateMatch = !priorBill || priorBill.status === "awaiting_verification" || priorBill.status === "paid";
    } else {
      shouldSkipDuplicateMatch = true;
    }
  }

  const [inboxEntry] = await db
    .insert(paymentScreenshotInbox)
    .values({
      restaurantId,
      receivedAt,
      senderJid: senderJid ?? null,
      senderPhone: normalizedPhone ?? customerPhone,
      screenshotData: screenshotDataUrl,
      source: "whatsapp",
      matchStatus: "unmatched",
      imageHash,
      isDuplicate: !!existingDuplicate,
      duplicateOfId: existingDuplicate?.id ?? null,
    })
    .returning();

  if (!inboxEntry) {
    res.status(500).json({ error: "Failed to create screenshot inbox entry" });
    return;
  }

  // An active-matched duplicate is deliberately left in the inbox for staff visibility.
  // It is never allowed to overwrite/replace an active verified/pending bill automatically.
  if (shouldSkipDuplicateMatch && existingDuplicate) {
    emitScreenshotInboxEvent(restaurantId, {
      inboxId: inboxEntry.id,
      matchStatus: "unmatched",
      receivedAt: receivedAt.toISOString(),
      isDuplicate: true,
    });

    logger.warn(
      { restaurantId, inboxId: inboxEntry.id, duplicateOfId: existingDuplicate.id },
      "[whatsapp:payment-screenshot] duplicate of active-matched screenshot stored in inbox",
    );

    res.json({
      ok: true,
      inboxId: inboxEntry.id,
      matched: "none",
      reason: "duplicate",
    });
    return;
  }

  let outcome;
  try {
    outcome = await matchAndAttachScreenshot({
      restaurantId,
      senderJid,
      normalizedPhone,
      screenshotDataUrl,
      now: receivedAt,
    });
  } catch (error) {
    logger.error(
      { restaurantId, inboxId: inboxEntry.id, error: (error as Error).message },
      "[whatsapp:payment-screenshot] matching failed after inbox persistence",
    );
    // Keep the inbox row as unmatched. A later retry can safely run the matcher.
    emitScreenshotInboxEvent(restaurantId, {
      inboxId: inboxEntry.id,
      matchStatus: "unmatched",
      receivedAt: receivedAt.toISOString(),
      isDuplicate: false,
    });
    res.status(202).json({ ok: true, inboxId: inboxEntry.id, matched: "none", reason: "matching_failed" });
    return;
  }

  if (outcome.ok) {
    await db
      .update(paymentScreenshotInbox)
      .set({
        matchStatus: "matched",
        matchedSessionId: outcome.sessionId,
        matchedBillId: outcome.sessionBillId,
        matchingStrategy: outcome.strategy,
        attachedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(paymentScreenshotInbox.id, inboxEntry.id));

    emitSessionScreenshotEvent(restaurantId, {
      sessionId: outcome.sessionId,
      billId: outcome.sessionBillId,
      tableNumber: outcome.tableNumber,
      billNumber: outcome.billNumber,
      total: outcome.total,
      customerPhone: outcome.effectivePhone ?? normalizedPhone ?? customerPhone,      
    });

    emitScreenshotInboxEvent(restaurantId, {
      inboxId: inboxEntry.id,
      matchStatus: "matched",
      receivedAt: receivedAt.toISOString(),
      isDuplicate: false,
    });

    logger.info(
      {
        event: "screenshot_matched",
        restaurantId,
        inboxId: inboxEntry.id,
        sessionBillId: outcome.sessionBillId,
        strategy: outcome.strategy,
      },
      "[whatsapp:payment-screenshot] screenshot matched and attached",
    );

    res.json({
      ok: true,
      inboxId: inboxEntry.id,
      matched: "session_bill",
      sessionBillId: outcome.sessionBillId,
    });
    return;
  }

  const matchStatus = outcome.reason === "ambiguous_phone_multiple_bills"
    ? "ambiguous"
    : "unmatched";

  await db
    .update(paymentScreenshotInbox)
    .set({
      matchStatus,
      matchingStrategy: null,
      updatedAt: new Date(),
    })
    .where(eq(paymentScreenshotInbox.id, inboxEntry.id));

  emitScreenshotInboxEvent(restaurantId, {
    inboxId: inboxEntry.id,
    matchStatus,
    receivedAt: receivedAt.toISOString(),
    isDuplicate: false,
  });

  logger.warn(
    {
      event: "screenshot_unmatched",
      restaurantId,
      inboxId: inboxEntry.id,
      reason: outcome.reason,
      candidates: outcome.candidates,
    },
    "[whatsapp:payment-screenshot] screenshot retained in inbox for manual review",
  );

  res.json({
    ok: true,
    inboxId: inboxEntry.id,
    matched: "none",
    reason: outcome.reason,
  });
}) as RequestHandler);

export default router;
