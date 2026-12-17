import crypto from "node:crypto";
import type { Request, Response } from "express";
import { and, asc, desc, eq, gte, inArray, lte, ne, sql } from "drizzle-orm";
import {
  db,
  customerPhoneOtpChallenges,
  hotelCheckoutSettlementItems,
  hotelCheckoutSettlements,
  hotelFloors,
  hotelRooms,
  hotelStayActivityLogs,
  hotelStaySessions,
  orderItems,
  orders,
  restaurants,
  restaurantTables,
  sessionBills,
  tableSessions,
} from "@workspace/db";
import { logger } from "./logger";
import {
  generateNumericOtp,
  getOtpPepperConfig,
  maskPhone,
  normalizePhone,
} from "./profilePinCrypto";
import { getWhatsAppBridgeConfig } from "./whatsappConfig";
import {
  invalidateStayPinOnCheckoutTx,
  notifyChatStayEventNonBlocking,
} from "./hotelGuestPinService";

export type BusinessType = "restaurant" | "hotel";
export type HotelOrderHandlingMode = "combined" | "separate";
export type OrderMode = "dine_in" | "takeaway" | "room_service";

export function isHotelPhoneOtpEnabled(): boolean {
  return process.env["ENABLE_HOTEL_PHONE_OTP"] === "true";
}

export const CUSTOMER_PHONE_COOKIE_NAME = "bb_cust_verified";
export const CUSTOMER_PHONE_PROOF_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const CUSTOMER_OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const CUSTOMER_OTP_COOLDOWN_MS = 5 * 1000; // 5 seconds cooldown to stop rapid brute spam while staying responsive
const CUSTOMER_OTP_MAX_PER_15M = 10;

// ── Test hook (strictly for automated tests; never exposed over HTTP) ─────────
export interface HotelOtpTestHookPayload {
  challengeId: string;
  restaurantId: number;
  customerPhone: string;
  roomId: number | null;
  otp: string;
}

type HotelOtpTestListener = (payload: HotelOtpTestHookPayload) => void;
let hotelOtpTestListener: HotelOtpTestListener | null = null;

export function registerHotelOtpTestHook(listener: HotelOtpTestListener | null): void {
  hotelOtpTestListener = listener;
}

export function clearHotelOtpTestHook(): void {
  hotelOtpTestListener = null;
}

export function normalizeRoomNumberValue(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim();
}

export function normalizeFloorNameValue(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim();
}

function getCustomerProofSigningKey(): Buffer {
  const isAiStudio = Boolean(
    process.env["APPLET_ID"] || process.env["DEFAULT_APP_PORT"],
  );
  const isProd = process.env["NODE_ENV"] === "production" && !isAiStudio;
  const baseSecret =
    process.env["CUSTOMER_PHONE_TOKEN_SECRET"]?.trim() ||
    process.env["SESSION_SECRET"]?.trim();
  if (!baseSecret && isProd) {
    throw new Error("FATAL: SESSION_SECRET or CUSTOMER_PHONE_TOKEN_SECRET is required in production");
  }
  const root = baseSecret || "bitebend-dev-customer-phone-proof-secret";
  return crypto
    .createHmac("sha256", root)
    .update("BB-CUSTOMER-HOTEL-PHONE-PROOF-KEY-V1", "utf8")
    .digest();
}

export interface CustomerPhoneProofClaims {
  v: 1;
  kind: "cust_hotel_phone";
  rid: number;
  ph: string;
  mode?: "otp" | "device";
  oids?: number[];
  iat: number;
  exp: number;
}

export function signCustomerPhoneProofToken(params: {
  restaurantId: number;
  phone: string;
  mode?: "otp" | "device";
  orderIds?: number[];
  ttlMs?: number;
  nowMs?: number;
}): { token: string; expiresAt: number } {
  const iat = params.nowMs ?? Date.now();
  const exp = iat + (params.ttlMs ?? CUSTOMER_PHONE_PROOF_TTL_MS);
  const mode = params.mode ?? "otp";
  const dedupedOrderIds =
    mode === "device" && Array.isArray(params.orderIds)
      ? [...new Set(params.orderIds.filter((id) => Number.isInteger(id) && id > 0))].slice(-50)
      : undefined;
  const payload: CustomerPhoneProofClaims = {
    v: 1,
    kind: "cust_hotel_phone",
    rid: params.restaurantId,
    ph: params.phone,
    mode,
    ...(dedupedOrderIds ? { oids: dedupedOrderIds } : {}),
    iat,
    exp,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getCustomerProofSigningKey())
    .update(encoded, "utf8")
    .digest("base64url");
  return { token: `${encoded}.${sig}`, expiresAt: exp };
}

export function verifyCustomerPhoneProofToken(
  token: string,
  expectedRestaurantId: number,
): CustomerPhoneProofClaims | null {
  if (!token || typeof token !== "string") return null;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return null;
  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac("sha256", getCustomerProofSigningKey())
    .update(encoded, "utf8")
    .digest("base64url");

  const sigBuf = Buffer.from(sig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as CustomerPhoneProofClaims;
    if (
      !parsed ||
      parsed.v !== 1 ||
      parsed.kind !== "cust_hotel_phone" ||
      !Number.isInteger(parsed.rid) ||
      parsed.rid !== expectedRestaurantId ||
      typeof parsed.ph !== "string" ||
      !parsed.ph ||
      !Number.isFinite(parsed.exp) ||
      Date.now() >= parsed.exp
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function extractVerifiedCustomerPhoneClaims(
  req: Request,
  restaurantId: number,
): { phone: string; token: string; mode: "otp" | "device"; orderIds: number[] } | null {
  const headerRaw = req.headers["x-customer-phone-token"];
  const headerToken = typeof headerRaw === "string" ? headerRaw.trim() : "";
  if (headerToken) {
    const claims = verifyCustomerPhoneProofToken(headerToken, restaurantId);
    if (claims) {
      return {
        phone: claims.ph,
        token: headerToken,
        mode: claims.mode === "device" ? "device" : "otp",
        orderIds: Array.isArray(claims.oids) ? claims.oids : [],
      };
    }
  }

  const cookies = parseCookieHeader(req.headers.cookie);
  const cookieToken = cookies[CUSTOMER_PHONE_COOKIE_NAME];
  if (cookieToken) {
    const claims = verifyCustomerPhoneProofToken(cookieToken, restaurantId);
    if (claims) {
      return {
        phone: claims.ph,
        token: cookieToken,
        mode: claims.mode === "device" ? "device" : "otp",
        orderIds: Array.isArray(claims.oids) ? claims.oids : [],
      };
    }
  }

  return null;
}

export function extractVerifiedCustomerPhone(
  req: Request,
  restaurantId: number,
): { phone: string; token: string } | null {
  const claims = extractVerifiedCustomerPhoneClaims(req, restaurantId);
  if (!claims || claims.mode !== "otp") return null;
  return { phone: claims.phone, token: claims.token };
}

export function setVerifiedCustomerPhoneCookie(
  req: Request,
  res: Response,
  token: string,
): void {
  const isHttps =
    req.secure ||
    String(req.headers["x-forwarded-proto"] ?? "").toLowerCase().includes("https");
  res.cookie(CUSTOMER_PHONE_COOKIE_NAME, token, {
    httpOnly: true,
    path: "/",
    maxAge: CUSTOMER_PHONE_PROOF_TTL_MS,
    sameSite: isHttps ? "none" : "lax",
    secure: isHttps,
    ...(isHttps ? { partitioned: true } : {}),
  } as any);
}

export function computeCustomerOtpHmac(params: {
  challengeId: string;
  restaurantId: number;
  customerPhone: string;
  otp: string;
  pepperVersion?: number;
}): { otpHmac: string; otpPepperVersion: number } {
  const cfg = getOtpPepperConfig();
  const version = params.pepperVersion ?? cfg.currentVersion;
  const pepper = cfg.peppers[version];
  if (!pepper) {
    throw new Error(`Unknown OTP pepper version: ${version}`);
  }
  const input = `BB-CUST-HOTEL-OTP-V1|challenge:${params.challengeId.toLowerCase()}|restaurant:${params.restaurantId}|phone:${params.customerPhone}|otp:${params.otp}`;
  const otpHmac = crypto.createHmac("sha256", pepper).update(input, "utf8").digest("hex");
  return { otpHmac, otpPepperVersion: version };
}

export function verifyCustomerOtpHmac(params: {
  challengeId: string;
  restaurantId: number;
  customerPhone: string;
  otp: string;
  storedOtpHmac: string;
  storedOtpPepperVersion: number;
}): boolean {
  const cfg = getOtpPepperConfig();
  const pepper = cfg.peppers[params.storedOtpPepperVersion];
  if (!pepper) return false;
  const { otpHmac } = computeCustomerOtpHmac({
    challengeId: params.challengeId,
    restaurantId: params.restaurantId,
    customerPhone: params.customerPhone,
    otp: params.otp,
    pepperVersion: params.storedOtpPepperVersion,
  });
  const a = Buffer.from(otpHmac, "utf8");
  const b = Buffer.from(params.storedOtpHmac, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function tryDispatchCustomerOtpViaWhatsApp(params: {
  restaurantId: number;
  restaurantName: string;
  customerPhone: string;
  otp: string;
}): Promise<{ deliveryStatus: "delivered" | "skipped" | "failed"; failureCode: string | null }> {
  try {
    const { bridgeUrl, bridgeApiSecret } = getWhatsAppBridgeConfig();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (bridgeApiSecret) headers["x-bridge-secret"] = bridgeApiSecret;

    const statusRes = await fetch(`${bridgeUrl}/api/whatsapp/status/${params.restaurantId}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(2000),
    });
    if (!statusRes.ok) {
      return { deliveryStatus: "skipped", failureCode: "BRIDGE_UNAVAILABLE" };
    }
    const statusData = (await statusRes.json()) as { status?: string };
    if (statusData.status !== "connected") {
      return { deliveryStatus: "skipped", failureCode: "BRIDGE_NOT_CONNECTED" };
    }

    const message =
      `🔐 *${params.restaurantName}* verification code: *${params.otp}*\n` +
      `Valid for 10 minutes. Never share this code with anyone.`;

    const sendRes = await fetch(`${bridgeUrl}/api/send-message`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        restaurantId: params.restaurantId,
        phone: params.customerPhone,
        message,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!sendRes.ok) {
      return { deliveryStatus: "failed", failureCode: `HTTP_${sendRes.status}` };
    }
    const sendData = (await sendRes.json()) as { success?: boolean; error?: string };
    if (sendData.success === true) {
      return { deliveryStatus: "delivered", failureCode: null };
    }
    return { deliveryStatus: "failed", failureCode: sendData.error || "SEND_FAILED" };
  } catch {
    return { deliveryStatus: "skipped", failureCode: "BRIDGE_UNREACHABLE" };
  }
}

export async function createCustomerPhoneOtpChallenge(params: {
  restaurantId: number;
  restaurantName: string;
  rawPhone: string;
  roomId?: number | null;
  purpose?: string;
}): Promise<
  | { ok: false; status: number; code: string; error: string; retryAfterSeconds?: number }
  | {
      ok: true;
      challengeId: string;
      normalizedPhone: string;
      maskedPhone: string;
      deliveryStatus: "delivered" | "skipped" | "failed" | "pending";
      expiresAt: string;
    }
> {
  if (!isHotelPhoneOtpEnabled()) {
    return {
      ok: false,
      status: 403,
      code: "HOTEL_OTP_DISABLED",
      error: "Phone OTP verification is currently disabled.",
    };
  }

  const normalizedPhone = normalizePhone(params.rawPhone);
  if (!normalizedPhone) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PHONE",
      error: "Please enter a valid 10-digit mobile number.",
    };
  }

  const now = new Date();
  const window15m = new Date(now.getTime() - 15 * 60 * 1000);

  const recentRows = await db
    .select({
      id: customerPhoneOtpChallenges.id,
      createdAt: customerPhoneOtpChallenges.createdAt,
    })
    .from(customerPhoneOtpChallenges)
    .where(
      and(
        eq(customerPhoneOtpChallenges.restaurantId, params.restaurantId),
        eq(customerPhoneOtpChallenges.customerPhone, normalizedPhone),
        gte(customerPhoneOtpChallenges.createdAt, window15m),
      ),
    )
    .orderBy(desc(customerPhoneOtpChallenges.createdAt));

  if (recentRows.length > 0) {
    const elapsedMs = now.getTime() - recentRows[0].createdAt.getTime();
    if (elapsedMs < CUSTOMER_OTP_COOLDOWN_MS) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((CUSTOMER_OTP_COOLDOWN_MS - elapsedMs) / 1000),
      );
      return {
        ok: false,
        status: 429,
        code: "OTP_COOLDOWN",
        error: `Please wait ${retryAfterSeconds}s before requesting another verification code.`,
        retryAfterSeconds,
      };
    }
  }

  if (recentRows.length >= CUSTOMER_OTP_MAX_PER_15M) {
    return {
      ok: false,
      status: 429,
      code: "OTP_RATE_LIMIT",
      error: "Too many verification attempts. Please wait a few minutes.",
    };
  }

  // Invalidate prior active OTP challenges for this (restaurantId, phone)
  await db
    .update(customerPhoneOtpChallenges)
    .set({ invalidatedAt: now, updatedAt: now })
    .where(
      and(
        eq(customerPhoneOtpChallenges.restaurantId, params.restaurantId),
        eq(customerPhoneOtpChallenges.customerPhone, normalizedPhone),
        sql`${customerPhoneOtpChallenges.invalidatedAt} IS NULL`,
        sql`${customerPhoneOtpChallenges.consumedAt} IS NULL`,
      ),
    );

  const challengeId = crypto.randomUUID();
  const otp = generateNumericOtp();
  const { otpHmac, otpPepperVersion } = computeCustomerOtpHmac({
    challengeId,
    restaurantId: params.restaurantId,
    customerPhone: normalizedPhone,
    otp,
  });

  const expiresAt = new Date(now.getTime() + CUSTOMER_OTP_TTL_MS);

  await db.insert(customerPhoneOtpChallenges).values({
    id: challengeId,
    restaurantId: params.restaurantId,
    customerPhone: normalizedPhone,
    roomId: params.roomId ?? null,
    purpose: params.purpose ?? "hotel_verification",
    otpHmac,
    otpPepperVersion,
    attempts: 0,
    maxAttempts: 5,
    deliveryStatus: "pending",
    expiresAt,
    createdAt: now,
    updatedAt: now,
  });

  if (hotelOtpTestListener) {
    hotelOtpTestListener({
      challengeId,
      restaurantId: params.restaurantId,
      customerPhone: normalizedPhone,
      roomId: params.roomId ?? null,
      otp,
    });
  }

  const dispatch = await tryDispatchCustomerOtpViaWhatsApp({
    restaurantId: params.restaurantId,
    restaurantName: params.restaurantName,
    customerPhone: normalizedPhone,
    otp,
  });

  await db
    .update(customerPhoneOtpChallenges)
    .set({
      deliveryStatus: dispatch.deliveryStatus,
      failureCode: dispatch.failureCode,
      updatedAt: new Date(),
    })
    .where(eq(customerPhoneOtpChallenges.id, challengeId));

  logger.info(
    {
      restaurantId: params.restaurantId,
      challengeId,
      maskedPhone: maskPhone(normalizedPhone),
      deliveryStatus: dispatch.deliveryStatus,
    },
    "[hotelOtp] Created customer phone OTP challenge",
  );

  return {
    ok: true,
    challengeId,
    normalizedPhone,
    maskedPhone: maskPhone(normalizedPhone),
    deliveryStatus: dispatch.deliveryStatus,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function confirmCustomerPhoneOtpChallenge(params: {
  restaurantId: number;
  challengeId: string;
  otp: string;
}): Promise<
  | { ok: false; status: number; code: string; error: string }
  | { ok: true; normalizedPhone: string }
> {
  if (!isHotelPhoneOtpEnabled()) {
    return {
      ok: false,
      status: 403,
      code: "HOTEL_OTP_DISABLED",
      error: "Phone OTP verification is currently disabled.",
    };
  }

  const trimmedOtp = params.otp.trim();
  if (!/^\d{6}$/.test(trimmedOtp)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_OTP_FORMAT",
      error: "Verification code must be 6 digits.",
    };
  }

  return await db.transaction(async (tx) => {
    const [challenge] = await tx
      .select()
      .from(customerPhoneOtpChallenges)
      .where(
        and(
          eq(customerPhoneOtpChallenges.id, params.challengeId),
          eq(customerPhoneOtpChallenges.restaurantId, params.restaurantId),
        ),
      )
      .for("update");

    if (!challenge) {
      return {
        ok: false as const,
        status: 404,
        code: "OTP_CHALLENGE_NOT_FOUND",
        error: "Verification challenge not found. Please request a new code.",
      };
    }

    if (challenge.invalidatedAt) {
      return {
        ok: false as const,
        status: 400,
        code: "OTP_INVALIDATED",
        error: "This verification code was replaced. Please request a new code.",
      };
    }

    if (challenge.consumedAt) {
      return {
        ok: false as const,
        status: 400,
        code: "OTP_ALREADY_USED",
        error: "This verification code has already been used.",
      };
    }

    const now = new Date();
    if (challenge.expiresAt.getTime() <= now.getTime()) {
      return {
        ok: false as const,
        status: 400,
        code: "OTP_EXPIRED",
        error: "Verification code expired. Please request a new code.",
      };
    }

    if (challenge.attempts >= challenge.maxAttempts) {
      return {
        ok: false as const,
        status: 429,
        code: "OTP_MAX_ATTEMPTS",
        error: "Too many incorrect codes. Please request a new verification code.",
      };
    }

    const isMatch = verifyCustomerOtpHmac({
      challengeId: challenge.id,
      restaurantId: challenge.restaurantId,
      customerPhone: challenge.customerPhone,
      otp: trimmedOtp,
      storedOtpHmac: challenge.otpHmac,
      storedOtpPepperVersion: challenge.otpPepperVersion,
    });

    if (!isMatch) {
      const nextAttempts = challenge.attempts + 1;
      await tx
        .update(customerPhoneOtpChallenges)
        .set({ attempts: nextAttempts, updatedAt: now })
        .where(eq(customerPhoneOtpChallenges.id, challenge.id));

      return {
        ok: false as const,
        status: 401,
        code: "OTP_INVALID",
        error: `Incorrect verification code (${Math.max(0, challenge.maxAttempts - nextAttempts)} attempts remaining).`,
      };
    }

    await tx
      .update(customerPhoneOtpChallenges)
      .set({ consumedAt: now, updatedAt: now })
      .where(eq(customerPhoneOtpChallenges.id, challenge.id));

    return {
      ok: true as const,
      normalizedPhone: challenge.customerPhone,
    };
  });
}

export async function recordHotelStayLog(
  txOrDb: Pick<typeof db, "insert">,
  params: {
    restaurantId: number;
    staySessionId: number;
    roomId: number;
    action: string;
    actorUserId?: number | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await txOrDb.insert(hotelStayActivityLogs).values({
    restaurantId: params.restaurantId,
    staySessionId: params.staySessionId,
    roomId: params.roomId,
    action: params.action,
    actorUserId: params.actorUserId ?? null,
    metadata: params.metadata ?? {},
  });
}

export interface StaySettlementSummary {
  staySessionId: number;
  roomServiceOrdersCount: number;
  roomServiceTotal: number;
  roomServicePaidTotal: number;
  roomServiceUnpaidTotal: number;
  tableDineInOrdersCount: number;
  tableDineInTotal: number;
  tableDineInPaidTotal: number;
  tableDineInUnpaidTotal: number;
  combinedTotal: number;
  paidTotal: number;
  pendingTotal: number;
  unsettledOrdersCount: number;
  openFoodSessionsCount: number;
  canCheckoutCleanly: boolean;
}

export async function getStaySettlementSummaries(
  restaurantId: number,
  stayIds: number[],
  txOrDb: Pick<typeof db, "select"> = db,
): Promise<Map<number, StaySettlementSummary>> {
  const result = new Map<number, StaySettlementSummary>();
  if (stayIds.length === 0) return result;

  for (const id of stayIds) {
    result.set(id, {
      staySessionId: id,
      roomServiceOrdersCount: 0,
      roomServiceTotal: 0,
      roomServicePaidTotal: 0,
      roomServiceUnpaidTotal: 0,
      tableDineInOrdersCount: 0,
      tableDineInTotal: 0,
      tableDineInPaidTotal: 0,
      tableDineInUnpaidTotal: 0,
      combinedTotal: 0,
      paidTotal: 0,
      pendingTotal: 0,
      unsettledOrdersCount: 0,
      openFoodSessionsCount: 0,
      canCheckoutCleanly: true,
    });
  }

  const [staySessionsRows, stayOrdersRows, stayBillsRows] = await Promise.all([
    txOrDb
      .select()
      .from(tableSessions)
      .where(
        and(
          eq(tableSessions.restaurantId, restaurantId),
          inArray(tableSessions.hotelStaySessionId, stayIds),
        ),
      ),
    txOrDb
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.restaurantId, restaurantId),
          inArray(orders.hotelStaySessionId, stayIds),
        ),
      ),
    txOrDb
      .select()
      .from(sessionBills)
      .where(
        and(
          eq(sessionBills.restaurantId, restaurantId),
          inArray(sessionBills.hotelStaySessionId, stayIds),
          ne(sessionBills.status, "cancelled" as const),
        ),
      ),
  ]);

  const payableOrdersBySession = new Map<number, number>();
  const incompleteOrdersBySession = new Map<number, number>();
  for (const o of stayOrdersRows) {
    if (o.sessionId === null) continue;
    if (o.status === "cancelled" || o.status === "payment_failed") continue;
    payableOrdersBySession.set(o.sessionId, (payableOrdersBySession.get(o.sessionId) ?? 0) + 1);
    if (o.status !== "completed") {
      incompleteOrdersBySession.set(o.sessionId, (incompleteOrdersBySession.get(o.sessionId) ?? 0) + 1);
    }
  }

  const unpaidBillBySession = new Set<number>();
  for (const b of stayBillsRows) {
    if (b.status !== "paid") {
      unpaidBillBySession.add(b.sessionId);
    }
  }

  const sessionTypeById = new Map<number, string>();
  for (const s of staySessionsRows) {
    sessionTypeById.set(s.id, s.sessionType);
    const stayId = s.hotelStaySessionId;
    if (!stayId) continue;
    const summary = result.get(stayId);
    if (!summary) continue;
    const hasPayableOrders = (payableOrdersBySession.get(s.id) ?? 0) > 0;
    const hasIncompleteOrders = (incompleteOrdersBySession.get(s.id) ?? 0) > 0;
    const hasUnpaidBill = unpaidBillBySession.has(s.id);
    if (
      s.status !== "closed" &&
      s.status !== "paid" &&
      ((s.sessionType === "room_service" && (hasIncompleteOrders || hasUnpaidBill)) ||
        (s.sessionType !== "room_service" && (hasPayableOrders || hasUnpaidBill)))
    ) {
      summary.openFoodSessionsCount += 1;
    }
  }

  for (const o of stayOrdersRows) {
    const stayId = o.hotelStaySessionId;
    if (!stayId) continue;
    const summary = result.get(stayId);
    if (!summary) continue;
    if (o.status === "cancelled" || o.status === "payment_failed") continue;

    const effectiveMode =
      o.orderMode ??
      (o.sessionId ? sessionTypeById.get(o.sessionId) : null) ??
      (o.tableId ? "dine_in" : "room_service");
    const isPaid = o.paymentStatus === "paid";

    if (effectiveMode === "room_service") {
      summary.roomServiceOrdersCount += 1;
      summary.roomServiceTotal += o.total;
      if (isPaid) summary.roomServicePaidTotal += o.total;
      else summary.roomServiceUnpaidTotal += o.total;
    } else {
      summary.tableDineInOrdersCount += 1;
      summary.tableDineInTotal += o.total;
      if (isPaid) summary.tableDineInPaidTotal += o.total;
      else summary.tableDineInUnpaidTotal += o.total;
    }

    summary.combinedTotal += o.total;
    if (isPaid) summary.paidTotal += o.total;
    else {
      summary.pendingTotal += o.total;
      summary.unsettledOrdersCount += 1;
    }
  }

  for (const summary of result.values()) {
    summary.roomServiceTotal = roundMoney2(summary.roomServiceTotal);
    summary.roomServicePaidTotal = roundMoney2(summary.roomServicePaidTotal);
    summary.roomServiceUnpaidTotal = roundMoney2(summary.roomServiceUnpaidTotal);
    summary.tableDineInTotal = roundMoney2(summary.tableDineInTotal);
    summary.tableDineInPaidTotal = roundMoney2(summary.tableDineInPaidTotal);
    summary.tableDineInUnpaidTotal = roundMoney2(summary.tableDineInUnpaidTotal);
    summary.combinedTotal = roundMoney2(summary.combinedTotal);
    summary.paidTotal = roundMoney2(summary.paidTotal);
    summary.pendingTotal = roundMoney2(summary.pendingTotal);
    summary.canCheckoutCleanly =
      summary.unsettledOrdersCount === 0 &&
      summary.openFoodSessionsCount === 0 &&
      summary.pendingTotal <= 0;
  }

  return result;
}

export async function getHotelRevenueAnalytics(params: {
  restaurantId: number;
  dateRange?: string;
  fromParam?: string;
  toParam?: string;
}) {
  const now = new Date();
  let fromDate: Date | null = null;
  let toDate: Date | null = null;
  const range = params.dateRange ?? "30days";

  if (range === "today") {
    fromDate = new Date(now);
    fromDate.setHours(0, 0, 0, 0);
    toDate = new Date(now);
    toDate.setHours(23, 59, 59, 999);
  } else if (range === "yesterday") {
    fromDate = new Date(now);
    fromDate.setDate(fromDate.getDate() - 1);
    fromDate.setHours(0, 0, 0, 0);
    toDate = new Date(fromDate);
    toDate.setHours(23, 59, 59, 999);
  } else if (range === "7days") {
    fromDate = new Date(now);
    fromDate.setDate(fromDate.getDate() - 6);
    fromDate.setHours(0, 0, 0, 0);
    toDate = new Date(now);
    toDate.setHours(23, 59, 59, 999);
  } else if (range === "30days") {
    fromDate = new Date(now);
    fromDate.setDate(fromDate.getDate() - 29);
    fromDate.setHours(0, 0, 0, 0);
    toDate = new Date(now);
    toDate.setHours(23, 59, 59, 999);
  } else if (range === "custom" && params.fromParam && params.toParam) {
    fromDate = new Date(`${params.fromParam}T00:00:00`);
    toDate = new Date(`${params.toParam}T23:59:59`);
  }

  const orderRows = await db
    .select({
      id: orders.id,
      sessionId: orders.sessionId,
      tableId: orders.tableId,
      orderMode: orders.orderMode,
      hotelStaySessionId: orders.hotelStaySessionId,
      hotelRoomId: orders.hotelRoomId,
      total: orders.total,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      paymentVerificationStatus: orders.paymentVerificationStatus,
      razorpayPaymentId: orders.razorpayPaymentId,
      createdAt: orders.createdAt,
    })
    .from(orders)
    .where(
      and(
        eq(orders.restaurantId, params.restaurantId),
        fromDate ? gte(orders.createdAt, fromDate) : undefined,
        toDate ? lte(orders.createdAt, toDate) : undefined,
      ),
    );

  const sessionIds = [
    ...new Set(orderRows.map((o) => o.sessionId).filter((id): id is number => id !== null)),
  ];
  const sessionMap = new Map<number, string>();
  if (sessionIds.length > 0) {
    const sessRows = await db
      .select({ id: tableSessions.id, sessionType: tableSessions.sessionType })
      .from(tableSessions)
      .where(inArray(tableSessions.id, sessionIds));
    for (const s of sessRows) {
      sessionMap.set(s.id, s.sessionType);
    }
  }

  let roomServicePaidRevenue = 0;
  let roomServicePendingRevenue = 0;
  let roomServiceOrderCount = 0;
  let roomServicePaidOrderCount = 0;

  let tableDineInPaidRevenue = 0;
  let tableDineInPendingRevenue = 0;
  let tableDineInOrderCount = 0;
  let tableDineInPaidOrderCount = 0;

  let stayLinkedDineInRevenue = 0;
  let walkInDineInRevenue = 0;
  let stayLinkedDineInPendingRevenue = 0;
  let walkInDineInPendingRevenue = 0;

  let takeawayPaidRevenue = 0;
  let takeawayPendingRevenue = 0;
  let takeawayOrderCount = 0;
  let takeawayPaidOrderCount = 0;

  const seenOrderIds = new Set<number>();
  const seenRazorpayPaymentIds = new Set<string>();
  const seenSessionIds = {
    room_service: new Set<number>(),
    dine_in: new Set<number>(),
    takeaway: new Set<number>(),
  };

  for (const o of orderRows) {
    if (seenOrderIds.has(o.id)) continue;
    seenOrderIds.add(o.id);

    if (o.status === "cancelled" || o.status === "payment_failed") {
      continue;
    }

    const effectiveMode: OrderMode =
      o.orderMode ??
      ((o.sessionId ? sessionMap.get(o.sessionId) : undefined) as OrderMode | undefined) ??
      (o.tableId !== null ? "dine_in" : "takeaway");

    const isPaid = o.paymentStatus === "paid";
    if (isPaid && o.razorpayPaymentId) {
      if (seenRazorpayPaymentIds.has(o.razorpayPaymentId)) {
        continue;
      }
      seenRazorpayPaymentIds.add(o.razorpayPaymentId);
    }

    if (effectiveMode === "room_service") {
      roomServiceOrderCount += 1;
      if (isPaid) {
        roomServicePaidRevenue += o.total;
        roomServicePaidOrderCount += 1;
      } else {
        roomServicePendingRevenue += o.total;
      }
      if (o.sessionId !== null) seenSessionIds.room_service.add(o.sessionId);
    } else if (effectiveMode === "dine_in") {
      tableDineInOrderCount += 1;
      if (isPaid) {
        tableDineInPaidRevenue += o.total;
        tableDineInPaidOrderCount += 1;
        if (o.hotelStaySessionId !== null) stayLinkedDineInRevenue += o.total;
        else walkInDineInRevenue += o.total;
      } else {
        tableDineInPendingRevenue += o.total;
        if (o.hotelStaySessionId !== null) stayLinkedDineInPendingRevenue += o.total;
        else walkInDineInPendingRevenue += o.total;
      }
      if (o.sessionId !== null) seenSessionIds.dine_in.add(o.sessionId);
    } else {
      takeawayOrderCount += 1;
      if (isPaid) {
        takeawayPaidRevenue += o.total;
        takeawayPaidOrderCount += 1;
      } else {
        takeawayPendingRevenue += o.total;
      }
      if (o.sessionId !== null) seenSessionIds.takeaway.add(o.sessionId);
    }
  }

  // Revenue source of truth: paid non-cancelled orders only.
  // Zero double-counting: every unique order/payment contributes to at most one category,
  // and consolidated hotel settlement totals are surfaced separately for breakdown only.
  const roomServiceRevenue = roundMoney2(roomServicePaidRevenue);
  const tableDineInRevenue = roundMoney2(tableDineInPaidRevenue);
  const takeawayRevenue = roundMoney2(takeawayPaidRevenue);
  const stayLinkedDineInRevenueRounded = roundMoney2(stayLinkedDineInRevenue);
  const walkInDineInRevenueRounded = roundMoney2(walkInDineInRevenue);
  const roomServicePendingRounded = roundMoney2(roomServicePendingRevenue);
  const tableDineInPendingRounded = roundMoney2(tableDineInPendingRevenue);
  const stayLinkedDineInPendingRounded = roundMoney2(stayLinkedDineInPendingRevenue);
  const walkInDineInPendingRounded = roundMoney2(walkInDineInPendingRevenue);
  const takeawayPendingRounded = roundMoney2(takeawayPendingRevenue);

  const combinedHotelRevenue = roundMoney2(roomServiceRevenue + tableDineInRevenue);
  const combinedStayRevenue = roundMoney2(roomServiceRevenue + stayLinkedDineInRevenueRounded);
  const combinedStayPendingRevenue = roundMoney2(roomServicePendingRounded + stayLinkedDineInPendingRounded);
  const totalPendingRevenue = roundMoney2(
    roomServicePendingRounded + tableDineInPendingRounded + takeawayPendingRounded,
  );
  const totalPropertyRevenue = roundMoney2(combinedHotelRevenue + takeawayRevenue);

  const settlementEffectiveTs = sql`coalesce(${hotelCheckoutSettlements.verifiedAt}, ${hotelCheckoutSettlements.settledAt}, ${hotelCheckoutSettlements.updatedAt})`;
  const [stayCounts, roomCounts, settlementAgg] = await Promise.all([
    db
      .select({
        active: sql<number>`count(*) FILTER (WHERE ${hotelStaySessions.status} = 'active')::int`,
        checkedOut: sql<number>`count(*) FILTER (WHERE ${hotelStaySessions.status} = 'checked_out')::int`,
      })
      .from(hotelStaySessions)
      .where(eq(hotelStaySessions.restaurantId, params.restaurantId)),
    db
      .select({
        totalRooms: sql<number>`count(*)::int`,
        totalFloors: sql<number>`count(DISTINCT ${hotelRooms.floorId})::int`,
      })
      .from(hotelRooms)
      .where(eq(hotelRooms.restaurantId, params.restaurantId)),
    db
      .select({
        count: sql<number>`count(*)::int`,
        paidAmount: sql<number>`coalesce(sum(${hotelCheckoutSettlements.settledAmount}), 0)::double precision`,
        previouslyPaidAmount: sql<number>`coalesce(sum(${hotelCheckoutSettlements.previouslyPaidAmount}), 0)::double precision`,
      })
      .from(hotelCheckoutSettlements)
      .where(
        and(
          eq(hotelCheckoutSettlements.restaurantId, params.restaurantId),
          eq(hotelCheckoutSettlements.status, "paid"),
          fromDate ? gte(settlementEffectiveTs, fromDate) : undefined,
          toDate ? lte(settlementEffectiveTs, toDate) : undefined,
        ),
      ),
  ]);

  return {
    dateRange: range,
    from: fromDate?.toISOString() ?? null,
    to: toDate?.toISOString() ?? null,
    roomServiceRevenue,
    roomServicePaidRevenue: roomServiceRevenue,
    roomServicePendingRevenue: roomServicePendingRounded,
    roomServiceOrderCount,
    roomServicePaidOrderCount,
    roomServiceSessionCount: seenSessionIds.room_service.size,
    tableDineInRevenue,
    tableDineInPaidRevenue: tableDineInRevenue,
    tableDineInPendingRevenue: tableDineInPendingRounded,
    tableDineInOrderCount,
    tableDineInPaidOrderCount,
    tableDineInSessionCount: seenSessionIds.dine_in.size,
    stayLinkedDineInRevenue: stayLinkedDineInRevenueRounded,
    walkInDineInRevenue: walkInDineInRevenueRounded,
    stayLinkedDineInPendingRevenue: stayLinkedDineInPendingRounded,
    walkInDineInPendingRevenue: walkInDineInPendingRounded,
    takeawayRevenue,
    takeawayPaidRevenue: takeawayRevenue,
    takeawayPendingRevenue: takeawayPendingRounded,
    takeawayOrderCount,
    takeawayPaidOrderCount,
    takeawaySessionCount: seenSessionIds.takeaway.size,
    combinedHotelRevenue,
    combinedStayRevenue,
    combinedStayPendingRevenue,
    totalPendingRevenue,
    totalPropertyRevenue,
    consolidatedSettlementsCount: settlementAgg[0]?.count ?? 0,
    consolidatedSettlementsPaidAmount: roundMoney2(settlementAgg[0]?.paidAmount ?? 0),
    consolidatedSettlementsPreviouslyPaidAmount: roundMoney2(settlementAgg[0]?.previouslyPaidAmount ?? 0),
    activeStaysCount: stayCounts[0]?.active ?? 0,
    checkedOutStaysCount: stayCounts[0]?.checkedOut ?? 0,
    totalRoomsCount: roomCounts[0]?.totalRooms ?? 0,
  };
}

export async function resolveOrCreateHotelOrderSession(params: {
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0];
  restaurantId: number;
  orderMode: OrderMode;
  normalizedPhone: string;
  tableId: number | null;
  tableNumber: string | null;
  staySession: {
    id: number;
    roomId: number;
    floorId: number;
    roomNumberSnapshot: string;
    floorNameSnapshot: string;
  } | null;
}): Promise<number> {
  const { tx, restaurantId, orderMode, normalizedPhone, tableNumber, staySession } = params;

  if (orderMode === "room_service") {
    if (!staySession) {
      throw new Error("Active hotel stay session is required for room service");
    }
    const [existingRoomSession] = await tx
      .select({ id: tableSessions.id })
      .from(tableSessions)
      .where(
        and(
          eq(tableSessions.restaurantId, restaurantId),
          eq(tableSessions.sessionType, "room_service"),
          eq(tableSessions.hotelStaySessionId, staySession.id),
          eq(tableSessions.status, "active"),
        ),
      )
      .orderBy(desc(tableSessions.createdAt))
      .limit(1)
      .for("update");

    if (existingRoomSession) {
      return existingRoomSession.id;
    }

    const [created] = await tx
      .insert(tableSessions)
      .values({
        restaurantId,
        tableNumber: `Room ${staySession.roomNumberSnapshot}`,
        sessionType: "room_service",
        customerPhone: normalizedPhone,
        status: "active",
        hotelStaySessionId: staySession.id,
        hotelRoomId: staySession.roomId,
        hotelFloorId: staySession.floorId,
        roomNumber: staySession.roomNumberSnapshot,
        floorName: staySession.floorNameSnapshot,
      })
      .returning({ id: tableSessions.id });

    return created.id;
  }

  // Should not be called for dine_in / takeaway without preserving menu.ts existing logic
  const [created] = await tx
    .insert(tableSessions)
    .values({
      restaurantId,
      tableNumber,
      sessionType: orderMode,
      customerPhone: normalizedPhone,
      status: "active",
      ...(staySession
        ? {
            hotelStaySessionId: staySession.id,
            hotelRoomId: staySession.roomId,
            hotelFloorId: staySession.floorId,
            roomNumber: staySession.roomNumberSnapshot,
            floorName: staySession.floorNameSnapshot,
          }
        : {}),
    })
    .returning({ id: tableSessions.id });

  return created.id;
}

const TERMINAL_ORDER_STATUSES = new Set(["completed", "cancelled", "payment_failed"]);

/**
 * Option A — Operational Stay-Linked Dine-In Visit Closure & Physical Table Release.
 *
 * When all orders in a stay-linked dine-in operational `table_sessions` row reach a
 * terminal state (`completed`, `cancelled`, `payment_failed`):
 *   - Closes ONLY that operational `table_sessions` row (`status = 'closed'`).
 *   - Releases physical `restaurant_tables.is_occupied = false` ONLY if no other open
 *     `dine_in` session still holds the table.
 *   - Keeps `hotel_stay_sessions` active and preserves all charges inside the stay.
 *   - Never generates an independent `session_bills` record.
 *
 * Note: Caller should follow the global lock order (restaurants -> hotel_stay_sessions
 * -> table_sessions -> orders) within the active transaction.
 */
export async function reconcileOperationalStayDineInVisit(params: {
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0];
  restaurantId: number;
  sessionId: number;
  actorType: "owner" | "waiter";
  userActorId?: number | null;
  staffActorId?: number | null;
}): Promise<{ closedSession: boolean; releasedTableIds: number[] }> {
  const { tx, restaurantId, sessionId } = params;

  const [session] = await tx
    .select()
    .from(tableSessions)
    .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, restaurantId)))
    .for("update");

  if (
    !session ||
    session.sessionType !== "dine_in" ||
    session.hotelStaySessionId === null ||
    session.status === "closed" ||
    session.status === "paid"
  ) {
    return { closedSession: false, releasedTableIds: [] };
  }

  const visitOrders = await tx
    .select({
      id: orders.id,
      status: orders.status,
      tableId: orders.tableId,
    })
    .from(orders)
    .where(and(eq(orders.sessionId, session.id), eq(orders.restaurantId, restaurantId)))
    .orderBy(asc(orders.id))
    .for("update");

  if (visitOrders.length === 0) {
    return { closedSession: false, releasedTableIds: [] };
  }

  const hasNonTerminalOrder = visitOrders.some((o) => !TERMINAL_ORDER_STATUSES.has(o.status));
  if (hasNonTerminalOrder) {
    return { closedSession: false, releasedTableIds: [] };
  }

  const now = new Date();
  await tx
    .update(tableSessions)
    .set({ status: "closed", updatedAt: now })
    .where(eq(tableSessions.id, session.id));

  const candidateTableIds = [
    ...new Set(visitOrders.map((o) => o.tableId).filter((id): id is number => id !== null)),
  ];

  let releasedTableIds: number[] = [];
  if (candidateTableIds.length > 0) {
    const stillOpenTableRows = await tx
      .select({ tableId: orders.tableId })
      .from(tableSessions)
      .innerJoin(orders, eq(orders.sessionId, tableSessions.id))
      .where(
        and(
          eq(tableSessions.restaurantId, restaurantId),
          eq(tableSessions.sessionType, "dine_in"),
          inArray(tableSessions.status, ["active", "awaiting_payment", "awaiting_verification"]),
          inArray(orders.tableId, candidateTableIds),
        ),
      );

    const stillHeldSet = new Set(
      stillOpenTableRows.map((r) => r.tableId).filter((id): id is number => id !== null),
    );
    releasedTableIds = candidateTableIds.filter((tid) => !stillHeldSet.has(tid));

    if (releasedTableIds.length > 0) {
      await tx
        .update(restaurantTables)
        .set({ isOccupied: false })
        .where(
          and(
            eq(restaurantTables.restaurantId, restaurantId),
            inArray(restaurantTables.id, releasedTableIds),
          ),
        );
    }
  }

  let logRoomId = session.hotelRoomId;
  if (logRoomId === null) {
    const [stayRow] = await tx
      .select({ roomId: hotelStaySessions.roomId })
      .from(hotelStaySessions)
      .where(eq(hotelStaySessions.id, session.hotelStaySessionId))
      .limit(1);
    logRoomId = stayRow?.roomId ?? null;
  }

  if (logRoomId !== null) {
    await recordHotelStayLog(tx, {
      restaurantId,
      staySessionId: session.hotelStaySessionId,
      roomId: logRoomId,
      action: "dine_in_table_visit_closed",
      actorUserId: params.userActorId ?? null,
      metadata: {
        sessionId: session.id,
        tableIds: candidateTableIds,
        releasedTableIds,
        actorType: params.actorType,
        ...(params.staffActorId ? { staffActorId: params.staffActorId } : {}),
      },
    });
  }

  return { closedSession: true, releasedTableIds };
}

export async function buildStayOrdersDetail(
  restaurantId: number,
  staySessionId: number,
) {
  const stayOrders = await db
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.restaurantId, restaurantId),
        eq(orders.hotelStaySessionId, staySessionId),
      ),
    )
    .orderBy(desc(orders.createdAt));

  const orderIds = stayOrders.map((o) => o.id);
  const items = orderIds.length > 0
    ? await db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds))
    : [];

  const itemsByOrder = new Map<number, typeof items>();
  for (const it of items) {
    if (!itemsByOrder.has(it.orderId)) itemsByOrder.set(it.orderId, []);
    itemsByOrder.get(it.orderId)!.push(it);
  }

  return stayOrders.map((o) => ({
    ...o,
    paymentScreenshotUrl: null,
    hasScreenshot: !!o.paymentScreenshotUrl,
    items: itemsByOrder.get(o.id) ?? [],
  }));
}

// ── Consolidated Hotel Checkout (Single Stay Bill across Room Service & Dine-In) ─

export interface StayCheckoutBillSummary {
  billId: number;
  sessionId: number;
  sessionType: "room_service" | "dine_in";
  tableNumber: string | null;
  roomNumber: string | null;
  billNumber: string;
  subtotal: number;
  tax: number;
  total: number;
  status: string;
  createdAt: string;
  verifiedAt: string | null;
}

export interface StayCheckoutOrderDto {
  id: number;
  sessionId: number | null;
  status: string;
  paymentStatus: string;
  paymentMethod: string | null;
  subtotal: number;
  tax: number;
  total: number;
  tableNumber: string | null;
  roomNumber: string | null;
  createdAt: string;
  items: Array<{
    id: number;
    name: string;
    quantity: number;
    unitPrice: number;
    isVeg: boolean;
  }>;
}

export interface StayCheckoutCategorySection {
  category: "room_service" | "dine_in";
  label: string;
  ordersCount: number;
  payableOrdersCount: number;
  incompleteOrdersCount: number;
  subtotal: number;
  tax: number;
  total: number;
  paidAmount: number;
  outstandingAmount: number;
  orders: StayCheckoutOrderDto[];
}

export interface StayCheckoutSessionDetail {
  sessionId: number;
  sessionType: "room_service" | "dine_in";
  status: string;
  tableNumber: string | null;
  roomNumber: string | null;
  floorName: string | null;
  customerPhone: string | null;
  createdAt: string;
  updatedAt: string;
  payableOrdersCount: number;
  incompleteOrdersCount: number;
  allOrdersCompleted: boolean;
  allOrdersManuallyPaid: boolean;
  payableSubtotal: number;
  payableTax: number;
  payableTotal: number;
  bill: StayCheckoutBillSummary | null;
  outstandingAmount: number;
  isAlreadyPaid: boolean;
  needsBillGeneration: boolean;
  isBlockingCheckout: boolean;
  blockingReason: "INCOMPLETE_ORDERS" | null;
  orders: StayCheckoutOrderDto[];
}

export interface HotelCheckoutSettlementItemDto {
  id: number;
  checkoutSettlementId: number;
  sessionId: number;
  billId: number | null;
  orderId: number | null;
  sessionType: "room_service" | "dine_in";
  orderMode: "room_service" | "dine_in" | null;
  billNumber: string | null;
  orderSubtotal: number;
  orderTax: number;
  orderTotal: number;
  originalPaymentStatus: string | null;
  originalBillTotal: number;
  settledAmount: number;
  settlementStatus: string;
  createdAt: string;
}

export interface HotelCheckoutSettlementDto {
  id: number;
  staySessionId: number;
  idempotencyKey: string;
  finalBillNumber: string | null;
  status: string;
  paymentMethod: string | null;
  subtotalAmount: number;
  taxAmount: number;
  totalPayableAmount: number;
  roomServiceTotal: number;
  roomServicePaidAmount: number;
  dineInTotal: number;
  dineInPaidAmount: number;
  roomServiceBillsTotal: number;
  dineInBillsTotal: number;
  settledAmount: number;
  previouslyPaidAmount: number;
  paymentReference: string | null;
  notes: string | null;
  settledBy: number | null;
  settledAt: string | null;
  verifiedBy: number | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
  items: HotelCheckoutSettlementItemDto[];
}

export interface StayCheckoutSummaryResponse {
  stay: {
    id: number;
    roomId: number;
    floorId: number;
    roomNumber: string;
    floorName: string;
    guestName: string | null;
    customerPhone: string;
    roomPhoneLock: boolean;
    status: string;
    notes: string | null;
    checkedInAt: string;
    checkedOutAt: string | null;
  };
  finalBillNumber: string | null;
  roomServiceSection: StayCheckoutCategorySection;
  dineInSection: StayCheckoutCategorySection;
  roomServiceSessions: StayCheckoutSessionDetail[];
  dineInSessions: StayCheckoutSessionDetail[];
  outstandingBills: StayCheckoutBillSummary[];
  alreadyPaidBills: StayCheckoutBillSummary[];
  unbilledCompletedSessions: Array<{
    sessionId: number;
    sessionType: "room_service" | "dine_in";
    tableNumber: string | null;
    payableOrdersCount: number;
    subtotal: number;
    tax: number;
    total: number;
  }>;
  incompleteSessions: Array<{
    sessionId: number;
    sessionType: "room_service" | "dine_in";
    tableNumber: string | null;
    incompleteOrdersCount: number;
  }>;
  incompleteOrders: Array<{
    id: number;
    sessionId: number | null;
    orderMode: "room_service" | "dine_in";
    tableNumber: string | null;
    status: string;
    total: number;
  }>;
  emptyCancelledSessionsCount: number;
  combinedSubtotal: number;
  combinedTax: number;
  totalPayableAmount: number;
  roomServiceOutstandingTotal: number;
  dineInOutstandingTotal: number;
  totalOutstandingAmount: number;
  roomServiceAlreadyPaidTotal: number;
  dineInAlreadyPaidTotal: number;
  totalAlreadyPaidAmount: number;
  canConfirmCheckout: boolean;
  settlements: HotelCheckoutSettlementDto[];
}

function roundMoney2(value: number): number {
  return Number(value.toFixed(2));
}

function mapSettlementItemRow(
  it: typeof hotelCheckoutSettlementItems.$inferSelect,
): HotelCheckoutSettlementItemDto {
  return {
    id: it.id,
    checkoutSettlementId: it.checkoutSettlementId,
    sessionId: it.sessionId,
    billId: it.billId ?? null,
    orderId: it.orderId ?? null,
    sessionType: it.sessionType,
    orderMode: it.orderMode ?? it.sessionType,
    billNumber: it.billNumber ?? null,
    orderSubtotal: it.orderSubtotal,
    orderTax: it.orderTax,
    orderTotal: it.orderTotal,
    originalPaymentStatus: it.originalPaymentStatus ?? null,
    originalBillTotal: it.originalBillTotal,
    settledAmount: it.settledAmount,
    settlementStatus: it.settlementStatus,
    createdAt: it.createdAt.toISOString(),
  };
}

function mapSettlementRow(
  s: typeof hotelCheckoutSettlements.$inferSelect,
  items: HotelCheckoutSettlementItemDto[],
): HotelCheckoutSettlementDto {
  return {
    id: s.id,
    staySessionId: s.staySessionId,
    idempotencyKey: s.idempotencyKey,
    finalBillNumber: s.finalBillNumber ?? null,
    status: s.status,
    paymentMethod: s.paymentMethod ?? null,
    subtotalAmount: s.subtotalAmount,
    taxAmount: s.taxAmount,
    totalPayableAmount: s.totalPayableAmount,
    roomServiceTotal: s.roomServiceTotal,
    roomServicePaidAmount: s.roomServicePaidAmount,
    dineInTotal: s.dineInTotal,
    dineInPaidAmount: s.dineInPaidAmount,
    roomServiceBillsTotal: s.roomServiceBillsTotal,
    dineInBillsTotal: s.dineInBillsTotal,
    settledAmount: s.settledAmount,
    previouslyPaidAmount: s.previouslyPaidAmount,
    paymentReference: s.paymentReference ?? null,
    notes: s.notes ?? null,
    settledBy: s.settledBy ?? null,
    settledAt: s.settledAt?.toISOString() ?? null,
    verifiedBy: s.verifiedBy ?? null,
    verifiedAt: s.verifiedAt?.toISOString() ?? null,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
    items,
  };
}

function resolveStayOrderCategory(
  order: typeof orders.$inferSelect,
  sessionTypeById: Map<number, string>,
): "room_service" | "dine_in" {
  if (order.orderMode === "room_service") return "room_service";
  if (order.orderMode === "dine_in") return "dine_in";
  const sessType = order.sessionId ? sessionTypeById.get(order.sessionId) : undefined;
  return sessType === "room_service" ? "room_service" : "dine_in";
}

export async function listStaySettlements(params: {
  restaurantId: number;
  stayId: number;
  txOrDb?: Pick<typeof db, "select">;
}): Promise<HotelCheckoutSettlementDto[]> {
  const reader = params.txOrDb ?? db;
  const settlements = await reader
    .select()
    .from(hotelCheckoutSettlements)
    .where(
      and(
        eq(hotelCheckoutSettlements.restaurantId, params.restaurantId),
        eq(hotelCheckoutSettlements.staySessionId, params.stayId),
      ),
    )
    .orderBy(desc(hotelCheckoutSettlements.createdAt), desc(hotelCheckoutSettlements.id));

  if (settlements.length === 0) return [];

  const settlementIds = settlements.map((s) => s.id);
  const itemRows = await reader
    .select()
    .from(hotelCheckoutSettlementItems)
    .where(inArray(hotelCheckoutSettlementItems.checkoutSettlementId, settlementIds))
    .orderBy(asc(hotelCheckoutSettlementItems.id));

  const itemsBySettlement = new Map<number, HotelCheckoutSettlementItemDto[]>();
  for (const it of itemRows) {
    if (!itemsBySettlement.has(it.checkoutSettlementId)) {
      itemsBySettlement.set(it.checkoutSettlementId, []);
    }
    itemsBySettlement.get(it.checkoutSettlementId)!.push(mapSettlementItemRow(it));
  }

  return settlements.map((s) => mapSettlementRow(s, itemsBySettlement.get(s.id) ?? []));
}

export async function buildStayCheckoutSummary(params: {
  restaurantId: number;
  stayId: number;
  txOrDb?: Pick<typeof db, "select">;
}): Promise<StayCheckoutSummaryResponse | null> {
  const reader = params.txOrDb ?? db;
  const [stay] = await reader
    .select()
    .from(hotelStaySessions)
    .where(
      and(
        eq(hotelStaySessions.id, params.stayId),
        eq(hotelStaySessions.restaurantId, params.restaurantId),
      ),
    )
    .limit(1);

  if (!stay) return null;

  const [stayFoodSessions, stayOrderRows, settlements] = await Promise.all([
    reader
      .select()
      .from(tableSessions)
      .where(
        and(
          eq(tableSessions.restaurantId, params.restaurantId),
          eq(tableSessions.hotelStaySessionId, stay.id),
        ),
      )
      .orderBy(asc(tableSessions.id)),
    reader
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.restaurantId, params.restaurantId),
          eq(orders.hotelStaySessionId, stay.id),
        ),
      )
      .orderBy(asc(orders.id)),
    listStaySettlements({ restaurantId: params.restaurantId, stayId: stay.id, txOrDb: reader }),
  ]);

  const orderIds = stayOrderRows.map((o) => o.id);
  const itemRows =
    orderIds.length > 0
      ? await reader
          .select()
          .from(orderItems)
          .where(inArray(orderItems.orderId, orderIds))
          .orderBy(asc(orderItems.id))
      : ([] as (typeof orderItems.$inferSelect)[]);

  const itemsByOrder = new Map<number, (typeof orderItems.$inferSelect)[]>();
  for (const it of itemRows) {
    if (!itemsByOrder.has(it.orderId)) itemsByOrder.set(it.orderId, []);
    itemsByOrder.get(it.orderId)!.push(it);
  }

  const sessionTypeById = new Map<number, string>();
  for (const s of stayFoodSessions) {
    sessionTypeById.set(s.id, s.sessionType);
  }

  const mapOrderDto = (o: typeof stayOrderRows[0]): StayCheckoutOrderDto => ({
    id: o.id,
    sessionId: o.sessionId ?? null,
    status: o.status,
    paymentStatus: o.paymentStatus,
    paymentMethod: o.paymentMethod ?? null,
    subtotal: o.subtotal,
    tax: o.tax,
    total: o.total,
    tableNumber: o.tableNumber ?? null,
    roomNumber: o.roomNumber ?? stay.roomNumberSnapshot,
    createdAt: o.createdAt.toISOString(),
    items: (itemsByOrder.get(o.id) ?? []).map((it) => ({
      id: it.id,
      name: it.name,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      isVeg: it.isVeg,
    })),
  });

  const ordersBySession = new Map<number, (typeof orders.$inferSelect)[]>();
  for (const o of stayOrderRows) {
    if (o.sessionId === null) continue;
    if (!ordersBySession.has(o.sessionId)) ordersBySession.set(o.sessionId, []);
    ordersBySession.get(o.sessionId)!.push(o);
  }

  const buildCategorySection = (
    category: "room_service" | "dine_in",
    label: string,
  ): StayCheckoutCategorySection => {
    const catOrders = stayOrderRows.filter(
      (o) => resolveStayOrderCategory(o, sessionTypeById) === category,
    );
    const payable = catOrders.filter(
      (o) => o.status !== "cancelled" && o.status !== "payment_failed",
    );
    const incomplete = payable.filter((o) => o.status !== "completed");
    const paid = payable.filter((o) => o.paymentStatus === "paid");
    const unpaid = payable.filter((o) => o.paymentStatus !== "paid");

    return {
      category,
      label,
      ordersCount: catOrders.length,
      payableOrdersCount: payable.length,
      incompleteOrdersCount: incomplete.length,
      subtotal: roundMoney2(payable.reduce((sum, o) => sum + o.subtotal, 0)),
      tax: roundMoney2(payable.reduce((sum, o) => sum + o.tax, 0)),
      total: roundMoney2(payable.reduce((sum, o) => sum + o.total, 0)),
      paidAmount: roundMoney2(paid.reduce((sum, o) => sum + o.total, 0)),
      outstandingAmount: roundMoney2(unpaid.reduce((sum, o) => sum + o.total, 0)),
      orders: catOrders.map(mapOrderDto),
    };
  };

  const roomServiceSection = buildCategorySection("room_service", "Room Service");
  const dineInSection = buildCategorySection("dine_in", "Hotel Restaurant Dine-in");

  const roomServiceSessions: StayCheckoutSessionDetail[] = [];
  const dineInSessions: StayCheckoutSessionDetail[] = [];
  const incompleteSessions: StayCheckoutSummaryResponse["incompleteSessions"] = [];
  const incompleteOrders: StayCheckoutSummaryResponse["incompleteOrders"] = [];

  for (const o of stayOrderRows) {
    if (o.status === "cancelled" || o.status === "payment_failed") continue;
    if (o.status !== "completed") {
      incompleteOrders.push({
        id: o.id,
        sessionId: o.sessionId ?? null,
        orderMode: resolveStayOrderCategory(o, sessionTypeById),
        tableNumber: o.tableNumber ?? null,
        status: o.status,
        total: o.total,
      });
    }
  }

  let emptyCancelledSessionsCount = 0;

  for (const s of stayFoodSessions) {
    if (s.sessionType !== "room_service" && s.sessionType !== "dine_in") continue;

    const rawOrders = ordersBySession.get(s.id) ?? [];
    const payableOrders = rawOrders.filter(
      (o) => o.status !== "cancelled" && o.status !== "payment_failed",
    );

    if (payableOrders.length === 0) {
      emptyCancelledSessionsCount += 1;
      continue;
    }

    const sessionIncomplete = payableOrders.filter((o) => o.status !== "completed");
    const allOrdersCompleted = sessionIncomplete.length === 0;
    const allOrdersManuallyPaid =
      payableOrders.length > 0 && payableOrders.every((o) => o.paymentStatus === "paid");

    const payableSubtotal = roundMoney2(payableOrders.reduce((sum, o) => sum + o.subtotal, 0));
    const payableTax = roundMoney2(payableOrders.reduce((sum, o) => sum + o.tax, 0));
    const payableTotal = roundMoney2(payableOrders.reduce((sum, o) => sum + o.total, 0));
    const sessionOutstanding = roundMoney2(
      payableOrders
        .filter((o) => o.paymentStatus !== "paid")
        .reduce((sum, o) => sum + o.total, 0),
    );

    let blockingReason: StayCheckoutSessionDetail["blockingReason"] = null;
    if (!allOrdersCompleted) {
      blockingReason = "INCOMPLETE_ORDERS";
      incompleteSessions.push({
        sessionId: s.id,
        sessionType: s.sessionType,
        tableNumber: s.tableNumber ?? null,
        incompleteOrdersCount: sessionIncomplete.length,
      });
    }

    const detail: StayCheckoutSessionDetail = {
      sessionId: s.id,
      sessionType: s.sessionType,
      status: s.status,
      tableNumber: s.tableNumber ?? null,
      roomNumber: s.roomNumber ?? stay.roomNumberSnapshot,
      floorName: s.floorName ?? stay.floorNameSnapshot,
      customerPhone: s.customerPhone ?? null,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
      payableOrdersCount: payableOrders.length,
      incompleteOrdersCount: sessionIncomplete.length,
      allOrdersCompleted,
      allOrdersManuallyPaid,
      payableSubtotal,
      payableTax,
      payableTotal,
      bill: null,
      outstandingAmount: sessionOutstanding,
      isAlreadyPaid: allOrdersManuallyPaid,
      needsBillGeneration: false,
      isBlockingCheckout: blockingReason !== null,
      blockingReason,
      orders: rawOrders.map(mapOrderDto),
    };

    if (s.sessionType === "room_service") {
      roomServiceSessions.push(detail);
    } else {
      dineInSessions.push(detail);
    }
  }

  const combinedSubtotal = roundMoney2(roomServiceSection.subtotal + dineInSection.subtotal);
  const combinedTax = roundMoney2(roomServiceSection.tax + dineInSection.tax);
  const totalPayableAmount = roundMoney2(roomServiceSection.total + dineInSection.total);
  const roomServiceOutstandingTotal = roomServiceSection.outstandingAmount;
  const dineInOutstandingTotal = dineInSection.outstandingAmount;
  const totalOutstandingAmount = roundMoney2(roomServiceOutstandingTotal + dineInOutstandingTotal);
  const roomServiceAlreadyPaidTotal = roomServiceSection.paidAmount;
  const dineInAlreadyPaidTotal = dineInSection.paidAmount;
  const totalAlreadyPaidAmount = roundMoney2(roomServiceAlreadyPaidTotal + dineInAlreadyPaidTotal);

  const paidSettlement = settlements.find((s) => s.status === "paid") ?? null;

  return {
    stay: {
      id: stay.id,
      roomId: stay.roomId,
      floorId: stay.floorId,
      roomNumber: stay.roomNumberSnapshot,
      floorName: stay.floorNameSnapshot,
      guestName: stay.guestName ?? null,
      customerPhone: stay.customerPhone,
      roomPhoneLock: stay.roomPhoneLock,
      status: stay.status,
      notes: stay.notes ?? null,
      checkedInAt: stay.checkedInAt.toISOString(),
      checkedOutAt: stay.checkedOutAt?.toISOString() ?? null,
    },
    finalBillNumber: paidSettlement?.finalBillNumber ?? null,
    roomServiceSection,
    dineInSection,
    roomServiceSessions,
    dineInSessions,
    outstandingBills: [],
    alreadyPaidBills: [],
    unbilledCompletedSessions: [],
    incompleteSessions,
    incompleteOrders,
    emptyCancelledSessionsCount,
    combinedSubtotal,
    combinedTax,
    totalPayableAmount,
    roomServiceOutstandingTotal,
    dineInOutstandingTotal,
    totalOutstandingAmount,
    roomServiceAlreadyPaidTotal,
    dineInAlreadyPaidTotal,
    totalAlreadyPaidAmount,
    canConfirmCheckout: stay.status === "active" && incompleteOrders.length === 0,
    settlements,
  };
}

export type ConfirmHotelCheckoutPaymentStatus =
  | "paid"
  | "pending"
  | "awaiting_verification"
  | "failed";

export async function confirmHotelCheckoutSettlement(params: {
  restaurantId: number;
  stayId: number;
  actorUserId: number;
  idempotencyKey: string;
  paymentMethod?: string | null;
  paymentStatus: ConfirmHotelCheckoutPaymentStatus;
  expectedTotal?: number | null;
  paymentReference?: string | null;
  notes?: string | null;
}): Promise<
  | { ok: false; status: number; code: string; error: string; details?: Record<string, unknown> }
  | {
      ok: true;
      checkedOut: boolean;
      idempotentReplay: boolean;
      finalBillNumber: string | null;
      settlement: HotelCheckoutSettlementDto;
      stay: StayCheckoutSummaryResponse["stay"];
      settledBillIds: number[];
      settledOrderIds: number[];
    }
> {
  const trimmedKey = params.idempotencyKey.trim();
  if (!trimmedKey || trimmedKey.length > 128) {
    return {
      ok: false as const,
      status: 400,
      code: "IDEMPOTENCY_KEY_REQUIRED",
      error: "A valid idempotencyKey (1-128 characters) is required.",
    };
  }

  const targetStatus = params.paymentStatus;
  if (
    targetStatus !== "paid" &&
    targetStatus !== "pending" &&
    targetStatus !== "awaiting_verification" &&
    targetStatus !== "failed"
  ) {
    return {
      ok: false as const,
      status: 400,
      code: "INVALID_PAYMENT_STATUS",
      error: "paymentStatus must be one of: paid, pending, awaiting_verification, failed.",
    };
  }

  const normalizedPaymentMethod =
    typeof params.paymentMethod === "string" && params.paymentMethod.trim()
      ? params.paymentMethod.trim().slice(0, 64)
      : "cash";
  const normalizedRef =
    typeof params.paymentReference === "string" && params.paymentReference.trim()
      ? params.paymentReference.trim().slice(0, 200)
      : null;
  const normalizedNotes =
    typeof params.notes === "string" && params.notes.trim()
      ? params.notes.trim().slice(0, 500)
      : null;

  return await db.transaction(async (tx) => {
    // ── Global Lock Order Step 1: hotel_stay_sessions ───────────────────────
    const [stay] = await tx
      .select()
      .from(hotelStaySessions)
      .where(
        and(
          eq(hotelStaySessions.id, params.stayId),
          eq(hotelStaySessions.restaurantId, params.restaurantId),
        ),
      )
      .for("update");

    if (!stay) {
      return {
        ok: false as const,
        status: 404,
        code: "STAY_NOT_FOUND",
        error: "Hotel stay session not found.",
      };
    }

    // Check exact idempotency replay FIRST (even if stay has already checked out)
    const [existingIdempotent] = await tx
      .select()
      .from(hotelCheckoutSettlements)
      .where(
        and(
          eq(hotelCheckoutSettlements.staySessionId, stay.id),
          eq(hotelCheckoutSettlements.idempotencyKey, trimmedKey),
        ),
      )
      .limit(1);

    if (existingIdempotent) {
      if (existingIdempotent.status !== targetStatus) {
        return {
          ok: false as const,
          status: 409,
          code: "IDEMPOTENCY_KEY_CONFLICT",
          error: `This idempotencyKey was already used with payment status '${existingIdempotent.status}'. Generate a new idempotencyKey for a new attempt.`,
        };
      }
      const replayItems = await tx
        .select()
        .from(hotelCheckoutSettlementItems)
        .where(eq(hotelCheckoutSettlementItems.checkoutSettlementId, existingIdempotent.id))
        .orderBy(asc(hotelCheckoutSettlementItems.id));

      return {
        ok: true as const,
        checkedOut: stay.status === "checked_out",
        idempotentReplay: true,
        finalBillNumber: existingIdempotent.finalBillNumber ?? null,
        settledBillIds: replayItems
          .map((it) => it.billId)
          .filter((id): id is number => id !== null),
        settledOrderIds: replayItems
          .map((it) => it.orderId)
          .filter((id): id is number => id !== null),
        settlement: mapSettlementRow(
          existingIdempotent,
          replayItems.map(mapSettlementItemRow),
        ),
        stay: {
          id: stay.id,
          roomId: stay.roomId,
          floorId: stay.floorId,
          roomNumber: stay.roomNumberSnapshot,
          floorName: stay.floorNameSnapshot,
          guestName: stay.guestName ?? null,
          customerPhone: stay.customerPhone,
          roomPhoneLock: stay.roomPhoneLock,
          status: stay.status,
          notes: stay.notes ?? null,
          checkedInAt: stay.checkedInAt.toISOString(),
          checkedOutAt: stay.checkedOutAt?.toISOString() ?? null,
        },
      };
    }

    if (stay.status === "checked_out") {
      return {
        ok: false as const,
        status: 409,
        code: "STAY_ALREADY_CHECKED_OUT",
        error: "This hotel stay is already checked out.",
      };
    }

    // ── Global Lock Order Step 2: table_sessions (ORDER BY id ASC) ─────────
    const stayFoodSessions = await tx
      .select()
      .from(tableSessions)
      .where(
        and(
          eq(tableSessions.restaurantId, params.restaurantId),
          eq(tableSessions.hotelStaySessionId, stay.id),
        ),
      )
      .orderBy(asc(tableSessions.id))
      .for("update");

    const sessionIds = stayFoodSessions.map((s) => s.id);
    const sessionTypeById = new Map<number, string>();
    for (const s of stayFoodSessions) {
      sessionTypeById.set(s.id, s.sessionType);
    }

    // ── Global Lock Order Step 3: session_bills (ORDER BY id ASC) ──────────
    if (sessionIds.length > 0) {
      await tx
        .select({ id: sessionBills.id })
        .from(sessionBills)
        .where(
          and(
            eq(sessionBills.restaurantId, params.restaurantId),
            inArray(sessionBills.sessionId, sessionIds),
            ne(sessionBills.status, "cancelled" as const),
          ),
        )
        .orderBy(asc(sessionBills.id))
        .for("update");
    }

    // ── Global Lock Order Step 4: orders (ORDER BY id ASC) ─────────────────
    const stayOrderRows = await tx
      .select()
      .from(orders)
      .where(
        and(
          eq(orders.restaurantId, params.restaurantId),
          eq(orders.hotelStaySessionId, stay.id),
        ),
      )
      .orderBy(asc(orders.id))
      .for("update");

    const payableOrders = stayOrderRows.filter(
      (o) => o.status !== "cancelled" && o.status !== "payment_failed",
    );

    const incompleteOrders = payableOrders.filter((o) => o.status !== "completed");
    if (incompleteOrders.length > 0) {
      const incompleteSessionIds = [
        ...new Set(
          incompleteOrders
            .map((o) => o.sessionId)
            .filter((id): id is number => id !== null),
        ),
      ];
      return {
        ok: false as const,
        status: 409,
        code: "INCOMPLETE_STAY_ORDERS",
        error: "All room service and dining orders for this stay must be marked Completed before checkout settlement.",
        details: {
          incompleteOrderIds: incompleteOrders.map((o) => o.id),
          incompleteSessionIds,
        },
      };
    }

    let subtotalAmount = 0;
    let taxAmount = 0;
    let totalPayableAmount = 0;
    let roomServiceTotal = 0;
    let roomServicePaidAmount = 0;
    let roomServiceOutstanding = 0;
    let dineInTotal = 0;
    let dineInPaidAmount = 0;
    let dineInOutstanding = 0;

    const itemSnapshots: Array<{
      order: typeof stayOrderRows[0];
      category: "room_service" | "dine_in";
      isAlreadyPaid: boolean;
      settledAmount: number;
    }> = [];

    for (const o of payableOrders) {
      const category = resolveStayOrderCategory(o, sessionTypeById);
      const isAlreadyPaid = o.paymentStatus === "paid";
      const dueAmount = isAlreadyPaid ? 0 : o.total;

      subtotalAmount = roundMoney2(subtotalAmount + o.subtotal);
      taxAmount = roundMoney2(taxAmount + o.tax);
      totalPayableAmount = roundMoney2(totalPayableAmount + o.total);

      if (category === "room_service") {
        roomServiceTotal = roundMoney2(roomServiceTotal + o.total);
        if (isAlreadyPaid) {
          roomServicePaidAmount = roundMoney2(roomServicePaidAmount + o.total);
        } else {
          roomServiceOutstanding = roundMoney2(roomServiceOutstanding + o.total);
        }
      } else {
        dineInTotal = roundMoney2(dineInTotal + o.total);
        if (isAlreadyPaid) {
          dineInPaidAmount = roundMoney2(dineInPaidAmount + o.total);
        } else {
          dineInOutstanding = roundMoney2(dineInOutstanding + o.total);
        }
      }

      itemSnapshots.push({
        order: o,
        category,
        isAlreadyPaid,
        settledAmount: roundMoney2(dueAmount),
      });
    }

    const previouslyPaidAmount = roundMoney2(roomServicePaidAmount + dineInPaidAmount);
    const totalOutstandingAmount = roundMoney2(roomServiceOutstanding + dineInOutstanding);

    if (
      params.expectedTotal !== undefined &&
      params.expectedTotal !== null &&
      Number.isFinite(Number(params.expectedTotal)) &&
      Math.abs(Number(params.expectedTotal) - totalOutstandingAmount) > 0.01
    ) {
      return {
        ok: false as const,
        status: 409,
        code: "STALE_CHECKOUT_SUMMARY",
        error: `Checkout summary total changed (expected ₹${Number(params.expectedTotal).toFixed(2)}, current outstanding is ₹${totalOutstandingAmount.toFixed(2)}). Please refresh and confirm.`,
        details: {
          expectedTotal: Number(params.expectedTotal),
          currentOutstandingTotal: totalOutstandingAmount,
        },
      };
    }

    const now = new Date();

    // Cancel any previous pending/awaiting_verification settlement attempt on this stay
    const stalePending = await tx
      .select({ id: hotelCheckoutSettlements.id })
      .from(hotelCheckoutSettlements)
      .where(
        and(
          eq(hotelCheckoutSettlements.staySessionId, stay.id),
          inArray(hotelCheckoutSettlements.status, ["pending", "awaiting_verification"]),
        ),
      );

    if (stalePending.length > 0) {
      const staleIds = stalePending.map((p) => p.id);
      await tx
        .update(hotelCheckoutSettlements)
        .set({ status: "cancelled", updatedAt: now })
        .where(inArray(hotelCheckoutSettlements.id, staleIds));
      await tx
        .update(hotelCheckoutSettlementItems)
        .set({ settlementStatus: "cancelled" })
        .where(inArray(hotelCheckoutSettlementItems.checkoutSettlementId, staleIds));
    }

    const isPaidConfirmation = targetStatus === "paid";
    const itemStatus: "pending" | "paid" | "failed" =
      targetStatus === "paid" ? "paid" : targetStatus === "failed" ? "failed" : "pending";

    const [insertedSettlement] = await tx
      .insert(hotelCheckoutSettlements)
      .values({
        restaurantId: params.restaurantId,
        staySessionId: stay.id,
        idempotencyKey: trimmedKey,
        finalBillNumber: null,
        status: targetStatus,
        paymentMethod: normalizedPaymentMethod,
        subtotalAmount,
        taxAmount,
        totalPayableAmount,
        roomServiceTotal,
        roomServicePaidAmount,
        dineInTotal,
        dineInPaidAmount,
        roomServiceBillsTotal: roomServiceOutstanding,
        dineInBillsTotal: dineInOutstanding,
        settledAmount: totalOutstandingAmount,
        previouslyPaidAmount,
        paymentReference: normalizedRef,
        notes: normalizedNotes,
        settledBy: params.actorUserId,
        settledAt: isPaidConfirmation ? now : null,
        verifiedBy: isPaidConfirmation ? params.actorUserId : null,
        verifiedAt: isPaidConfirmation ? now : null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    let createdSettlement = insertedSettlement;
    if (isPaidConfirmation) {
      const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
      const issuedFinalBillNumber = `HCB-${params.restaurantId}-${dateStr}-${insertedSettlement.id}`;
      const [withBillNum] = await tx
        .update(hotelCheckoutSettlements)
        .set({ finalBillNumber: issuedFinalBillNumber, updatedAt: now })
        .where(eq(hotelCheckoutSettlements.id, insertedSettlement.id))
        .returning();
      createdSettlement = withBillNum;
    }

    const itemsWithSessions = itemSnapshots.filter((snap) => snap.order.sessionId !== null);
    let createdItems: (typeof hotelCheckoutSettlementItems.$inferSelect)[] = [];
    if (itemsWithSessions.length > 0) {
      createdItems = await tx
        .insert(hotelCheckoutSettlementItems)
        .values(
          itemsWithSessions.map(({ order, category, settledAmount }) => ({
            restaurantId: params.restaurantId,
            checkoutSettlementId: createdSettlement.id,
            staySessionId: stay.id,
            sessionId: order.sessionId!,
            billId: null,
            orderId: order.id,
            sessionType: category,
            orderMode: category,
            billNumber: createdSettlement.finalBillNumber ?? null,
            orderSubtotal: order.subtotal,
            orderTax: order.tax,
            orderTotal: order.total,
            originalPaymentStatus: order.paymentStatus,
            originalBillTotal: order.total,
            settledAmount,
            settlementStatus: itemStatus,
            createdAt: now,
          })),
        )
        .returning();
    }

    if (!isPaidConfirmation) {
      // STRICT GUARANTEE: Unpaid / pending / failed settlement MUST NOT close stay,
      // MUST NOT release room phone lock, MUST NOT mark orders paid,
      // and MUST NOT close food sessions or release dining tables.
      await recordHotelStayLog(tx, {
        restaurantId: params.restaurantId,
        staySessionId: stay.id,
        roomId: stay.roomId,
        action:
          targetStatus === "failed"
            ? "checkout_payment_failed"
            : "checkout_payment_pending",
        actorUserId: params.actorUserId,
        metadata: {
          settlementId: createdSettlement.id,
          idempotencyKey: trimmedKey,
          paymentStatus: targetStatus,
          paymentMethod: normalizedPaymentMethod,
          outstandingAmount: totalOutstandingAmount,
        },
      });

      return {
        ok: true as const,
        checkedOut: false,
        idempotentReplay: false,
        finalBillNumber: null,
        settledBillIds: [],
        settledOrderIds: [],
        settlement: mapSettlementRow(
          createdSettlement,
          createdItems.map(mapSettlementItemRow),
        ),
        stay: {
          id: stay.id,
          roomId: stay.roomId,
          floorId: stay.floorId,
          roomNumber: stay.roomNumberSnapshot,
          floorName: stay.floorNameSnapshot,
          guestName: stay.guestName ?? null,
          customerPhone: stay.customerPhone,
          roomPhoneLock: stay.roomPhoneLock,
          status: stay.status,
          notes: stay.notes ?? null,
          checkedInAt: stay.checkedInAt.toISOString(),
          checkedOutAt: stay.checkedOutAt?.toISOString() ?? null,
        },
      };
    }

    // ── Verified Paid Consolidated Checkout Reconciliation ────────────────────
    // 1. Mark ONLY unpaid payable stay orders as 'paid' (already-paid orders untouched)
    const unpaidOrderIds = payableOrders
      .filter((o) => o.paymentStatus !== "paid")
      .map((o) => o.id);

    if (unpaidOrderIds.length > 0) {
      await tx
        .update(orders)
        .set({
          paymentStatus: "paid",
          paymentMethod: sql`coalesce(${orders.paymentMethod}, ${normalizedPaymentMethod})`,
          verificationMethod: normalizedPaymentMethod === "cash" ? "cash" : "manual_staff",
          verifiedBy: params.actorUserId,
          verifiedAt: now,
          paidAt: now,
          updatedAt: now,
        })
        .where(inArray(orders.id, unpaidOrderIds));
    }

    // 2. Close any remaining open operational food sessions belonging to this stay
    const openSessionIds = stayFoodSessions
      .filter((s) => s.status !== "closed")
      .map((s) => s.id);
    if (openSessionIds.length > 0) {
      await tx
        .update(tableSessions)
        .set({ status: "closed", updatedAt: now })
        .where(inArray(tableSessions.id, openSessionIds));
    }

    // 3. Release physical dining tables used by stay dine-in visits ONLY if no other open dine_in session holds them
    const dineInTableIdsCandidate = [
      ...new Set(
        stayOrderRows
          .filter(
            (o) =>
              o.tableId !== null &&
              resolveStayOrderCategory(o, sessionTypeById) === "dine_in",
          )
          .map((o) => o.tableId!),
      ),
    ];

    if (dineInTableIdsCandidate.length > 0) {
      const stillOpenTableRows = await tx
        .select({ tableId: orders.tableId })
        .from(tableSessions)
        .innerJoin(orders, eq(orders.sessionId, tableSessions.id))
        .where(
          and(
            eq(tableSessions.restaurantId, params.restaurantId),
            eq(tableSessions.sessionType, "dine_in"),
            inArray(tableSessions.status, ["active", "awaiting_payment", "awaiting_verification"]),
            inArray(orders.tableId, dineInTableIdsCandidate),
          ),
        );
      const stillHeldSet = new Set(
        stillOpenTableRows.map((r) => r.tableId).filter((id): id is number => id !== null),
      );
      const tablesToRelease = dineInTableIdsCandidate.filter((tid) => !stillHeldSet.has(tid));
      if (tablesToRelease.length > 0) {
        await tx
          .update(restaurantTables)
          .set({ isOccupied: false })
          .where(
            and(
              eq(restaurantTables.restaurantId, params.restaurantId),
              inArray(restaurantTables.id, tablesToRelease),
            ),
          );
      }
    }

    // 4. Check out the Hotel Stay Session, lift room phone lock, & invalidate Room PIN + invitations
    const [updatedStay] = await tx
      .update(hotelStaySessions)
      .set({
        status: "checked_out",
        roomPhoneLock: false,
        checkedOutBy: params.actorUserId,
        checkedOutAt: now,
        updatedAt: now,
      })
      .where(eq(hotelStaySessions.id, stay.id))
      .returning();

    const invalidatedPinInfo = await invalidateStayPinOnCheckoutTx(tx, {
      restaurantId: params.restaurantId,
      staySessionId: stay.id,
      actorUserId: params.actorUserId,
    });

    const [restMeta] = await tx
      .select({ name: restaurants.name, slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, params.restaurantId))
      .limit(1);

    const settledOrderIds = itemSnapshots.map((snap) => snap.order.id);

    await recordHotelStayLog(tx, {
      restaurantId: params.restaurantId,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: "consolidated_checkout_completed",
      actorUserId: params.actorUserId,
      metadata: {
        settlementId: createdSettlement.id,
        finalBillNumber: createdSettlement.finalBillNumber,
        idempotencyKey: trimmedKey,
        paymentMethod: normalizedPaymentMethod,
        settledOrderIds,
        newlyPaidOrderIds: unpaidOrderIds,
        roomServiceTotal,
        dineInTotal,
        settledAmount: totalOutstandingAmount,
        previouslyPaidAmount,
        roomNumber: stay.roomNumberSnapshot,
        pinInvalidatedOnCheckout: Boolean(invalidatedPinInfo),
      },
    });

    return {
      ok: true as const,
      checkedOut: true,
      idempotentReplay: false,
      finalBillNumber: createdSettlement.finalBillNumber ?? null,
      settledBillIds: [],
      settledOrderIds,
      settlement: mapSettlementRow(
        createdSettlement,
        createdItems.map(mapSettlementItemRow),
      ),
      stay: {
        id: updatedStay.id,
        roomId: updatedStay.roomId,
        floorId: updatedStay.floorId,
        roomNumber: updatedStay.roomNumberSnapshot,
        floorName: updatedStay.floorNameSnapshot,
        guestName: updatedStay.guestName ?? null,
        customerPhone: updatedStay.customerPhone,
        roomPhoneLock: updatedStay.roomPhoneLock,
        status: updatedStay.status,
        pinStatus: "expired",
        notes: updatedStay.notes ?? null,
        checkedInAt: updatedStay.checkedInAt.toISOString(),
        checkedOutAt: updatedStay.checkedOutAt?.toISOString() ?? null,
      },
      _chatCheckoutNotify: invalidatedPinInfo?.linkedChatAccountId
        ? {
            guestAccountId: invalidatedPinInfo.linkedChatAccountId,
            hotelName: restMeta?.name ?? "Hotel",
            hotelSlug: restMeta?.slug ?? null,
            pinVersion: invalidatedPinInfo.pinVersion,
          }
        : null,
    };
  }).then((txRes) => {
    if (
      txRes &&
      typeof txRes === "object" &&
      "ok" in txRes &&
      txRes.ok &&
      "_chatCheckoutNotify" in txRes &&
      txRes._chatCheckoutNotify
    ) {
      const n = txRes._chatCheckoutNotify;
      void notifyChatStayEventNonBlocking({
        restaurantId: params.restaurantId,
        staySessionId: txRes.stay.id,
        guestAccountId: n.guestAccountId,
        hotelName: n.hotelName,
        hotelSlug: n.hotelSlug,
        roomId: txRes.stay.roomId,
        roomNumber: txRes.stay.roomNumber,
        floorName: txRes.stay.floorName,
        pinStatus: "expired",
        pinVersion: n.pinVersion,
        stayStatus: "checked_out",
        eventKind: "checked_out",
        messageText: `You have checked out from Room ${txRes.stay.roomNumber}. Your Room PIN has been automatically expired and revoked.`,
      });
      const { _chatCheckoutNotify: _, ...clean } = txRes;
      return clean;
    }
    return txRes;
  });
}
