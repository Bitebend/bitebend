import crypto from "node:crypto";
import type { Request } from "express";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  db,
  hotelFloors,
  hotelRooms,
  hotelStayInvitations,
  hotelStaySessions,
  restaurants,
} from "@workspace/db";
import { logger } from "./logger";
import { maskPhone, normalizePhone } from "./profilePinCrypto";
import { recordHotelStayLog } from "./hotelService";
import { withBoundedSecurityTx, type SecurityTx } from "./securityTx";
import { getWhatsAppBridgeConfig } from "./whatsappConfig";
import { resolveChatApiInternalUrls } from "./chatSecurityClient";
import {
  buildWhatsAppShareUrl,
  computeProgressiveLockoutMinutes,
  generateOpaqueInviteToken,
  HOTEL_ACTIVATION_INVITE_TTL_MS,
  HOTEL_PIN_MAX_FAILED_ATTEMPTS,
  HOTEL_RESET_INVITE_TTL_MS,
  hashHotelGuestPin,
  isValidHotelGuestPinFormat,
  resolveChatPublicBaseUrl,
  sha256Hex,
  signHotelStayPinProofToken,
  verifyHotelGuestPinHash,
} from "./hotelGuestPinCrypto";

export const PIN_PENDING_RESET_STATUSES = new Set([
  "reset_requested",
  "reset_link_sent",
  "reset_pending",
]);

export function requiresPinAuthorizationForStay(pinStatus: string | null | undefined): boolean {
  if (!pinStatus) return false;
  return (
    pinStatus === "linked" ||
    pinStatus === "reset_requested" ||
    pinStatus === "reset_link_sent" ||
    pinStatus === "reset_pending" ||
    pinStatus === "revoked"
  );
}

function getInternalHmacSecret(): string | null {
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

function buildS2SHmacHeaders(
  method: "GET" | "POST",
  endpointPath: string,
  bodyCanonical: string,
): Record<string, string> | null {
  const secret = getInternalHmacSecret();
  if (!secret) return null;
  const ts = String(Date.now());
  const nonce = crypto.randomBytes(24).toString("hex");
  const signingInput = `${method}\n${endpointPath}\n${ts}\n${nonce}\n${sha256Hex(bodyCanonical)}`;
  const sig = crypto.createHmac("sha256", secret).update(signingInput, "utf8").digest("hex");
  return {
    ...(bodyCanonical ? { "Content-Type": "application/json" } : {}),
    Accept: "application/json",
    "x-bitebend-ts": ts,
    "x-bitebend-nonce": nonce,
    "x-bitebend-sig": sig,
  };
}

export async function callChatApiHotelInternal<T = Record<string, unknown>>(
  endpointPath: string,
  payload: Record<string, unknown>,
  timeoutMs = 10000,
): Promise<{ ok: boolean; status: number; data: T }> {
  const bodyCanonical = JSON.stringify(payload);
  const targets = resolveChatApiInternalUrls();

  for (let i = 0; i < targets.length; i++) {
    const baseUrl = targets[i]!;
    const headers = buildS2SHmacHeaders("POST", endpointPath, bodyCanonical);
    if (!headers) {
      return {
        ok: false,
        status: 503,
        data: { code: "HMAC_NOT_CONFIGURED" } as unknown as T,
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(`${baseUrl}${endpointPath}`, {
        method: "POST",
        headers,
        body: bodyCanonical,
        signal: controller.signal,
      });
      const data = (await resp.json().catch(() => ({}))) as T;
      return { ok: resp.ok, status: resp.status, data };
    } catch (err) {
      logger.warn(
        { err: (err as Error).message, baseUrl, endpointPath },
        "Chat API internal hotel call failed",
      );
      if (i === targets.length - 1) {
        return {
          ok: false,
          status: 503,
          data: { code: "CHAT_API_UNREACHABLE" } as unknown as T,
        };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    status: 503,
    data: { code: "CHAT_API_UNREACHABLE" } as unknown as T,
  };
}

export async function notifyChatStayEventNonBlocking(params: {
  restaurantId: number;
  staySessionId: number;
  guestAccountId: string | null | undefined;
  hotelName: string;
  hotelSlug: string | null;
  roomId: number;
  roomNumber: string;
  floorName: string | null;
  pinStatus: string;
  pinVersion: number;
  stayStatus: string;
  eventKind: "pin_revoked" | "room_reassigned" | "checked_out" | "reset_revoked";
  messageText: string;
}): Promise<void> {
  if (!params.guestAccountId) return;
  try {
    await callChatApiHotelInternal(
      "/api/internal/hotel-chat/notify-stay-event",
      {
        restaurantId: params.restaurantId,
        staySessionId: params.staySessionId,
        guestAccountId: params.guestAccountId,
        hotelName: params.hotelName,
        hotelSlug: params.hotelSlug,
        roomId: params.roomId,
        roomNumber: params.roomNumber,
        floorName: params.floorName,
        pinStatus: params.pinStatus,
        pinVersion: params.pinVersion,
        stayStatus: params.stayStatus,
        eventKind: params.eventKind,
        messageText: params.messageText,
      },
      3000,
    );
  } catch {
    // Non-blocking best-effort sync to Messaging timeline
  }
}

async function trySendWhatsAppBridgeMessage(
  restaurantId: number,
  phone: string,
  message: string,
): Promise<boolean> {
  try {
    const { bridgeUrl, bridgeApiSecret } = getWhatsAppBridgeConfig();
    if (!bridgeUrl) return false;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (bridgeApiSecret) headers["x-bridge-secret"] = bridgeApiSecret;

    const statusRes = await fetch(`${bridgeUrl}/api/whatsapp/status/${restaurantId}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(2000),
    });
    if (!statusRes.ok) return false;
    const statusData = (await statusRes.json().catch(() => ({}))) as { status?: string };
    if (statusData.status !== "connected") return false;

    const sendRes = await fetch(`${bridgeUrl}/api/send-message`, {
      method: "POST",
      headers,
      body: JSON.stringify({ restaurantId, phone, message }),
      signal: AbortSignal.timeout(10000),
    });
    if (!sendRes.ok) return false;
    const sendData = (await sendRes.json().catch(() => ({}))) as { success?: boolean };
    return sendData.success === true;
  } catch {
    return false;
  }
}

// ── 1. Dashboard: Create / Resend WhatsApp Activation Invite ──────────────────
export async function createOrResendActivationInvite(params: {
  restaurantId: number;
  stayId: number;
  actorUserId: number;
  req?: Request;
}) {
  const rawToken = generateOpaqueInviteToken();
  const tokenHash = sha256Hex(rawToken);
  const expiresAt = new Date(Date.now() + HOTEL_ACTIVATION_INVITE_TTL_MS);

  const txOutcome = await withBoundedSecurityTx(async (tx) => {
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
      return { ok: false as const, status: 404, code: "STAY_NOT_FOUND", error: "Stay not found." };
    }
    if (stay.status !== "active") {
      return { ok: false as const, status: 409, code: "STAY_CHECKED_OUT", error: "Cannot send activation link for a checked-out stay." };
    }
    if (stay.pinStatus === "linked" && stay.pinHash) {
      return {
        ok: false as const,
        status: 409,
        code: "PIN_ALREADY_LINKED",
        error: "Guest Room PIN is already active. Use Send PIN Reset Link or Revoke PIN instead.",
      };
    }

    const [rest] = await tx
      .select({ id: restaurants.id, name: restaurants.name, slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, params.restaurantId))
      .limit(1);

    // Revoke any existing open activation invitations for this stay
    await tx
      .update(hotelStayInvitations)
      .set({
        status: "revoked",
        revokedByUserId: params.actorUserId,
        revokedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(hotelStayInvitations.staySessionId, stay.id),
          eq(hotelStayInvitations.invitationType, "activation"),
          inArray(hotelStayInvitations.status, ["pending", "sent"]),
        ),
      );

    const [inserted] = await tx
      .insert(hotelStayInvitations)
      .values({
        restaurantId: params.restaurantId,
        staySessionId: stay.id,
        roomId: stay.roomId,
        invitationType: "activation",
        tokenHash,
        customerPhone: stay.customerPhone,
        intendedChatAccountId: stay.linkedChatAccountId ?? null,
        expectedPinVersion: stay.pinVersion,
        status: "pending",
        deliveryChannel: "whatsapp_share",
        createdByUserId: params.actorUserId,
        expiresAt,
      })
      .returning();

    await tx
      .update(hotelStaySessions)
      .set({
        pinStatus: "invitation_pending",
        lastPinActionAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStaySessions.id, stay.id));

    await recordHotelStayLog(tx, {
      restaurantId: params.restaurantId,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: "pin_activation_invite_created",
      actorUserId: params.actorUserId,
      metadata: {
        invitationId: inserted.id,
        roomNumber: stay.roomNumberSnapshot,
        expiresAt: expiresAt.toISOString(),
      },
    });

    return {
      ok: true as const,
      inviteId: inserted.id,
      stay,
      hotelName: rest?.name ?? "Hotel",
    };
  });

  if (!txOutcome.ok) return txOutcome;

  const { stay, inviteId, hotelName } = txOutcome;
  const chatBase = resolveChatPublicBaseUrl(params.req);
  const inviteUrl = `${chatBase}/hotel-invite?token=${encodeURIComponent(rawToken)}`;
  const guestPrefix = stay.guestName ? ` ${stay.guestName}` : "";

  // Strictly NEVER include any PIN in the WhatsApp message
  const whatsappMessage = [
    `Hello${guestPrefix}, welcome to ${hotelName}!`,
    `To set your private 4-digit Room PIN for Room ${stay.roomNumberSnapshot} (used for Room Service & Hotel Stay Dine-in), open your secure Bitebend Messaging activation link:`,
    inviteUrl,
    `This link is single-use and expires in 24 hours. Hotel staff never see your PIN.`,
  ].join("\n\n");

  const whatsappShareUrl = buildWhatsAppShareUrl(stay.customerPhone, whatsappMessage);
  const deliveredViaBridge = await trySendWhatsAppBridgeMessage(
    params.restaurantId,
    stay.customerPhone,
    whatsappMessage,
  );

  if (deliveredViaBridge) {
    await db
      .update(hotelStayInvitations)
      .set({
        status: "sent",
        deliveryChannel: "whatsapp_bridge",
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStayInvitations.id, inviteId));
  }

  return {
    ok: true as const,
    inviteId,
    stayId: stay.id,
    roomNumber: stay.roomNumberSnapshot,
    floorName: stay.floorNameSnapshot,
    guestName: stay.guestName ?? null,
    maskedPhone: maskPhone(stay.customerPhone),
    inviteUrl,
    whatsappMessage,
    whatsappShareUrl,
    deliveredViaBridge,
    deliveryChannel: deliveredViaBridge ? ("whatsapp_bridge" as const) : ("whatsapp_share" as const),
    pinStatus: "invitation_pending" as const,
    expiresAt: expiresAt.toISOString(),
  };
}

// ── 2. Dashboard: Revoke Open Activation or Reset Invitation ──────────────────
export async function revokeStayInvitation(params: {
  restaurantId: number;
  stayId: number;
  invitationType: "activation" | "reset";
  actorUserId: number;
}) {
  const outcome = await withBoundedSecurityTx(async (tx) => {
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
      return { ok: false as const, status: 404, code: "STAY_NOT_FOUND", error: "Stay not found." };
    }

    const revokedRows = await tx
      .update(hotelStayInvitations)
      .set({
        status: "revoked",
        revokedByUserId: params.actorUserId,
        revokedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(hotelStayInvitations.staySessionId, stay.id),
          eq(hotelStayInvitations.invitationType, params.invitationType),
          inArray(hotelStayInvitations.status, ["pending", "sent"]),
        ),
      )
      .returning({ id: hotelStayInvitations.id });

    let nextPinStatus = stay.pinStatus;
    if (params.invitationType === "activation" && stay.pinStatus === "invitation_pending") {
      nextPinStatus = "not_linked";
    } else if (
      params.invitationType === "reset" &&
      (stay.pinStatus === "reset_link_sent" || stay.pinStatus === "reset_pending" || stay.pinStatus === "reset_requested")
    ) {
      nextPinStatus = "reset_link_revoked";
    }

    await tx
      .update(hotelStaySessions)
      .set({
        pinStatus: nextPinStatus,
        lastPinActionAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStaySessions.id, stay.id));

    const [rest] = await tx
      .select({ name: restaurants.name, slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, params.restaurantId))
      .limit(1);

    await recordHotelStayLog(tx, {
      restaurantId: params.restaurantId,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: params.invitationType === "activation" ? "pin_activation_invite_revoked" : "pin_reset_invite_revoked",
      actorUserId: params.actorUserId,
      metadata: { revokedCount: revokedRows.length, nextPinStatus },
    });

    return {
      ok: true as const,
      stayId: stay.id,
      revokedCount: revokedRows.length,
      pinStatus: nextPinStatus,
      stay,
      hotelName: rest?.name ?? "Hotel",
      hotelSlug: rest?.slug ?? null,
    };
  });

  if (
    outcome.ok &&
    params.invitationType === "reset" &&
    outcome.revokedCount > 0 &&
    outcome.stay.linkedChatAccountId
  ) {
    void notifyChatStayEventNonBlocking({
      restaurantId: params.restaurantId,
      staySessionId: outcome.stay.id,
      guestAccountId: outcome.stay.linkedChatAccountId,
      hotelName: outcome.hotelName,
      hotelSlug: outcome.hotelSlug,
      roomId: outcome.stay.roomId,
      roomNumber: outcome.stay.roomNumberSnapshot,
      floorName: outcome.stay.floorNameSnapshot,
      pinStatus: outcome.pinStatus,
      pinVersion: outcome.stay.pinVersion,
      stayStatus: outcome.stay.status,
      eventKind: "reset_revoked",
      messageText: `The previous Room PIN reset link for Room ${outcome.stay.roomNumberSnapshot} was revoked by hotel staff.`,
    });
  }

  if (!outcome.ok) return outcome;
  return {
    ok: true as const,
    stayId: outcome.stayId,
    revokedCount: outcome.revokedCount,
    pinStatus: outcome.pinStatus,
  };
}

// ── 3. S2S: Inspect Activation Invite (from chat-api before/after login) ─────
export async function inspectActivationInvite(params: {
  rawToken: string;
  chatAccountId?: string | null;
}) {
  const tokenHash = sha256Hex(params.rawToken);
  const rows = await db
    .select({
      inviteId: hotelStayInvitations.id,
      invitationType: hotelStayInvitations.invitationType,
      status: hotelStayInvitations.status,
      expiresAt: hotelStayInvitations.expiresAt,
      consumedAt: hotelStayInvitations.consumedAt,
      revokedAt: hotelStayInvitations.revokedAt,
      inviteRoomId: hotelStayInvitations.roomId,
      restaurantId: hotelStaySessions.restaurantId,
      staySessionId: hotelStaySessions.id,
      stayRoomId: hotelStaySessions.roomId,
      roomNumber: hotelStaySessions.roomNumberSnapshot,
      floorName: hotelStaySessions.floorNameSnapshot,
      guestName: hotelStaySessions.guestName,
      customerPhone: hotelStaySessions.customerPhone,
      stayStatus: hotelStaySessions.status,
      pinStatus: hotelStaySessions.pinStatus,
      pinVersion: hotelStaySessions.pinVersion,
      linkedChatAccountId: hotelStaySessions.linkedChatAccountId,
      hotelName: restaurants.name,
      hotelSlug: restaurants.slug,
      expiredNow: sql<boolean>`${hotelStayInvitations.expiresAt} <= clock_timestamp()`,
    })
    .from(hotelStayInvitations)
    .innerJoin(hotelStaySessions, eq(hotelStaySessions.id, hotelStayInvitations.staySessionId))
    .innerJoin(restaurants, eq(restaurants.id, hotelStaySessions.restaurantId))
    .where(eq(hotelStayInvitations.tokenHash, tokenHash))
    .limit(1);

  const row = rows[0];
  if (!row || row.invitationType !== "activation") {
    return { valid: false as const, status: 404, code: "INVITE_INVALID", error: "Activation link is invalid or not found." };
  }
  if (row.revokedAt || row.status === "revoked") {
    return { valid: false as const, status: 410, code: "INVITE_REVOKED", error: "This activation link has been revoked by the hotel." };
  }
  if (row.consumedAt || row.status === "consumed") {
    return { valid: false as const, status: 409, code: "INVITE_ALREADY_USED", error: "This activation link has already been used." };
  }
  if (row.expiredNow || row.status === "expired") {
    return { valid: false as const, status: 410, code: "INVITE_EXPIRED", error: "This activation link has expired. Please request a fresh link from hotel reception." };
  }
  if (row.stayStatus !== "active") {
    return { valid: false as const, status: 409, code: "STAY_CHECKED_OUT", error: "This hotel stay has already checked out." };
  }
  if (row.stayRoomId !== row.inviteRoomId) {
    return { valid: false as const, status: 409, code: "INVITE_ROOM_MISMATCH", error: "This room invitation is no longer valid after a room move. Please request a fresh link from reception." };
  }
  if (row.linkedChatAccountId && params.chatAccountId && row.linkedChatAccountId !== params.chatAccountId) {
    return {
      valid: false as const,
      status: 409,
      code: "STAY_ALREADY_LINKED_OTHER_ACCOUNT",
      error: "This room stay is already linked to a different Bitebend Messaging account.",
    };
  }

  return {
    valid: true as const,
    status: 200,
    inviteId: row.inviteId,
    restaurantId: row.restaurantId,
    hotelName: row.hotelName,
    hotelSlug: row.hotelSlug,
    staySessionId: row.staySessionId,
    roomId: row.stayRoomId,
    roomNumber: row.roomNumber,
    floorName: row.floorName,
    guestName: row.guestName ?? null,
    maskedPhone: maskPhone(row.customerPhone),
    pinStatus: row.pinStatus,
    pinVersion: row.pinVersion,
    alreadyLinkedToThisAccount: Boolean(params.chatAccountId && row.linkedChatAccountId === params.chatAccountId),
    expiresAt: row.expiresAt.toISOString(),
  };
}

// ── 4. S2S: Claim Invite + Activate 4-Digit Room PIN ──────────────────────────
export async function activatePinFromInvite(params: {
  rawToken: string;
  chatAccountId: string;
  pin: string;
  confirmPin: string;
}) {
  if (!isValidHotelGuestPinFormat(params.pin) || params.pin !== params.confirmPin) {
    return {
      ok: false as const,
      status: 400,
      code: "INVALID_PIN_FORMAT",
      error: "Room PIN must be 4 digits and both entries must match.",
    };
  }

  const tokenHash = sha256Hex(params.rawToken);

  return withBoundedSecurityTx(async (tx) => {
    const [invite] = await tx
      .select({
        id: hotelStayInvitations.id,
        restaurantId: hotelStayInvitations.restaurantId,
        staySessionId: hotelStayInvitations.staySessionId,
        roomId: hotelStayInvitations.roomId,
        invitationType: hotelStayInvitations.invitationType,
        status: hotelStayInvitations.status,
        consumedAt: hotelStayInvitations.consumedAt,
        revokedAt: hotelStayInvitations.revokedAt,
        expiredNow: sql<boolean>`${hotelStayInvitations.expiresAt} <= clock_timestamp()`,
      })
      .from(hotelStayInvitations)
      .where(eq(hotelStayInvitations.tokenHash, tokenHash))
      .for("update");

    if (!invite || invite.invitationType !== "activation") {
      return { ok: false as const, status: 404, code: "INVITE_INVALID", error: "Activation link is invalid." };
    }
    if (invite.revokedAt || invite.status === "revoked") {
      return { ok: false as const, status: 410, code: "INVITE_REVOKED", error: "Activation link was revoked." };
    }
    if (invite.consumedAt || invite.status === "consumed") {
      return { ok: false as const, status: 409, code: "INVITE_ALREADY_USED", error: "Activation link was already used." };
    }
    if (invite.expiredNow || invite.status === "expired") {
      await tx
        .update(hotelStayInvitations)
        .set({ status: "expired", updatedAt: sql`clock_timestamp()` })
        .where(eq(hotelStayInvitations.id, invite.id));
      return { ok: false as const, status: 410, code: "INVITE_EXPIRED", error: "Activation link has expired." };
    }

    const [stay] = await tx
      .select()
      .from(hotelStaySessions)
      .where(
        and(
          eq(hotelStaySessions.id, invite.staySessionId),
          eq(hotelStaySessions.restaurantId, invite.restaurantId),
        ),
      )
      .for("update");

    if (!stay) {
      return { ok: false as const, status: 404, code: "STAY_NOT_FOUND", error: "Stay not found." };
    }
    if (stay.status !== "active") {
      return { ok: false as const, status: 409, code: "STAY_CHECKED_OUT", error: "Stay has already checked out." };
    }
    if (stay.roomId !== invite.roomId) {
      return { ok: false as const, status: 409, code: "INVITE_ROOM_MISMATCH", error: "Room assignment changed; please ask reception for a new invitation link." };
    }
    if (stay.linkedChatAccountId && stay.linkedChatAccountId !== params.chatAccountId) {
      return {
        ok: false as const,
        status: 409,
        code: "STAY_ALREADY_LINKED_OTHER_ACCOUNT",
        error: "This stay is already linked to another Bitebend Messaging account.",
      };
    }

    const { pinHash, pepperVersion } = await hashHotelGuestPin({
      restaurantId: stay.restaurantId,
      staySessionId: stay.id,
      pin: params.pin,
    });

    // Atomic single-use invite consumption guard
    const [consumed] = await tx
      .update(hotelStayInvitations)
      .set({
        status: "consumed",
        claimedByChatAccountId: params.chatAccountId,
        consumedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(hotelStayInvitations.id, invite.id),
          inArray(hotelStayInvitations.status, ["pending", "sent"]),
          sql`${hotelStayInvitations.consumedAt} IS NULL`,
          sql`${hotelStayInvitations.revokedAt} IS NULL`,
        ),
      )
      .returning({ id: hotelStayInvitations.id });

    if (!consumed) {
      return { ok: false as const, status: 409, code: "INVITE_ALREADY_USED", error: "Activation link was already consumed." };
    }

    const [updatedStay] = await tx
      .update(hotelStaySessions)
      .set({
        pinHash,
        pinPepperVersion: pepperVersion,
        pinVersion: sql`${hotelStaySessions.pinVersion} + 1`,
        pinStatus: "linked",
        linkedChatAccountId: params.chatAccountId,
        pinLinkedAt: sql`COALESCE(${hotelStaySessions.pinLinkedAt}, clock_timestamp())`,
        pinSetAt: sql`clock_timestamp()`,
        pinFailedAttempts: 0,
        pinLockoutLevel: 0,
        pinLockedUntil: null,
        pinLastFailedAt: null,
        lastPinActionAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStaySessions.id, stay.id))
      .returning();

    const [rest] = await tx
      .select({ name: restaurants.name, slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, stay.restaurantId))
      .limit(1);

    await recordHotelStayLog(tx, {
      restaurantId: stay.restaurantId,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: "room_pin_activated",
      metadata: {
        invitationId: invite.id,
        chatAccountId: params.chatAccountId,
        pinVersion: updatedStay.pinVersion,
      },
    });

    return {
      ok: true as const,
      status: 200,
      restaurantId: stay.restaurantId,
      hotelName: rest?.name ?? "Hotel",
      hotelSlug: rest?.slug ?? null,
      staySessionId: stay.id,
      roomId: stay.roomId,
      roomNumber: stay.roomNumberSnapshot,
      floorName: stay.floorNameSnapshot,
      guestAccountId: params.chatAccountId,
      pinStatus: updatedStay.pinStatus,
      pinVersion: updatedStay.pinVersion,
      stayStatus: updatedStay.status,
    };
  });
}

// ── 5. Guest Menu: Forgot PIN Request (immediately invalidates old PIN) ───────
export async function requestForgotPinReset(params: {
  restaurantId: number;
  roomId?: number | null;
  customerPhone?: string | null;
}) {
  const normalizedPhone = params.customerPhone ? normalizePhone(params.customerPhone) : null;

  return withBoundedSecurityTx(async (tx) => {
    let stay: typeof hotelStaySessions.$inferSelect | undefined;

    if (params.roomId && Number.isInteger(params.roomId)) {
      const [row] = await tx
        .select()
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.restaurantId, params.restaurantId),
            eq(hotelStaySessions.roomId, params.roomId),
            eq(hotelStaySessions.status, "active"),
          ),
        )
        .for("update");
      stay = row;
    } else if (normalizedPhone) {
      const [row] = await tx
        .select()
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.restaurantId, params.restaurantId),
            eq(hotelStaySessions.customerPhone, normalizedPhone),
            eq(hotelStaySessions.status, "active"),
          ),
        )
        .orderBy(desc(hotelStaySessions.checkedInAt))
        .limit(1)
        .for("update");
      stay = row;
    }

    if (!stay) {
      return {
        ok: false as const,
        status: 404,
        code: "NO_ACTIVE_STAY",
        error: "No active hotel stay found.",
      };
    }

    if (stay.roomPhoneLock && normalizedPhone && stay.customerPhone !== normalizedPhone) {
      return {
        ok: false as const,
        status: 403,
        code: "ROOM_LOCKED_PHONE_MISMATCH",
        error: "This room is locked to the checked-in guest mobile number.",
      };
    }

    if (!stay.linkedChatAccountId) {
      return {
        ok: false as const,
        status: 409,
        code: "PIN_NOT_LINKED_YET",
        error: "Your Room PIN is not linked to Bitebend Messaging yet. Please ask hotel reception for your activation link.",
      };
    }

    // Revoke any open reset invitations since guest just initiated a fresh forgot-PIN request
    await tx
      .update(hotelStayInvitations)
      .set({
        status: "revoked",
        revokedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(hotelStayInvitations.staySessionId, stay.id),
          eq(hotelStayInvitations.invitationType, "reset"),
          inArray(hotelStayInvitations.status, ["pending", "sent"]),
        ),
      );

    // Clear pinHash and increment pinVersion immediately so old PIN & proof tokens stop working immediately
    const [updated] = await tx
      .update(hotelStaySessions)
      .set({
        pinHash: null,
        pinVersion: sql`${hotelStaySessions.pinVersion} + 1`,
        pinStatus: "reset_requested",
        pinResetRequestedAt: sql`clock_timestamp()`,
        pinFailedAttempts: 0,
        pinLockoutLevel: 0,
        pinLockedUntil: null,
        lastPinActionAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStaySessions.id, stay.id))
      .returning();

    await recordHotelStayLog(tx, {
      restaurantId: params.restaurantId,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: "room_pin_reset_requested",
      metadata: {
        newPinVersion: updated.pinVersion,
      },
    });

    return {
      ok: true as const,
      status: 200,
      stayId: stay.id,
      roomId: stay.roomId,
      pinStatus: updated.pinStatus,
      message:
        "Your Room PIN reset request has been submitted. Please ask the hotel to send you a secure reset link through Bitebend Messaging.",
    };
  });
}

// ── 6. Dashboard: Send PIN Reset Link EXCLUSIVELY via Linked Messaging Account ─
export async function sendPinResetLinkFromDashboard(params: {
  restaurantId: number;
  stayId: number;
  actorUserId: number;
  forbiddenOverrideAccountId?: unknown;
  req?: Request;
}) {
  if (
    params.forbiddenOverrideAccountId !== undefined &&
    params.forbiddenOverrideAccountId !== null &&
    params.forbiddenOverrideAccountId !== ""
  ) {
    return {
      ok: false as const,
      status: 403,
      code: "CANNOT_OVERRIDE_MESSAGING_ACCOUNT",
      error: "Reset links can only be delivered to the guest's already-linked Bitebend Messaging account.",
    };
  }

  const rawResetToken = generateOpaqueInviteToken();
  const tokenHash = sha256Hex(rawResetToken);
  const expiresAt = new Date(Date.now() + HOTEL_RESET_INVITE_TTL_MS);

  const prepOutcome = await withBoundedSecurityTx(async (tx) => {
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
      return { ok: false as const, status: 404, code: "STAY_NOT_FOUND", error: "Stay not found." };
    }
    if (stay.status !== "active") {
      return { ok: false as const, status: 409, code: "STAY_CHECKED_OUT", error: "Cannot send PIN reset for a checked-out stay." };
    }
    if (!stay.linkedChatAccountId) {
      return {
        ok: false as const,
        status: 409,
        code: "NO_LINKED_MESSAGING_ACCOUNT",
        error: "This guest has not linked a Bitebend Messaging account yet. Send an Activation Link via WhatsApp first.",
      };
    }

    const [rest] = await tx
      .select({ name: restaurants.name, slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, params.restaurantId))
      .limit(1);

    // Revoke any previous open reset invitations for this stay
    await tx
      .update(hotelStayInvitations)
      .set({
        status: "revoked",
        revokedByUserId: params.actorUserId,
        revokedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(hotelStayInvitations.staySessionId, stay.id),
          eq(hotelStayInvitations.invitationType, "reset"),
          inArray(hotelStayInvitations.status, ["pending", "sent"]),
        ),
      );

    // Bump pinVersion & clear pinHash immediately so old PIN is revoked before reset link is delivered
    const [updatedStay] = await tx
      .update(hotelStaySessions)
      .set({
        pinHash: null,
        pinVersion: sql`${hotelStaySessions.pinVersion} + 1`,
        pinStatus: "reset_pending",
        pinFailedAttempts: 0,
        pinLockoutLevel: 0,
        pinLockedUntil: null,
        lastPinActionAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStaySessions.id, stay.id))
      .returning();

    const [inserted] = await tx
      .insert(hotelStayInvitations)
      .values({
        restaurantId: params.restaurantId,
        staySessionId: stay.id,
        roomId: stay.roomId,
        invitationType: "reset",
        tokenHash,
        customerPhone: stay.customerPhone,
        intendedChatAccountId: stay.linkedChatAccountId,
        expectedPinVersion: updatedStay.pinVersion,
        status: "pending",
        deliveryChannel: "bitebend_messaging",
        createdByUserId: params.actorUserId,
        expiresAt,
      })
      .returning();

    return {
      ok: true as const,
      inviteId: inserted.id,
      stay: updatedStay,
      hotelName: rest?.name ?? "Hotel",
      hotelSlug: rest?.slug ?? null,
    };
  });

  if (!prepOutcome.ok) return prepOutcome;

  const { stay, inviteId, hotelName, hotelSlug } = prepOutcome;
  const chatBase = resolveChatPublicBaseUrl(params.req);
  const resetUrl = `${chatBase}/hotel-reset?token=${encodeURIComponent(rawResetToken)}`;

  // Dispatch directly into guest's official hotel thread in Bitebend Messaging via HMAC S2S
  const chatRes = await callChatApiHotelInternal<{
    ok?: boolean;
    conversationId?: string;
    messageId?: string;
    code?: string;
    error?: string;
  }>("/api/internal/hotel-chat/send-reset-link", {
    restaurantId: params.restaurantId,
    staySessionId: stay.id,
    roomId: stay.roomId,
    roomNumber: stay.roomNumberSnapshot,
    floorName: stay.floorNameSnapshot,
    hotelName,
    hotelSlug,
    guestAccountId: stay.linkedChatAccountId!,
    pinVersion: stay.pinVersion,
    invitationId: inviteId,
    rawResetToken,
    resetUrl,
    expiresAt: expiresAt.toISOString(),
  });

  if (!chatRes.ok || !chatRes.data.ok) {
    // Roll back pending invite cleanly so we never falsely claim delivery
    await withBoundedSecurityTx(async (tx) => {
      await tx
        .update(hotelStayInvitations)
        .set({
          status: "revoked",
          revokedByUserId: params.actorUserId,
          revokedAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(hotelStayInvitations.id, inviteId));

      await recordHotelStayLog(tx, {
        restaurantId: params.restaurantId,
        staySessionId: stay.id,
        roomId: stay.roomId,
        action: "room_pin_reset_delivery_failed",
        actorUserId: params.actorUserId,
        metadata: {
          invitationId: inviteId,
          chatStatus: chatRes.status,
          code: chatRes.data.code ?? "CHAT_DELIVERY_FAILED",
        },
      });
    });

    return {
      ok: false as const,
      status: 503,
      code: chatRes.data.code ?? "CHAT_API_DELIVERY_FAILED",
      error: chatRes.data.error ?? "Failed to deliver PIN reset link via Bitebend Messaging.",
    };
  }

  await withBoundedSecurityTx(async (tx) => {
    await tx
      .update(hotelStayInvitations)
      .set({
        status: "sent",
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStayInvitations.id, inviteId));

    await tx
      .update(hotelStaySessions)
      .set({
        pinStatus: "reset_link_sent",
        lastPinActionAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStaySessions.id, stay.id));

    await recordHotelStayLog(tx, {
      restaurantId: params.restaurantId,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: "room_pin_reset_link_sent",
      actorUserId: params.actorUserId,
      metadata: {
        invitationId: inviteId,
        conversationId: chatRes.data.conversationId ?? null,
        expiresAt: expiresAt.toISOString(),
      },
    });
  });

  return {
    ok: true as const,
    status: 200,
    inviteId,
    stayId: stay.id,
    deliveryChannel: "bitebend_messaging" as const,
    pinStatus: "reset_link_sent" as const,
    conversationId: chatRes.data.conversationId ?? null,
    expiresAt: expiresAt.toISOString(),
  };
}

// ── 7. S2S: Inspect & Complete Reset in Bitebend Messaging ────────────────────
export async function inspectResetToken(params: {
  rawToken: string;
  chatAccountId: string;
}) {
  const tokenHash = sha256Hex(params.rawToken);
  const rows = await db
    .select({
      inviteId: hotelStayInvitations.id,
      invitationType: hotelStayInvitations.invitationType,
      status: hotelStayInvitations.status,
      expiresAt: hotelStayInvitations.expiresAt,
      consumedAt: hotelStayInvitations.consumedAt,
      revokedAt: hotelStayInvitations.revokedAt,
      inviteRoomId: hotelStayInvitations.roomId,
      intendedChatAccountId: hotelStayInvitations.intendedChatAccountId,
      expectedPinVersion: hotelStayInvitations.expectedPinVersion,
      restaurantId: hotelStaySessions.restaurantId,
      staySessionId: hotelStaySessions.id,
      stayRoomId: hotelStaySessions.roomId,
      roomNumber: hotelStaySessions.roomNumberSnapshot,
      floorName: hotelStaySessions.floorNameSnapshot,
      stayStatus: hotelStaySessions.status,
      pinStatus: hotelStaySessions.pinStatus,
      pinVersion: hotelStaySessions.pinVersion,
      linkedChatAccountId: hotelStaySessions.linkedChatAccountId,
      hotelName: restaurants.name,
      hotelSlug: restaurants.slug,
      expiredNow: sql<boolean>`${hotelStayInvitations.expiresAt} <= clock_timestamp()`,
    })
    .from(hotelStayInvitations)
    .innerJoin(hotelStaySessions, eq(hotelStaySessions.id, hotelStayInvitations.staySessionId))
    .innerJoin(restaurants, eq(restaurants.id, hotelStaySessions.restaurantId))
    .where(eq(hotelStayInvitations.tokenHash, tokenHash))
    .limit(1);

  const row = rows[0];
  if (!row || row.invitationType !== "reset") {
    return { valid: false as const, status: 404, code: "RESET_TOKEN_INVALID", error: "Reset link is invalid." };
  }
  if (row.revokedAt || row.status === "revoked") {
    return { valid: false as const, status: 410, code: "RESET_TOKEN_REVOKED", error: "This reset link has been revoked." };
  }
  if (row.consumedAt || row.status === "consumed") {
    return { valid: false as const, status: 409, code: "RESET_TOKEN_ALREADY_USED", error: "This reset link has already been used." };
  }
  if (row.expiredNow || row.status === "expired") {
    return { valid: false as const, status: 410, code: "RESET_TOKEN_EXPIRED", error: "This reset link has expired. Please ask the hotel to send a new reset link." };
  }
  if (row.stayStatus !== "active") {
    return { valid: false as const, status: 409, code: "STAY_CHECKED_OUT", error: "This hotel stay has already checked out." };
  }
  if (row.stayRoomId !== row.inviteRoomId) {
    return { valid: false as const, status: 409, code: "RESET_ROOM_MISMATCH", error: "Room assignment changed; please ask the hotel for a new reset link." };
  }
  if (
    !row.linkedChatAccountId ||
    row.linkedChatAccountId !== params.chatAccountId ||
    (row.intendedChatAccountId && row.intendedChatAccountId !== params.chatAccountId)
  ) {
    return {
      valid: false as const,
      status: 403,
      code: "CHAT_ACCOUNT_MISMATCH",
      error: "This PIN reset link belongs to a different Bitebend Messaging account.",
    };
  }
  if (row.expectedPinVersion !== null && row.expectedPinVersion !== row.pinVersion) {
    return {
      valid: false as const,
      status: 409,
      code: "RESET_TOKEN_SUPERSEDED",
      error: "This reset link has been superseded by a newer security action.",
    };
  }

  return {
    valid: true as const,
    status: 200,
    inviteId: row.inviteId,
    restaurantId: row.restaurantId,
    hotelName: row.hotelName,
    hotelSlug: row.hotelSlug,
    staySessionId: row.staySessionId,
    roomId: row.stayRoomId,
    roomNumber: row.roomNumber,
    floorName: row.floorName,
    pinStatus: row.pinStatus,
    pinVersion: row.pinVersion,
    expiresAt: row.expiresAt.toISOString(),
  };
}

export async function completePinResetFromMessaging(params: {
  rawToken: string;
  chatAccountId: string;
  pin: string;
  confirmPin: string;
}) {
  if (!isValidHotelGuestPinFormat(params.pin) || params.pin !== params.confirmPin) {
    return {
      ok: false as const,
      status: 400,
      code: "INVALID_PIN_FORMAT",
      error: "New Room PIN must be 4 digits and both entries must match.",
    };
  }

  const tokenHash = sha256Hex(params.rawToken);

  return withBoundedSecurityTx(async (tx) => {
    const [invite] = await tx
      .select({
        id: hotelStayInvitations.id,
        restaurantId: hotelStayInvitations.restaurantId,
        staySessionId: hotelStayInvitations.staySessionId,
        roomId: hotelStayInvitations.roomId,
        invitationType: hotelStayInvitations.invitationType,
        intendedChatAccountId: hotelStayInvitations.intendedChatAccountId,
        expectedPinVersion: hotelStayInvitations.expectedPinVersion,
        status: hotelStayInvitations.status,
        consumedAt: hotelStayInvitations.consumedAt,
        revokedAt: hotelStayInvitations.revokedAt,
        expiredNow: sql<boolean>`${hotelStayInvitations.expiresAt} <= clock_timestamp()`,
      })
      .from(hotelStayInvitations)
      .where(eq(hotelStayInvitations.tokenHash, tokenHash))
      .for("update");

    if (!invite || invite.invitationType !== "reset") {
      return { ok: false as const, status: 404, code: "RESET_TOKEN_INVALID", error: "Reset link is invalid." };
    }
    if (invite.revokedAt || invite.status === "revoked") {
      return { ok: false as const, status: 410, code: "RESET_TOKEN_REVOKED", error: "Reset link has been revoked." };
    }
    if (invite.consumedAt || invite.status === "consumed") {
      return { ok: false as const, status: 409, code: "RESET_TOKEN_ALREADY_USED", error: "Reset link was already used." };
    }
    if (invite.expiredNow || invite.status === "expired") {
      await tx
        .update(hotelStayInvitations)
        .set({ status: "expired", updatedAt: sql`clock_timestamp()` })
        .where(eq(hotelStayInvitations.id, invite.id));
      await tx
        .update(hotelStaySessions)
        .set({ pinStatus: "reset_link_expired", updatedAt: sql`clock_timestamp()` })
        .where(eq(hotelStaySessions.id, invite.staySessionId));
      return { ok: false as const, status: 410, code: "RESET_TOKEN_EXPIRED", error: "Reset link has expired." };
    }

    const [stay] = await tx
      .select()
      .from(hotelStaySessions)
      .where(
        and(
          eq(hotelStaySessions.id, invite.staySessionId),
          eq(hotelStaySessions.restaurantId, invite.restaurantId),
        ),
      )
      .for("update");

    if (!stay) {
      return { ok: false as const, status: 404, code: "STAY_NOT_FOUND", error: "Stay not found." };
    }
    if (stay.status !== "active") {
      return { ok: false as const, status: 409, code: "STAY_CHECKED_OUT", error: "Stay has already checked out." };
    }
    if (stay.roomId !== invite.roomId) {
      return { ok: false as const, status: 409, code: "RESET_ROOM_MISMATCH", error: "Room assignment changed." };
    }
    if (
      !stay.linkedChatAccountId ||
      stay.linkedChatAccountId !== params.chatAccountId ||
      (invite.intendedChatAccountId && invite.intendedChatAccountId !== params.chatAccountId)
    ) {
      return { ok: false as const, status: 403, code: "CHAT_ACCOUNT_MISMATCH", error: "Account mismatch." };
    }
    if (invite.expectedPinVersion !== null && invite.expectedPinVersion !== stay.pinVersion) {
      return { ok: false as const, status: 409, code: "RESET_TOKEN_SUPERSEDED", error: "Reset link superseded." };
    }

    const { pinHash, pepperVersion } = await hashHotelGuestPin({
      restaurantId: stay.restaurantId,
      staySessionId: stay.id,
      pin: params.pin,
    });

    const [consumed] = await tx
      .update(hotelStayInvitations)
      .set({
        status: "consumed",
        claimedByChatAccountId: params.chatAccountId,
        consumedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(hotelStayInvitations.id, invite.id),
          inArray(hotelStayInvitations.status, ["pending", "sent"]),
          sql`${hotelStayInvitations.consumedAt} IS NULL`,
          sql`${hotelStayInvitations.revokedAt} IS NULL`,
        ),
      )
      .returning({ id: hotelStayInvitations.id });

    if (!consumed) {
      return { ok: false as const, status: 409, code: "RESET_TOKEN_ALREADY_USED", error: "Reset link already used." };
    }

    const [updatedStay] = await tx
      .update(hotelStaySessions)
      .set({
        pinHash,
        pinPepperVersion: pepperVersion,
        pinVersion: sql`${hotelStaySessions.pinVersion} + 1`,
        pinStatus: "linked",
        pinSetAt: sql`clock_timestamp()`,
        pinResetCompletedAt: sql`clock_timestamp()`,
        pinFailedAttempts: 0,
        pinLockoutLevel: 0,
        pinLockedUntil: null,
        pinLastFailedAt: null,
        lastPinActionAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStaySessions.id, stay.id))
      .returning();

    const [rest] = await tx
      .select({ name: restaurants.name, slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, stay.restaurantId))
      .limit(1);

    await recordHotelStayLog(tx, {
      restaurantId: stay.restaurantId,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: "room_pin_reset_completed",
      metadata: {
        invitationId: invite.id,
        chatAccountId: params.chatAccountId,
        pinVersion: updatedStay.pinVersion,
      },
    });

    return {
      ok: true as const,
      status: 200,
      restaurantId: stay.restaurantId,
      hotelName: rest?.name ?? "Hotel",
      hotelSlug: rest?.slug ?? null,
      staySessionId: stay.id,
      roomId: stay.roomId,
      roomNumber: stay.roomNumberSnapshot,
      floorName: stay.floorNameSnapshot,
      guestAccountId: params.chatAccountId,
      pinStatus: updatedStay.pinStatus,
      pinVersion: updatedStay.pinVersion,
      stayStatus: updatedStay.status,
    };
  });
}

// ── 8. S2S: Guest Change PIN Inside Official Hotel Messaging Thread ───────────
export async function changePinFromMessaging(params: {
  restaurantId: number;
  staySessionId: number;
  chatAccountId: string;
  currentPin: string;
  newPin: string;
  confirmPin: string;
}) {
  if (
    !isValidHotelGuestPinFormat(params.currentPin) ||
    !isValidHotelGuestPinFormat(params.newPin) ||
    params.newPin !== params.confirmPin
  ) {
    return {
      ok: false as const,
      status: 400,
      code: "INVALID_PIN_FORMAT",
      error: "Current PIN and matching 4-digit new PIN are required.",
    };
  }
  if (params.currentPin === params.newPin) {
    return {
      ok: false as const,
      status: 400,
      code: "PIN_UNCHANGED",
      error: "New Room PIN must be different from your current PIN.",
    };
  }

  return withBoundedSecurityTx(async (tx) => {
    const [stay] = await tx
      .select({
        id: hotelStaySessions.id,
        restaurantId: hotelStaySessions.restaurantId,
        roomId: hotelStaySessions.roomId,
        roomNumberSnapshot: hotelStaySessions.roomNumberSnapshot,
        floorNameSnapshot: hotelStaySessions.floorNameSnapshot,
        status: hotelStaySessions.status,
        pinStatus: hotelStaySessions.pinStatus,
        pinHash: hotelStaySessions.pinHash,
        pinPepperVersion: hotelStaySessions.pinPepperVersion,
        pinVersion: hotelStaySessions.pinVersion,
        pinFailedAttempts: hotelStaySessions.pinFailedAttempts,
        pinLockoutLevel: hotelStaySessions.pinLockoutLevel,
        pinLockedUntil: hotelStaySessions.pinLockedUntil,
        linkedChatAccountId: hotelStaySessions.linkedChatAccountId,
        lockedSecondsRemaining: sql<number>`GREATEST(0, CEIL(EXTRACT(EPOCH FROM (${hotelStaySessions.pinLockedUntil} - clock_timestamp()))))::int`,
      })
      .from(hotelStaySessions)
      .where(
        and(
          eq(hotelStaySessions.id, params.staySessionId),
          eq(hotelStaySessions.restaurantId, params.restaurantId),
        ),
      )
      .for("update");

    if (!stay) {
      return { ok: false as const, status: 404, code: "STAY_NOT_FOUND", error: "Stay not found." };
    }
    if (stay.status !== "active") {
      return { ok: false as const, status: 409, code: "STAY_CHECKED_OUT", error: "This stay has already checked out." };
    }
    if (stay.linkedChatAccountId !== params.chatAccountId) {
      return { ok: false as const, status: 403, code: "CHAT_ACCOUNT_MISMATCH", error: "Unauthorized Messaging account for this stay." };
    }
    if (stay.pinStatus !== "linked" || !stay.pinHash) {
      return { ok: false as const, status: 409, code: "PIN_NOT_ACTIVE", error: "Room PIN is not currently active. Request or complete a PIN reset first." };
    }
    if (Number(stay.lockedSecondsRemaining) > 0) {
      return {
        ok: false as const,
        status: 429,
        code: "PIN_LOCKED",
        error: `Too many incorrect attempts. Try again in ${Math.ceil(Number(stay.lockedSecondsRemaining) / 60)} minute(s).`,
        retryAfterSeconds: Number(stay.lockedSecondsRemaining),
      };
    }

    const validCurrent = await verifyHotelGuestPinHash({
      restaurantId: stay.restaurantId,
      staySessionId: stay.id,
      pin: params.currentPin,
      storedHash: stay.pinHash,
      storedPepperVersion: stay.pinPepperVersion,
    });

    if (!validCurrent) {
      const nextFailed = stay.pinFailedAttempts + 1;
      const shouldLock = nextFailed >= HOTEL_PIN_MAX_FAILED_ATTEMPTS;
      const nextLockLevel = shouldLock ? stay.pinLockoutLevel + 1 : stay.pinLockoutLevel;
      const lockMinutes = shouldLock ? computeProgressiveLockoutMinutes(nextLockLevel) : 0;

      await tx
        .update(hotelStaySessions)
        .set({
          pinFailedAttempts: shouldLock ? 0 : nextFailed,
          pinLockoutLevel: nextLockLevel,
          pinLockedUntil: shouldLock
            ? sql`clock_timestamp() + (${lockMinutes} * interval '1 minute')`
            : null,
          pinLastFailedAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(hotelStaySessions.id, stay.id));

      return {
        ok: false as const,
        status: shouldLock ? 429 : 401,
        code: shouldLock ? "PIN_LOCKED" : "INVALID_PIN",
        error: shouldLock
          ? `Too many wrong PIN attempts. Locked for ${lockMinutes} minute(s).`
          : "Current Room PIN is incorrect.",
        attemptsRemaining: shouldLock ? 0 : Math.max(0, HOTEL_PIN_MAX_FAILED_ATTEMPTS - nextFailed),
      };
    }

    const { pinHash, pepperVersion } = await hashHotelGuestPin({
      restaurantId: stay.restaurantId,
      staySessionId: stay.id,
      pin: params.newPin,
    });

    const [updated] = await tx
      .update(hotelStaySessions)
      .set({
        pinHash,
        pinPepperVersion: pepperVersion,
        pinVersion: sql`${hotelStaySessions.pinVersion} + 1`,
        pinSetAt: sql`clock_timestamp()`,
        pinFailedAttempts: 0,
        pinLockoutLevel: 0,
        pinLockedUntil: null,
        pinLastFailedAt: null,
        lastPinActionAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStaySessions.id, stay.id))
      .returning();

    const [rest] = await tx
      .select({ name: restaurants.name, slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, stay.restaurantId))
      .limit(1);

    await recordHotelStayLog(tx, {
      restaurantId: stay.restaurantId,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: "room_pin_changed",
      metadata: {
        chatAccountId: params.chatAccountId,
        pinVersion: updated.pinVersion,
      },
    });

    return {
      ok: true as const,
      status: 200,
      restaurantId: stay.restaurantId,
      hotelName: rest?.name ?? "Hotel",
      hotelSlug: rest?.slug ?? null,
      staySessionId: stay.id,
      roomId: stay.roomId,
      roomNumber: stay.roomNumberSnapshot,
      floorName: stay.floorNameSnapshot,
      guestAccountId: params.chatAccountId,
      pinStatus: updated.pinStatus,
      pinVersion: updated.pinVersion,
      stayStatus: updated.status,
    };
  });
}

// ── 9. Dashboard: Revoke Active Guest PIN ─────────────────────────────────────
export async function revokePinFromDashboard(params: {
  restaurantId: number;
  stayId: number;
  actorUserId: number;
}) {
  const outcome = await withBoundedSecurityTx(async (tx) => {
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
      return { ok: false as const, status: 404, code: "STAY_NOT_FOUND", error: "Stay not found." };
    }
    if (stay.status !== "active") {
      return { ok: false as const, status: 409, code: "STAY_CHECKED_OUT", error: "Stay is already checked out." };
    }

    await tx
      .update(hotelStayInvitations)
      .set({
        status: "revoked",
        revokedByUserId: params.actorUserId,
        revokedAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(hotelStayInvitations.staySessionId, stay.id),
          inArray(hotelStayInvitations.status, ["pending", "sent"]),
        ),
      );

    const [updated] = await tx
      .update(hotelStaySessions)
      .set({
        pinHash: null,
        pinVersion: sql`${hotelStaySessions.pinVersion} + 1`,
        pinStatus: "revoked",
        pinFailedAttempts: 0,
        pinLockoutLevel: 0,
        pinLockedUntil: null,
        lastPinActionAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStaySessions.id, stay.id))
      .returning();

    const [rest] = await tx
      .select({ name: restaurants.name, slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, params.restaurantId))
      .limit(1);

    await recordHotelStayLog(tx, {
      restaurantId: params.restaurantId,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: "room_pin_revoked",
      actorUserId: params.actorUserId,
      metadata: {
        newPinVersion: updated.pinVersion,
      },
    });

    return {
      ok: true as const,
      status: 200,
      stay: updated,
      hotelName: rest?.name ?? "Hotel",
      hotelSlug: rest?.slug ?? null,
    };
  });

  if (outcome.ok && outcome.stay.linkedChatAccountId) {
    void notifyChatStayEventNonBlocking({
      restaurantId: params.restaurantId,
      staySessionId: outcome.stay.id,
      guestAccountId: outcome.stay.linkedChatAccountId,
      hotelName: outcome.hotelName,
      hotelSlug: outcome.hotelSlug,
      roomId: outcome.stay.roomId,
      roomNumber: outcome.stay.roomNumberSnapshot,
      floorName: outcome.stay.floorNameSnapshot,
      pinStatus: outcome.stay.pinStatus,
      pinVersion: outcome.stay.pinVersion,
      stayStatus: outcome.stay.status,
      eventKind: "pin_revoked",
      messageText: `Your Room PIN for Room ${outcome.stay.roomNumberSnapshot} was revoked by hotel staff. Ask reception for a PIN reset link when needed.`,
    });
  }

  return outcome;
}

// ── 10. Menu: Verify Guest Room PIN & Mint Signed Stay Proof Token ───────────
export async function verifyMenuStayPin(params: {
  restaurantId: number;
  roomId?: number | null;
  customerPhone?: string | null;
  pin: string;
}) {
  if (!isValidHotelGuestPinFormat(params.pin)) {
    return {
      ok: false as const,
      status: 400,
      code: "INVALID_PIN_FORMAT",
      error: "Please enter a valid 4-digit Room PIN.",
    };
  }

  const normalizedPhone = params.customerPhone ? normalizePhone(params.customerPhone) : null;

  return withBoundedSecurityTx(async (tx) => {
    let stayIdToLock: number | null = null;
    if (params.roomId && Number.isInteger(params.roomId)) {
      const [found] = await tx
        .select({ id: hotelStaySessions.id })
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.restaurantId, params.restaurantId),
            eq(hotelStaySessions.roomId, params.roomId),
            eq(hotelStaySessions.status, "active"),
          ),
        )
        .limit(1);
      stayIdToLock = found?.id ?? null;
    } else if (normalizedPhone) {
      const [found] = await tx
        .select({ id: hotelStaySessions.id })
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.restaurantId, params.restaurantId),
            eq(hotelStaySessions.customerPhone, normalizedPhone),
            eq(hotelStaySessions.status, "active"),
          ),
        )
        .orderBy(desc(hotelStaySessions.checkedInAt))
        .limit(1);
      stayIdToLock = found?.id ?? null;
    }

    if (!stayIdToLock) {
      return {
        ok: false as const,
        status: 404,
        code: "NO_ACTIVE_STAY",
        error: "No active hotel stay found.",
      };
    }

    const [stay] = await tx
      .select({
        id: hotelStaySessions.id,
        restaurantId: hotelStaySessions.restaurantId,
        roomId: hotelStaySessions.roomId,
        floorId: hotelStaySessions.floorId,
        roomNumberSnapshot: hotelStaySessions.roomNumberSnapshot,
        floorNameSnapshot: hotelStaySessions.floorNameSnapshot,
        customerPhone: hotelStaySessions.customerPhone,
        roomPhoneLock: hotelStaySessions.roomPhoneLock,
        status: hotelStaySessions.status,
        pinStatus: hotelStaySessions.pinStatus,
        pinHash: hotelStaySessions.pinHash,
        pinPepperVersion: hotelStaySessions.pinPepperVersion,
        pinVersion: hotelStaySessions.pinVersion,
        pinFailedAttempts: hotelStaySessions.pinFailedAttempts,
        pinLockoutLevel: hotelStaySessions.pinLockoutLevel,
        lockedSecondsRemaining: sql<number>`GREATEST(0, CEIL(EXTRACT(EPOCH FROM (${hotelStaySessions.pinLockedUntil} - clock_timestamp()))))::int`,
      })
      .from(hotelStaySessions)
      .where(eq(hotelStaySessions.id, stayIdToLock))
      .for("update");

    if (!stay || stay.status !== "active") {
      return { ok: false as const, status: 409, code: "STAY_CHECKED_OUT", error: "Stay is not active." };
    }
    if (stay.roomPhoneLock && normalizedPhone && stay.customerPhone !== normalizedPhone) {
      return {
        ok: false as const,
        status: 403,
        code: "ROOM_LOCKED_PHONE_MISMATCH",
        error: "This room is locked to the checked-in guest phone number.",
      };
    }
    if (PIN_PENDING_RESET_STATUSES.has(stay.pinStatus)) {
      return {
        ok: false as const,
        status: 403,
        code: "ROOM_PIN_RESET_PENDING",
        error: "Your Room PIN reset is currently pending. Please complete your PIN reset in Bitebend Messaging before placing an order.",
      };
    }
    if (stay.pinStatus === "revoked") {
      return {
        ok: false as const,
        status: 403,
        code: "ROOM_PIN_REVOKED",
        error: "Your Room PIN was revoked by hotel staff. Please ask reception for a reset link.",
      };
    }
    if (!stay.pinHash || stay.pinStatus !== "linked") {
      return {
        ok: false as const,
        status: 409,
        code: "ROOM_PIN_NOT_ACTIVATED",
        error: "Room PIN has not been activated yet.",
      };
    }
    if (Number(stay.lockedSecondsRemaining) > 0) {
      return {
        ok: false as const,
        status: 429,
        code: "ROOM_PIN_LOCKED",
        error: `Too many incorrect Room PIN attempts. Try again in ${Math.ceil(Number(stay.lockedSecondsRemaining) / 60)} minute(s).`,
        retryAfterSeconds: Number(stay.lockedSecondsRemaining),
      };
    }

    const valid = await verifyHotelGuestPinHash({
      restaurantId: stay.restaurantId,
      staySessionId: stay.id,
      pin: params.pin,
      storedHash: stay.pinHash,
      storedPepperVersion: stay.pinPepperVersion,
    });

    if (!valid) {
      const nextFailed = stay.pinFailedAttempts + 1;
      const shouldLock = nextFailed >= HOTEL_PIN_MAX_FAILED_ATTEMPTS;
      const nextLockLevel = shouldLock ? stay.pinLockoutLevel + 1 : stay.pinLockoutLevel;
      const lockMinutes = shouldLock ? computeProgressiveLockoutMinutes(nextLockLevel) : 0;

      await tx
        .update(hotelStaySessions)
        .set({
          pinFailedAttempts: shouldLock ? 0 : nextFailed,
          pinLockoutLevel: nextLockLevel,
          pinLockedUntil: shouldLock
            ? sql`clock_timestamp() + (${lockMinutes} * interval '1 minute')`
            : null,
          pinLastFailedAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(hotelStaySessions.id, stay.id));

      return {
        ok: false as const,
        status: shouldLock ? 429 : 401,
        code: shouldLock ? "ROOM_PIN_LOCKED" : "ROOM_PIN_INVALID",
        error: shouldLock
          ? `Too many incorrect Room PIN attempts. Room PIN locked for ${lockMinutes} minute(s).`
          : "Incorrect Room PIN.",
        attemptsRemaining: shouldLock ? 0 : Math.max(0, HOTEL_PIN_MAX_FAILED_ATTEMPTS - nextFailed),
      };
    }

    await tx
      .update(hotelStaySessions)
      .set({
        pinFailedAttempts: 0,
        pinLockoutLevel: 0,
        pinLockedUntil: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(hotelStaySessions.id, stay.id));

    const { token, expiresAt } = signHotelStayPinProofToken({
      restaurantId: stay.restaurantId,
      staySessionId: stay.id,
      pinVersion: stay.pinVersion,
      roomId: stay.roomId,
    });

    return {
      ok: true as const,
      status: 200,
      proofToken: token,
      expiresAt,
      stay: {
        id: stay.id,
        roomId: stay.roomId,
        floorId: stay.floorId,
        roomNumber: stay.roomNumberSnapshot,
        floorName: stay.floorNameSnapshot,
        pinStatus: stay.pinStatus,
        pinVersion: stay.pinVersion,
      },
    };
  });
}

// ── 11. Checkout & Room Reassignment Lifecycle Hooks ──────────────────────────
export async function invalidateStayPinOnCheckoutTx(
  tx: SecurityTx,
  params: {
    restaurantId: number;
    staySessionId: number;
    actorUserId?: number | null;
  },
) {
  await tx
    .update(hotelStayInvitations)
    .set({
      status: "revoked",
      revokedByUserId: params.actorUserId ?? null,
      revokedAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(hotelStayInvitations.staySessionId, params.staySessionId),
        inArray(hotelStayInvitations.status, ["pending", "sent"]),
      ),
    );

  const [updated] = await tx
    .update(hotelStaySessions)
    .set({
      pinStatus: "expired",
      pinHash: null,
      pinVersion: sql`${hotelStaySessions.pinVersion} + 1`,
      pinFailedAttempts: 0,
      pinLockoutLevel: 0,
      pinLockedUntil: null,
      lastPinActionAt: sql`clock_timestamp()`,
    })
    .where(eq(hotelStaySessions.id, params.staySessionId))
    .returning({
      id: hotelStaySessions.id,
      linkedChatAccountId: hotelStaySessions.linkedChatAccountId,
      pinVersion: hotelStaySessions.pinVersion,
      roomId: hotelStaySessions.roomId,
      roomNumberSnapshot: hotelStaySessions.roomNumberSnapshot,
      floorNameSnapshot: hotelStaySessions.floorNameSnapshot,
    });

  return updated ?? null;
}

export async function revokeOpenInvitesOnRoomReassignTx(
  tx: SecurityTx,
  params: {
    staySessionId: number;
    actorUserId?: number | null;
  },
) {
  await tx
    .update(hotelStayInvitations)
    .set({
      status: "revoked",
      revokedByUserId: params.actorUserId ?? null,
      revokedAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(hotelStayInvitations.staySessionId, params.staySessionId),
        inArray(hotelStayInvitations.status, ["pending", "sent"]),
      ),
    );
}
