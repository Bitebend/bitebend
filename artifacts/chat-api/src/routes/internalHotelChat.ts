import { Router, type Request, type Response } from "express";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { chatDb, messagingAccounts } from "../db";
import {
  encryptResetUrlForChatPayload,
  upsertOfficialHotelStayThreadAndAppendEvent,
} from "../lib/hotelChatCrypto";
import { requireInternalS2SHmac } from "../middlewares/internalAuth";
import { notifyAccount } from "../ws";

const router = Router();
router.use(requireInternalS2SHmac);

const sendResetSchema = z.object({
  restaurantId: z.number().int().positive(),
  staySessionId: z.number().int().positive(),
  roomId: z.number().int().positive(),
  roomNumber: z.string().trim().min(1).max(40),
  floorName: z.string().trim().max(80).nullable().optional(),
  hotelName: z.string().trim().min(1).max(160),
  hotelSlug: z.string().trim().max(120).nullable().optional(),
  guestAccountId: z.string().uuid(),
  pinVersion: z.number().int().positive(),
  invitationId: z.number().int().positive(),
  rawResetToken: z.string().min(16).max(256),
  resetUrl: z.string().min(8).max(512),
  expiresAt: z.string().datetime(),
});

const notifyStayEventSchema = z.object({
  restaurantId: z.number().int().positive(),
  staySessionId: z.number().int().positive(),
  guestAccountId: z.string().uuid(),
  hotelName: z.string().trim().min(1).max(160),
  hotelSlug: z.string().trim().max(120).nullable().optional(),
  roomId: z.number().int().positive(),
  roomNumber: z.string().trim().min(1).max(40),
  floorName: z.string().trim().max(80).nullable().optional(),
  pinStatus: z.string().trim().min(1).max(40),
  pinVersion: z.number().int().positive(),
  stayStatus: z.string().trim().min(1).max(40),
  eventKind: z.enum(["pin_revoked", "room_reassigned", "checked_out", "reset_revoked"]),
  messageText: z.string().trim().min(1).max(500),
});

router.post("/send-reset-link", async (req: Request, res: Response) => {
  const parsed = sendResetSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ ok: false, code: "INVALID_PAYLOAD", error: "Invalid reset link delivery payload." });
    return;
  }
  const input = parsed.data;

  const [recipient] = await chatDb
    .select({
      id: messagingAccounts.id,
      accountType: messagingAccounts.accountType,
      identityStatus: messagingAccounts.identityStatus,
    })
    .from(messagingAccounts)
    .where(
      and(
        eq(messagingAccounts.id, input.guestAccountId),
        eq(messagingAccounts.accountType, "user"),
        eq(messagingAccounts.identityStatus, "active"),
      ),
    )
    .limit(1);

  if (!recipient) {
    res.status(404).json({
      ok: false,
      code: "LINKED_CHAT_ACCOUNT_NOT_FOUND",
      error: "Linked Bitebend Messaging account is no longer active.",
    });
    return;
  }

  const sealedResetUrl = encryptResetUrlForChatPayload(input.resetUrl);
  const { conversationId, messageId, serverSeq } =
    await upsertOfficialHotelStayThreadAndAppendEvent({
      restaurantId: input.restaurantId,
      staySessionId: input.staySessionId,
      roomId: input.roomId,
      roomNumber: input.roomNumber,
      floorName: input.floorName ?? null,
      hotelName: input.hotelName,
      hotelSlug: input.hotelSlug ?? null,
      guestAccountId: input.guestAccountId,
      pinStatus: "reset_link_sent",
      pinVersion: input.pinVersion,
      stayStatus: "active",
      payloadJson: {
        kind: "hotel_pin_reset_link",
        hotelName: input.hotelName,
        roomNumber: input.roomNumber,
        staySessionId: input.staySessionId,
        invitationId: input.invitationId,
        expiresAt: input.expiresAt,
        sealedResetUrl,
        body: `Your secure Room PIN reset link for ${input.hotelName} (Room ${input.roomNumber}) is ready. Open this link before it expires to set a new 4-digit PIN.`,
      },
    });

  notifyAccount(input.guestAccountId, { type: "sync_hint", conversationId, serverSeq });

  res.json({
    ok: true,
    conversationId,
    messageId,
    serverSeq,
  });
});

router.post("/notify-stay-event", async (req: Request, res: Response) => {
  const parsed = notifyStayEventSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ ok: false, code: "INVALID_PAYLOAD" });
    return;
  }
  const input = parsed.data;

  const [recipient] = await chatDb
    .select({ id: messagingAccounts.id })
    .from(messagingAccounts)
    .where(eq(messagingAccounts.id, input.guestAccountId))
    .limit(1);

  if (!recipient) {
    res.status(404).json({ ok: false, code: "RECIPIENT_NOT_FOUND" });
    return;
  }

  const { conversationId, messageId, serverSeq } =
    await upsertOfficialHotelStayThreadAndAppendEvent({
      restaurantId: input.restaurantId,
      staySessionId: input.staySessionId,
      roomId: input.roomId,
      roomNumber: input.roomNumber,
      floorName: input.floorName ?? null,
      hotelName: input.hotelName,
      hotelSlug: input.hotelSlug ?? null,
      guestAccountId: input.guestAccountId,
      pinStatus: input.pinStatus,
      pinVersion: input.pinVersion,
      stayStatus: input.stayStatus,
      payloadJson: {
        kind: input.eventKind,
        hotelName: input.hotelName,
        roomNumber: input.roomNumber,
        staySessionId: input.staySessionId,
        pinStatus: input.pinStatus,
        stayStatus: input.stayStatus,
        body: input.messageText,
      },
    });

  notifyAccount(input.guestAccountId, { type: "sync_hint", conversationId, serverSeq });
  res.json({ ok: true, conversationId, messageId, serverSeq });
});

export default router;
