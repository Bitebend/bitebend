import crypto from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  chatDb,
  messagingAccounts,
  messagingConversationMembers,
  messagingConversations,
  messagingDevices,
  messagingHotelStayThreads,
  messagingMessages,
} from "../db";
import { getChatInternalHmacSecret } from "./securityConfig";

export const SYSTEM_HOTEL_DESK_ACCOUNT_ID = "00000000-0000-4000-8000-000000000003";
export const SYSTEM_HOTEL_DESK_USERNAME = "bitebend.hotel_desk";
export const SYSTEM_HOTEL_DESK_DISPLAY_NAME = "Bitebend Hotel Concierge";
export const SYSTEM_HOTEL_DESK_DEVICE_ID = "00000000-0000-4000-8000-000000000004";
export const SYSTEM_HOTEL_DESK_MATRIX_DEVICE_ID = "SYSTEM_HOTEL_DESK_V1";
export const HOTEL_PIN_EVENT_TYPE = "bb.hotel.pin_event";

const DEV_HOTEL_CHAT_ENC_SECRET = "bitebend-dev-hotel-chat-reset-token-enc-v1";

function deriveResetTokenEncKey(): Buffer {
  const root =
    getChatInternalHmacSecret() ||
    process.env["SESSION_SECRET"]?.trim() ||
    DEV_HOTEL_CHAT_ENC_SECRET;
  return crypto
    .createHmac("sha256", root)
    .update("BB-HOTEL-CHAT-RESET-ENC-V1", "utf8")
    .digest();
}

/**
 * Encrypts a short-lived reset token before storing any reference in chat-api's
 * timeline payload so NO raw reset token is stored in plaintext in PostgreSQL.
 */
export function encryptResetUrlForChatPayload(resetUrl: string): string {
  const iv = crypto.randomBytes(12);
  const key = deriveResetTokenEncKey();
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(resetUrl, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptResetUrlForChatRecipient(sealed: unknown): string | null {
  if (typeof sealed !== "string") return null;
  const parts = sealed.split(".");
  if (parts.length !== 3) return null;
  const [ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) return null;
  try {
    const key = deriveResetTokenEncKey();
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(ivB64, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(tagB64, "base64url"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(dataB64, "base64url")),
      decipher.final(),
    ]);
    return plain.toString("utf8");
  } catch {
    return null;
  }
}

export async function ensureHotelDeskIdentity(): Promise<void> {
  await chatDb
    .insert(messagingAccounts)
    .values({
      id: SYSTEM_HOTEL_DESK_ACCOUNT_ID,
      username: SYSTEM_HOTEL_DESK_USERNAME,
      usernameLower: SYSTEM_HOTEL_DESK_USERNAME,
      displayName: SYSTEM_HOTEL_DESK_DISPLAY_NAME,
      loginPhoneHmac: null,
      identityStatus: "active",
      accountType: "system_security",
    })
    .onConflictDoNothing({ target: messagingAccounts.id });

  await chatDb
    .insert(messagingDevices)
    .values({
      id: SYSTEM_HOTEL_DESK_DEVICE_ID,
      accountId: SYSTEM_HOTEL_DESK_ACCOUNT_ID,
      deviceLabel: "Bitebend Hotel Concierge Service",
      matrixDeviceId: SYSTEM_HOTEL_DESK_MATRIX_DEVICE_ID,
      identityKeyEd25519: "system_hotel_desk_ed25519",
      identityKeyCurve25519: "system_hotel_desk_no_e2ee",
      deviceKeysJson: { system: true, purpose: "hotel_guest_pin_official_chat" },
      status: "active",
    })
    .onConflictDoNothing({ target: messagingDevices.id });
}

export function getHotelStayConversationKey(
  restaurantId: number,
  staySessionId: number,
  guestAccountId: string,
): string {
  return `hotel_stay:${restaurantId}:${staySessionId}:${guestAccountId.toLowerCase()}`;
}

export async function upsertOfficialHotelStayThreadAndAppendEvent(params: {
  restaurantId: number;
  staySessionId: number;
  roomId: number;
  roomNumber: string;
  floorName?: string | null;
  hotelName: string;
  hotelSlug?: string | null;
  guestAccountId: string;
  pinStatus: string;
  pinVersion: number;
  stayStatus: string;
  clientMsgId?: string;
  payloadJson: Record<string, unknown>;
}): Promise<{ conversationId: string; messageId: string; serverSeq: number }> {
  await ensureHotelDeskIdentity();

  const pairKey = getHotelStayConversationKey(
    params.restaurantId,
    params.staySessionId,
    params.guestAccountId,
  );
  const title = `${params.hotelName} · Room ${params.roomNumber}`;
  const msgClientId = params.clientMsgId ?? crypto.randomUUID();

  return chatDb.transaction(async (tx) => {
    const [existingConv] = await tx
      .select()
      .from(messagingConversations)
      .where(eq(messagingConversations.directPairKey, pairKey))
      .limit(1);

    let convId = existingConv?.id;
    if (!convId) {
      const [inserted] = await tx
        .insert(messagingConversations)
        .values({
          kind: "hotel_stay_official",
          title,
          directPairKey: pairKey,
          createdByAccountId: SYSTEM_HOTEL_DESK_ACCOUNT_ID,
        })
        .onConflictDoNothing({ target: messagingConversations.directPairKey })
        .returning({ id: messagingConversations.id });

      if (inserted) {
        convId = inserted.id;
      } else {
        const [raceConv] = await tx
          .select({ id: messagingConversations.id })
          .from(messagingConversations)
          .where(eq(messagingConversations.directPairKey, pairKey))
          .limit(1);
        convId = raceConv!.id;
      }
    } else if (existingConv.title !== title) {
      await tx
        .update(messagingConversations)
        .set({ title })
        .where(eq(messagingConversations.id, convId));
    }

    await tx
      .insert(messagingConversationMembers)
      .values([
        { conversationId: convId, accountId: SYSTEM_HOTEL_DESK_ACCOUNT_ID, role: "owner" },
        { conversationId: convId, accountId: params.guestAccountId, role: "member" },
      ])
      .onConflictDoNothing();

    // Lock conversation to obtain monotonic serverSeq
    const [lockedConv] = await tx
      .select({ nextSeq: messagingConversations.nextSeq })
      .from(messagingConversations)
      .where(eq(messagingConversations.id, convId))
      .for("update");

    const nextSeq = Number(lockedConv?.nextSeq ?? 0) + 1;
    await tx
      .update(messagingConversations)
      .set({ nextSeq })
      .where(eq(messagingConversations.id, convId));

    const [insertedMsg] = await tx
      .insert(messagingMessages)
      .values({
        conversationId: convId,
        senderAccountId: SYSTEM_HOTEL_DESK_ACCOUNT_ID,
        senderDeviceId: SYSTEM_HOTEL_DESK_DEVICE_ID,
        clientMsgId: msgClientId,
        serverSeq: nextSeq,
        eventType: HOTEL_PIN_EVENT_TYPE,
        keyEpoch: 1,
        payloadJson: params.payloadJson,
        attachmentIdsJson: [],
      })
      .returning({
        id: messagingMessages.id,
        serverSeq: messagingMessages.serverSeq,
      });

    await tx
      .insert(messagingHotelStayThreads)
      .values({
        conversationId: convId,
        restaurantId: params.restaurantId,
        staySessionId: params.staySessionId,
        roomId: params.roomId,
        roomNumber: params.roomNumber,
        floorName: params.floorName ?? null,
        hotelName: params.hotelName,
        hotelSlug: params.hotelSlug ?? null,
        guestAccountId: params.guestAccountId,
        pinStatus: params.pinStatus,
        pinVersion: params.pinVersion,
        stayStatus: params.stayStatus,
        lastEventAt: sql`clock_timestamp()`,
        updatedAt: sql`clock_timestamp()`,
      })
      .onConflictDoUpdate({
        target: [messagingHotelStayThreads.restaurantId, messagingHotelStayThreads.staySessionId],
        set: {
          roomId: params.roomId,
          roomNumber: params.roomNumber,
          floorName: params.floorName ?? null,
          hotelName: params.hotelName,
          hotelSlug: params.hotelSlug ?? null,
          pinStatus: params.pinStatus,
          pinVersion: params.pinVersion,
          stayStatus: params.stayStatus,
          lastEventAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        },
      });

    return {
      conversationId: convId,
      messageId: insertedMsg.id,
      serverSeq: Number(insertedMsg.serverSeq),
    };
  });
}

export async function verifyGuestThreadAccess(conversationId: string, accountId: string) {
  const [thread] = await chatDb
    .select()
    .from(messagingHotelStayThreads)
    .where(
      and(
        eq(messagingHotelStayThreads.conversationId, conversationId),
        eq(messagingHotelStayThreads.guestAccountId, accountId),
      ),
    )
    .limit(1);
  return thread ?? null;
}
