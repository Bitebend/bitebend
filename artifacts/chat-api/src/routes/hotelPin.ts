import { Router, type Request, type Response } from "express";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { chatDb, messagingHotelStayThreads } from "../db";
import {
  activateHotelPinS2S,
  changeHotelPinS2S,
  completeHotelResetS2S,
  inspectHotelInviteS2S,
  inspectHotelResetS2S,
} from "../lib/hmacClient";
import { upsertOfficialHotelStayThreadAndAppendEvent } from "../lib/hotelChatCrypto";
import {
  type AuthedChatRequest,
  optionalChatAuth,
  requireChatAuth,
} from "../middlewares/chatAuth";
import { notifyAccount } from "../ws";

const router = Router();

router.get("/hotel/invites/preview", optionalChatAuth, async (req: Request, res: Response) => {
  const token = typeof req.query["token"] === "string" ? req.query["token"].trim() : "";
  if (token.length < 16 || token.length > 256) {
    res.status(400).json({ valid: false, code: "INVALID_TOKEN", error: "Invalid activation token." });
    return;
  }
  const chatAuth = (req as Partial<AuthedChatRequest>).chatAuth;
  const result = await inspectHotelInviteS2S(token, chatAuth?.accountId ?? null);
  res.status(result.status).json(result.data);
});

router.post("/hotel/invites/claim-and-activate", requireChatAuth, async (req: Request, res: Response) => {
  const { chatAuth } = req as AuthedChatRequest;
  const schema = z.object({
    token: z.string().min(16).max(256),
    pin: z.string().regex(/^\d{4}$/),
    confirmPin: z.string().regex(/^\d{4}$/),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ ok: false, code: "INVALID_PIN_FORMAT", error: "Enter a matching 4-digit Room PIN twice." });
    return;
  }
  if (parsed.data.pin !== parsed.data.confirmPin) {
    res.status(400).json({ ok: false, code: "PIN_MISMATCH", error: "Both PIN entries must match." });
    return;
  }

  const s2s = await activateHotelPinS2S({
    rawToken: parsed.data.token,
    chatAccountId: chatAuth.accountId,
    pin: parsed.data.pin,
    confirmPin: parsed.data.confirmPin,
  });

  if (!s2s.ok) {
    res.status(s2s.status).json(s2s.data);
    return;
  }

  const d = s2s.data as {
    restaurantId: number;
    hotelName: string;
    hotelSlug?: string | null;
    staySessionId: number;
    roomId: number;
    roomNumber: string;
    floorName?: string | null;
    pinStatus: string;
    pinVersion: number;
    stayStatus: string;
  };

  const { conversationId, serverSeq } = await upsertOfficialHotelStayThreadAndAppendEvent({
    restaurantId: d.restaurantId,
    staySessionId: d.staySessionId,
    roomId: d.roomId,
    roomNumber: d.roomNumber,
    floorName: d.floorName ?? null,
    hotelName: d.hotelName,
    hotelSlug: d.hotelSlug ?? null,
    guestAccountId: chatAuth.accountId,
    pinStatus: d.pinStatus,
    pinVersion: d.pinVersion,
    stayStatus: d.stayStatus,
    payloadJson: {
      kind: "room_pin_activated",
      hotelName: d.hotelName,
      roomNumber: d.roomNumber,
      staySessionId: d.staySessionId,
      pinStatus: d.pinStatus,
      body: `Welcome to ${d.hotelName}! Your Room PIN for Room ${d.roomNumber} is now active. You can change your PIN or complete any reset requests right here in this official hotel thread.`,
    },
  });

  notifyAccount(chatAuth.accountId, { type: "sync_hint", conversationId, serverSeq });

  res.json({
    ok: true,
    conversationId,
    stay: d,
  });
});

router.get("/hotel/resets/preview", requireChatAuth, async (req: Request, res: Response) => {
  const { chatAuth } = req as AuthedChatRequest;
  const token = typeof req.query["token"] === "string" ? req.query["token"].trim() : "";
  if (token.length < 16 || token.length > 256) {
    res.status(400).json({ valid: false, code: "INVALID_TOKEN", error: "Invalid reset token." });
    return;
  }
  const result = await inspectHotelResetS2S(token, chatAuth.accountId);
  res.status(result.status).json(result.data);
});

router.post("/hotel/resets/complete", requireChatAuth, async (req: Request, res: Response) => {
  const { chatAuth } = req as AuthedChatRequest;
  const schema = z.object({
    token: z.string().min(16).max(256),
    pin: z.string().regex(/^\d{4}$/),
    confirmPin: z.string().regex(/^\d{4}$/),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || parsed.data.pin !== parsed.data.confirmPin) {
    res.status(400).json({ ok: false, code: "INVALID_PIN_FORMAT", error: "Enter a matching 4-digit Room PIN twice." });
    return;
  }

  const s2s = await completeHotelResetS2S({
    rawToken: parsed.data.token,
    chatAccountId: chatAuth.accountId,
    pin: parsed.data.pin,
    confirmPin: parsed.data.confirmPin,
  });

  if (!s2s.ok) {
    res.status(s2s.status).json(s2s.data);
    return;
  }

  const d = s2s.data as {
    restaurantId: number;
    hotelName: string;
    hotelSlug?: string | null;
    staySessionId: number;
    roomId: number;
    roomNumber: string;
    floorName?: string | null;
    pinStatus: string;
    pinVersion: number;
    stayStatus: string;
  };

  const { conversationId, serverSeq } = await upsertOfficialHotelStayThreadAndAppendEvent({
    restaurantId: d.restaurantId,
    staySessionId: d.staySessionId,
    roomId: d.roomId,
    roomNumber: d.roomNumber,
    floorName: d.floorName ?? null,
    hotelName: d.hotelName,
    hotelSlug: d.hotelSlug ?? null,
    guestAccountId: chatAuth.accountId,
    pinStatus: d.pinStatus,
    pinVersion: d.pinVersion,
    stayStatus: d.stayStatus,
    payloadJson: {
      kind: "room_pin_reset_completed",
      hotelName: d.hotelName,
      roomNumber: d.roomNumber,
      staySessionId: d.staySessionId,
      pinStatus: d.pinStatus,
      body: `Your Room PIN for Room ${d.roomNumber} has been reset. You can now use your new 4-digit PIN for Room Service and Stay-Linked Dine-in orders.`,
    },
  });

  notifyAccount(chatAuth.accountId, { type: "sync_hint", conversationId, serverSeq });

  res.json({
    ok: true,
    conversationId,
    stay: d,
  });
});

router.post("/hotel/stays/:stayId/pin/change", requireChatAuth, async (req: Request, res: Response) => {
  const { chatAuth } = req as AuthedChatRequest;
  const staySessionId = parseInt(String(req.params["stayId"] ?? ""));
  if (!Number.isInteger(staySessionId) || staySessionId <= 0) {
    res.status(400).json({ ok: false, error: "Invalid stay ID" });
    return;
  }
  const schema = z.object({
    restaurantId: z.number().int().positive(),
    currentPin: z.string().regex(/^\d{4}$/),
    newPin: z.string().regex(/^\d{4}$/),
    confirmPin: z.string().regex(/^\d{4}$/),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || parsed.data.newPin !== parsed.data.confirmPin) {
    res.status(400).json({ ok: false, code: "INVALID_PIN_FORMAT", error: "Current PIN and matching 4-digit new PIN are required." });
    return;
  }

  const s2s = await changeHotelPinS2S({
    restaurantId: parsed.data.restaurantId,
    staySessionId,
    chatAccountId: chatAuth.accountId,
    currentPin: parsed.data.currentPin,
    newPin: parsed.data.newPin,
    confirmPin: parsed.data.confirmPin,
  });

  if (!s2s.ok) {
    res.status(s2s.status).json(s2s.data);
    return;
  }

  const d = s2s.data as {
    restaurantId: number;
    hotelName: string;
    hotelSlug?: string | null;
    staySessionId: number;
    roomId: number;
    roomNumber: string;
    floorName?: string | null;
    pinStatus: string;
    pinVersion: number;
    stayStatus: string;
  };

  const { conversationId, serverSeq } = await upsertOfficialHotelStayThreadAndAppendEvent({
    restaurantId: d.restaurantId,
    staySessionId: d.staySessionId,
    roomId: d.roomId,
    roomNumber: d.roomNumber,
    floorName: d.floorName ?? null,
    hotelName: d.hotelName,
    hotelSlug: d.hotelSlug ?? null,
    guestAccountId: chatAuth.accountId,
    pinStatus: d.pinStatus,
    pinVersion: d.pinVersion,
    stayStatus: d.stayStatus,
    payloadJson: {
      kind: "room_pin_changed",
      hotelName: d.hotelName,
      roomNumber: d.roomNumber,
      staySessionId: d.staySessionId,
      pinStatus: d.pinStatus,
      body: `Your Room PIN for Room ${d.roomNumber} was changed successfully. Previous PIN sessions have been signed out.`,
    },
  });

  notifyAccount(chatAuth.accountId, { type: "sync_hint", conversationId, serverSeq });

  res.json({
    ok: true,
    conversationId,
    stay: d,
  });
});

router.get("/hotel/threads", requireChatAuth, async (req: Request, res: Response) => {
  const { chatAuth } = req as AuthedChatRequest;
  const rows = await chatDb
    .select()
    .from(messagingHotelStayThreads)
    .where(eq(messagingHotelStayThreads.guestAccountId, chatAuth.accountId));

  res.json({
    threads: rows.map((r) => ({
      ...r,
      lastEventAt: r.lastEventAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    })),
  });
});

export default router;
