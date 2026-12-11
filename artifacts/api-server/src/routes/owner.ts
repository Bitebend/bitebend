import { Router } from "express";
import { db } from "@workspace/db";
import {
  restaurants,
  menuCategories,
  menuItems,
  restaurantTables,
  orders,
  orderItems,
  subscriptionTransactions,
  users,
  imageBlobs,
  tableSessions,
  sessionBills,
  restaurantStaff,
  sessionActivityLogs,
  orderActivityLogs,
  paymentScreenshotInbox,
  hotelStaySessions,
  hotelCheckoutSettlements,
} from "@workspace/db";
import { eq, and, asc, gte, lte, sql, desc, inArray, ne, gt, isNull, isNotNull, notInArray, or } from "drizzle-orm";
import { requireOwner } from "../middlewares/auth";
import { requireProfilePinUnlock } from "../middlewares/requireProfilePinUnlock";
import { maskPhone } from "../lib/profilePinCrypto";
import { logger } from "../lib/logger";
import QRCode from "qrcode";
import bcrypt from "bcryptjs";
import type { RequestHandler, Request, Response } from "express";
import multer from "multer";
import { extname } from "path";
import { randomUUID, randomInt } from "crypto";
import { hashPinDigest } from "../lib/staffToken";
import sharp from "sharp";
import { addConnection, removeConnection } from "../lib/orderEvents";
import { extractPaymentData, matchPayment, isOcrConfigured } from "../services/ocr";
import {
  storeBill,
  getBillByToken,
  getBillByShortId,
  sendPaymentBill,
  BillRateLimitError,
  BillCooldownError,
  type BillResult,
} from "../lib/billService";
import { getWhatsAppBridgeConfig } from "../lib/whatsappConfig";
import { reconcileOperationalStayDineInVisit } from "../lib/hotelService";

function getBridgeSettings() {
  return getWhatsAppBridgeConfig();
}

async function tryBridgeSend(
  restaurantId: number,
  phone: string,
  message: string,
): Promise<boolean> {
  try {
    const { bridgeUrl, bridgeApiSecret } = getBridgeSettings();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (bridgeApiSecret) headers["x-bridge-secret"] = bridgeApiSecret;

    const statusRes = await fetch(`${bridgeUrl}/api/whatsapp/status/${restaurantId}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(3000),
    });
    const statusData = (await statusRes.json()) as { status?: string };
    logger.info({ restaurantId, bridgeStatus: statusData.status }, "[tryBridgeSend] bridge status response");

    if (statusData.status !== "connected") {
      logger.info({ restaurantId, bridgeStatus: statusData.status }, "[tryBridgeSend] not connected — falling back to deeplink");
      return false;
    }

    const sendRes = await fetch(`${bridgeUrl}/api/send-message`, {
      method: "POST",
      headers,
      body: JSON.stringify({ restaurantId, phone, message }),
      signal: AbortSignal.timeout(25000),
    });
    const sendData = (await sendRes.json()) as { success?: boolean; error?: string };
    logger.info({ restaurantId, phone, sendSuccess: sendData.success, sendError: sendData.error }, "[tryBridgeSend] send-message response");

    return sendData.success === true;
  } catch (err) {
    logger.warn({ restaurantId, error: (err as Error).message }, "[tryBridgeSend] exception — falling back to deeplink");
    return false;
  }
}

// Sends the bill PNG as a WhatsApp image attachment with a caption via the bridge.
// Returns true on success. Returns false (never throws) on any failure so callers
// can fall back to tryBridgeSend (text-only) or the wa.me deeplink.
async function tryBridgeSendMedia(
  restaurantId: number,
  phone: string,
  imageBase64: string,
  caption: string,
): Promise<boolean> {
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (BRIDGE_API_SECRET) headers["x-bridge-secret"] = BRIDGE_API_SECRET;

    const statusRes = await fetch(`${BRIDGE_URL}/api/whatsapp/status/${restaurantId}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(3000),
    });
    const statusData = (await statusRes.json()) as { status?: string };

    if (statusData.status !== "connected") {
      logger.info({ restaurantId, bridgeStatus: statusData.status }, "[tryBridgeSendMedia] not connected — skipping media send");
      return false;
    }

    const sendRes = await fetch(`${BRIDGE_URL}/api/send-media`, {
      method: "POST",
      headers,
      body: JSON.stringify({ restaurantId, phone, imageBase64, mimeType: "image/png", caption }),
      // Media uploads can take longer than text; allow 30 s
      signal: AbortSignal.timeout(30000),
    });
    const sendData = (await sendRes.json()) as { success?: boolean; error?: string };
    logger.info(
      { restaurantId, phone, sendSuccess: sendData.success, sendError: sendData.error },
      "[tryBridgeSendMedia] send-media response",
    );

    return sendData.success === true;
  } catch (err) {
    logger.warn({ restaurantId, error: (err as Error).message }, "[tryBridgeSendMedia] exception — falling back to text");
    return false;
  }
}

const router = Router();

export function getQrUrl(restaurantSlug: string, tableId: number, businessType?: string | null): string {
  const cleanSlug = encodeURIComponent(restaurantSlug.toLowerCase());
  const routePath =
    businessType === "hotel"
      ? `/hotel/${cleanSlug}/table/${tableId}`
      : `/${cleanSlug}/table/${tableId}`;
  const menuBase = process.env.MENU_URL?.trim().replace(/\/$/, "");
  if (menuBase) {
    return `${menuBase}${routePath}`;
  }
  if (process.env.REPLIT_DEV_DOMAIN?.trim()) {
    return `https://${process.env.REPLIT_DEV_DOMAIN.trim()}/menu${routePath}`;
  }
  return `https://menu.bitebend.in${routePath}`;
}

/** Look up the restaurant slug and businessType; falls back to numeric ID string so old behaviour is safe.
 *  Always returns lowercase to ensure QR codes embed a canonical slug. */
async function getRestaurantQrContext(
  restaurantId: number,
): Promise<{ slug: string; businessType: string }> {
  const [r] = await db
    .select({ slug: restaurants.slug, businessType: restaurants.businessType })
    .from(restaurants)
    .where(eq(restaurants.id, restaurantId))
    .limit(1);
  return {
    slug: (r?.slug ?? String(restaurantId)).toLowerCase(),
    businessType: r?.businessType ?? "restaurant",
  };
}

// ─── Restaurant ───────────────────────────────────────────────────────────────

const OWNER_PROFILE_COLUMNS = {
  id: restaurants.id,
  name: restaurants.name,
  slug: restaurants.slug,
  description: restaurants.description,
  cuisineType: restaurants.cuisineType,
  logoUrl: restaurants.logoUrl,
  address: restaurants.address,
  locality: restaurants.locality,
  city: restaurants.city,
  state: restaurants.state,
  district: restaurants.district,
  latitude: restaurants.latitude,
  longitude: restaurants.longitude,
  phone: restaurants.phone,
  email: restaurants.email,
  upiId: restaurants.upiId,
  upiName: restaurants.upiName,
  personalUpiEnabled: restaurants.personalUpiEnabled,
  upiVerified: restaurants.upiVerified,
  verifiedAt: restaurants.verifiedAt,
  qrImageData: restaurants.qrImageData,
  qrDecodedPayload: restaurants.qrDecodedPayload,
  qrMerchantName: restaurants.qrMerchantName,
  qrExtractedUpiId: restaurants.qrExtractedUpiId,
  paymentQrEnabled: restaurants.paymentQrEnabled,
  whatsappNumber: restaurants.whatsappNumber,
  taxPercent: restaurants.taxPercent,
  businessType: restaurants.businessType,
  hotelOrderHandlingMode: restaurants.hotelOrderHandlingMode,
};

const getRestaurantSummary: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No restaurant found for this account" });
    return;
  }
  const [summary] = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      slug: restaurants.slug,
      seatingLabel: restaurants.seatingLabel,
      customerLimit: restaurants.customerLimit,
      customersUsed: restaurants.customersUsed,
      subscriptionStatus: restaurants.subscriptionStatus,
      subscriptionExpiresAt: restaurants.subscriptionExpiresAt,
      subscriptionStartedAt: restaurants.subscriptionStartedAt,
      planId: restaurants.planId,
      approvalStatus: restaurants.approvalStatus,
      isActive: restaurants.isActive,
    })
    .from(restaurants)
    .where(eq(restaurants.id, user.restaurantId))
    .limit(1);
  if (!summary) {
    res.status(404).json({ error: "Restaurant not found" });
    return;
  }
  res.json(summary);
};

const updateSeatingMode: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No restaurant found for this account" });
    return;
  }

  const { seatingLabel } = req.body as { seatingLabel?: unknown };
  if (seatingLabel !== "Table" && seatingLabel !== null) {
    res.status(400).json({ error: 'seatingLabel must be "Table" or null' });
    return;
  }

  const [updated] = await db
    .update(restaurants)
    .set({ seatingLabel })
    .where(eq(restaurants.id, user.restaurantId))
    .returning({ seatingLabel: restaurants.seatingLabel });

  if (!updated) {
    res.status(404).json({ error: "Restaurant not found" });
    return;
  }

  res.json({ seatingLabel: updated.seatingLabel });
};

const getOwnerProfile: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No restaurant found for this account" });
    return;
  }
  const [profile] = await db
    .select(OWNER_PROFILE_COLUMNS)
    .from(restaurants)
    .where(eq(restaurants.id, user.restaurantId))
    .limit(1);
  if (!profile) {
    res.status(404).json({ error: "Restaurant not found" });
    return;
  }
  res.json(profile);
};

// ── Coordinate validation helper ──────────────────────────────────────────
function parseCoordinate(value: unknown, min: number, max: number): { valid: boolean; value: number | null } {
  if (value === undefined || value === null || value === "") {
    return { valid: true, value: null };
  }
  const num = typeof value === "number" ? value : Number(value);
  if (isNaN(num) || !isFinite(num)) {
    return { valid: false, value: null };
  }
  if (num < min || num > max) {
    return { valid: false, value: null };
  }
  return { valid: true, value: num };
}

const updateOwnerProfile: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No restaurant found for this account" });
    return;
  }

  const {
    name, description, cuisineType, logoUrl, address, locality, city, phone, email,
    latitude, longitude,
    upiId, upiName, personalUpiEnabled, whatsappNumber, taxPercent,
    upiVerified, verifiedAt,
    qrImageData, qrDecodedPayload, qrMerchantName, qrExtractedUpiId, paymentQrEnabled,
  } = req.body as Record<string, unknown>;

  req.log.info(
    {
      "[PROFILE SAVE RECEIVED]": true,
      "[QR IMAGE LENGTH]": typeof qrImageData === "string" ? qrImageData.length : null,
      "[PAYMENT QR ENABLED]": paymentQrEnabled ?? null,
    },
    "updateOwnerProfile called",
  );

  const updates: Record<string, unknown> = {};
  if (name !== undefined) updates.name = name;
  if (description !== undefined) updates.description = description;
  if (cuisineType !== undefined) updates.cuisineType = cuisineType;
  if (logoUrl !== undefined) updates.logoUrl = logoUrl;
  if (address !== undefined) updates.address = address;
  if (locality !== undefined) updates.locality = typeof locality === "string" ? locality.trim() || null : null;
  if (city !== undefined) updates.city = city;
  if (phone !== undefined) updates.phone = phone;

  if (latitude !== undefined) {
    const latParsed = parseCoordinate(latitude, -90, 90);
    if (!latParsed.valid) {
      res.status(400).json({ error: "Invalid latitude. Must be a number between -90 and 90." });
      return;
    }
    updates.latitude = latParsed.value;
  }

  if (longitude !== undefined) {
    const lngParsed = parseCoordinate(longitude, -180, 180);
    if (!lngParsed.valid) {
      res.status(400).json({ error: "Invalid longitude. Must be a number between -180 and 180." });
      return;
    }
    updates.longitude = lngParsed.value;
  }
  // ── Email sync guard ──────────────────────────────────────────────────────
  // users.email is the canonical credential source of truth. restaurants.email
  // must always mirror it. Log a warning if the submitted value diverges, then
  // override with the canonical value unconditionally to self-heal any drift.
  if (email !== undefined && email !== req.user!.email) {
    req.log.warn(
      { submitted: email, canonical: req.user!.email },
      "[EMAIL_SYNC] Restaurant profile email submission diverges from users.email — overriding with canonical",
    );
  }
  updates.email = req.user!.email; // unconditional — always mirrors users.email
  if (upiId !== undefined) updates.upiId = upiId;
  if (upiName !== undefined) updates.upiName = upiName;
  if (personalUpiEnabled !== undefined) updates.personalUpiEnabled = personalUpiEnabled;
  if (upiVerified !== undefined) updates.upiVerified = upiVerified;
  if (verifiedAt !== undefined) updates.verifiedAt = verifiedAt ? new Date(verifiedAt as string) : null;
  if (qrImageData !== undefined) updates.qrImageData = qrImageData;
  if (qrDecodedPayload !== undefined) updates.qrDecodedPayload = qrDecodedPayload;
  if (qrMerchantName !== undefined) updates.qrMerchantName = qrMerchantName;
  if (qrExtractedUpiId !== undefined) updates.qrExtractedUpiId = qrExtractedUpiId;
  if (paymentQrEnabled !== undefined) updates.paymentQrEnabled = paymentQrEnabled;
  if (qrExtractedUpiId) {
    req.log.info(
      { "[EXTRACTED PA]": qrExtractedUpiId, "[EXTRACTED PN]": qrMerchantName ?? null },
      "QR payment UPI extracted and saved",
    );
  }
  if (whatsappNumber !== undefined) updates.whatsappNumber = whatsappNumber;
  if (taxPercent !== undefined) updates.taxPercent = taxPercent;
  try {
    const [updated] = await db
      .update(restaurants)
      .set(updates)
      .where(eq(restaurants.id, user.restaurantId))
      .returning(OWNER_PROFILE_COLUMNS);
    if (!updated) {
      res.status(404).json({ error: "Restaurant not found" });
      return;
    }
    req.log.info({ "[DB UPDATE SUCCESS]": true, restaurantId: updated.id }, "restaurant profile saved");
    res.json(updated);
  } catch (err) {
    req.log.error(err, "updateOwnerProfile failed");
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: `Failed to save restaurant: ${message}` });
  }
};

const retiredRestaurantEndpoint: RequestHandler = (_req, res) => {
  res.status(410).json({
    error:
      "This endpoint has been retired. Use GET /api/owner/restaurant/summary, PATCH /api/owner/tables/seating-mode, or GET/PUT /api/owner/profile instead.",
  });
};

// ─── Categories ───────────────────────────────────────────────────────────────

const listCategories: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.json([]); return; }
  const cats = await db
    .select()
    .from(menuCategories)
    .where(eq(menuCategories.restaurantId, user.restaurantId))
    .orderBy(menuCategories.displayOrder, menuCategories.name);
  res.json(cats);
};

const createCategory: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(400).json({ error: "No restaurant" }); return; }
  const { name, displayOrder } = req.body as { name: string; displayOrder?: number };
  if (!name) { res.status(400).json({ error: "name is required" }); return; }
  const [cat] = await db.insert(menuCategories).values({
    restaurantId: user.restaurantId,
    name,
    displayOrder: displayOrder ?? 0,
  }).returning();
  res.status(201).json(cat);
};

const updateCategory: RequestHandler = async (req, res) => {
  const user = req.user!;
  const categoryId = parseInt(String(req.params.categoryId));
  const updates = req.body as { name?: string; displayOrder?: number; isActive?: boolean };
  const [cat] = await db
    .update(menuCategories)
    .set(updates)
    .where(and(eq(menuCategories.id, categoryId), eq(menuCategories.restaurantId, user.restaurantId!)))
    .returning();
  if (!cat) { res.status(404).json({ error: "Category not found" }); return; }
  res.json(cat);
};

const deleteCategory: RequestHandler = async (req, res) => {
  const user = req.user!;
  const categoryId = parseInt(String(req.params.categoryId));
  await db
    .delete(menuCategories)
    .where(and(eq(menuCategories.id, categoryId), eq(menuCategories.restaurantId, user.restaurantId!)));
  res.status(204).send();
};

// ─── Menu Items ───────────────────────────────────────────────────────────────

const listMenuItems: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.json([]); return; }
  const items = await db
    .select()
    .from(menuItems)
    .where(eq(menuItems.restaurantId, user.restaurantId))
    .orderBy(menuItems.categoryId, menuItems.displayOrder, menuItems.name);
  res.json(items);
};

const createMenuItem: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(400).json({ error: "No restaurant" }); return; }
  const {
    categoryId,
    name,
    description,
    price,
    imageUrl,
    isVeg,
    displayOrder,
    availableForRoomService,
    availableForDineIn,
  } = req.body as {
    categoryId: number;
    name: string;
    description?: string | null;
    price: number;
    imageUrl?: string | null;
    isVeg?: boolean;
    displayOrder?: number;
    availableForRoomService?: unknown;
    availableForDineIn?: unknown;
  };
  if (!categoryId || !name || price === undefined) {
    res.status(400).json({ error: "categoryId, name, price required" });
    return;
  }
  if (availableForRoomService !== undefined && typeof availableForRoomService !== "boolean") {
    res.status(400).json({ error: "availableForRoomService must be a boolean" });
    return;
  }
  if (availableForDineIn !== undefined && typeof availableForDineIn !== "boolean") {
    res.status(400).json({ error: "availableForDineIn must be a boolean" });
    return;
  }
  const parsedCategoryId = Number(categoryId);
  const [cat] = await db
    .select({ id: menuCategories.id })
    .from(menuCategories)
    .where(and(eq(menuCategories.id, parsedCategoryId), eq(menuCategories.restaurantId, user.restaurantId)))
    .limit(1);
  if (!cat) {
    res.status(400).json({ error: "Invalid categoryId for this property" });
    return;
  }

  const [item] = await db.insert(menuItems).values({
    restaurantId: user.restaurantId,
    categoryId: parsedCategoryId,
    name: String(name).trim(),
    description: description ?? null,
    price: Number(price),
    imageUrl: imageUrl ?? null,
    isVeg: isVeg ?? true,
    displayOrder: displayOrder ?? 0,
    availableForRoomService: availableForRoomService === undefined ? true : availableForRoomService,
    availableForDineIn: availableForDineIn === undefined ? true : availableForDineIn,
  }).returning();
  res.status(201).json(item);
};

const updateMenuItem: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(404).json({ error: "No restaurant" }); return; }
  const itemId = parseInt(String(req.params.itemId));
  if (isNaN(itemId)) { res.status(400).json({ error: "Invalid item ID" }); return; }

  const body = req.body as Record<string, unknown>;
  const updates: Partial<{
    categoryId: number;
    name: string;
    description: string | null;
    price: number;
    imageUrl: string | null;
    isAvailable: boolean;
    isVeg: boolean;
    displayOrder: number;
    availableForRoomService: boolean;
    availableForDineIn: boolean;
  }> = {};

  if (body.categoryId !== undefined) {
    const nextCatId = Number(body.categoryId);
    if (!Number.isInteger(nextCatId) || nextCatId <= 0) {
      res.status(400).json({ error: "Invalid categoryId" });
      return;
    }
    const [cat] = await db
      .select({ id: menuCategories.id })
      .from(menuCategories)
      .where(and(eq(menuCategories.id, nextCatId), eq(menuCategories.restaurantId, user.restaurantId)))
      .limit(1);
    if (!cat) {
      res.status(400).json({ error: "Invalid categoryId for this property" });
      return;
    }
    updates.categoryId = nextCatId;
  }
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) {
      res.status(400).json({ error: "Item name cannot be empty" });
      return;
    }
    updates.name = body.name.trim();
  }
  if (body.description !== undefined) {
    updates.description = typeof body.description === "string" ? body.description.trim() || null : null;
  }
  if (body.price !== undefined) {
    const numPrice = Number(body.price);
    if (!Number.isFinite(numPrice) || numPrice < 0) {
      res.status(400).json({ error: "price must be a non-negative number" });
      return;
    }
    updates.price = numPrice;
  }
  if (body.imageUrl !== undefined) {
    updates.imageUrl = typeof body.imageUrl === "string" ? body.imageUrl.trim() || null : null;
  }
  if (body.isAvailable !== undefined) {
    if (typeof body.isAvailable !== "boolean") { res.status(400).json({ error: "isAvailable must be a boolean" }); return; }
    updates.isAvailable = body.isAvailable;
  }
  if (body.isVeg !== undefined) {
    if (typeof body.isVeg !== "boolean") { res.status(400).json({ error: "isVeg must be a boolean" }); return; }
    updates.isVeg = body.isVeg;
  }
  if (body.displayOrder !== undefined) {
    const ord = Number(body.displayOrder);
    if (!Number.isInteger(ord)) { res.status(400).json({ error: "displayOrder must be an integer" }); return; }
    updates.displayOrder = ord;
  }
  if (body.availableForRoomService !== undefined) {
    if (typeof body.availableForRoomService !== "boolean") {
      res.status(400).json({ error: "availableForRoomService must be a boolean" });
      return;
    }
    updates.availableForRoomService = body.availableForRoomService;
  }
  if (body.availableForDineIn !== undefined) {
    if (typeof body.availableForDineIn !== "boolean") {
      res.status(400).json({ error: "availableForDineIn must be a boolean" });
      return;
    }
    updates.availableForDineIn = body.availableForDineIn;
  }

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "No valid menu item fields provided" });
    return;
  }

  const [item] = await db
    .update(menuItems)
    .set(updates)
    .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, user.restaurantId)))
    .returning();
  if (!item) { res.status(404).json({ error: "Item not found" }); return; }
  res.json(item);
};

const deleteMenuItem: RequestHandler = async (req, res) => {
  const user = req.user!;
  const itemId = parseInt(String(req.params.itemId));

  // Fetch the item first so we can clean up its image blob afterwards
  const [item] = await db
    .select({ imageUrl: menuItems.imageUrl })
    .from(menuItems)
    .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, user.restaurantId!)))
    .limit(1);

  await db
    .delete(menuItems)
    .where(and(eq(menuItems.id, itemId), eq(menuItems.restaurantId, user.restaurantId!)));

  // Clean up orphaned image blob (best-effort; non-blocking)
  if (item?.imageUrl) {
    const match = /^\/api\/images\/([0-9a-f-]+)$/i.exec(item.imageUrl);
    if (match) {
      db.delete(imageBlobs).where(eq(imageBlobs.id, match[1])).catch(() => undefined);
    }
  }

  res.status(204).send();
};

// ─── Tables ───────────────────────────────────────────────────────────────────

async function getOpenDineInOccupiedTableIds(
  txOrDb: Pick<typeof db, "select">,
  restaurantId: number,
  tbls: Array<{ id: number; tableNumber: string; area: string | null }>,
): Promise<Set<number>> {
  const occupiedIds = new Set<number>();
  if (tbls.length === 0) return occupiedIds;

  const openSessions = await txOrDb
    .select({ id: tableSessions.id, tableNumber: tableSessions.tableNumber })
    .from(tableSessions)
    .where(
      and(
        eq(tableSessions.restaurantId, restaurantId),
        eq(tableSessions.sessionType, "dine_in"),
        inArray(tableSessions.status, ["active", "awaiting_payment", "awaiting_verification"]),
      ),
    );
  if (openSessions.length === 0) return occupiedIds;

  const openSessionIds = openSessions.map((s) => s.id);
  const orderRows = await txOrDb
    .select({ sessionId: orders.sessionId, tableId: orders.tableId })
    .from(orders)
    .where(
      and(
        inArray(orders.sessionId, openSessionIds),
        isNotNull(orders.tableId),
        ne(orders.status, "cancelled"),
      ),
    );

  const sessionsWithTableId = new Set<number>();
  for (const row of orderRows) {
    if (row.tableId !== null) occupiedIds.add(row.tableId);
    if (row.sessionId !== null) sessionsWithTableId.add(row.sessionId);
  }

  const parseKey = (raw: string): { key: string; hasArea: boolean } | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const mid = trimmed.lastIndexOf("·");
    const sep = mid !== -1 ? mid : trimmed.lastIndexOf(".");
    if (sep !== -1) {
      const a = trimmed.slice(0, sep).trim().toLowerCase();
      const t = trimmed.slice(sep + 1).trim().toLowerCase();
      if (a && t) return { key: `${a}::${t}`, hasArea: true };
      const fb = (a || t).toLowerCase();
      return fb ? { key: fb, hasArea: false } : null;
    }
    return { key: trimmed.toLowerCase(), hasArea: false };
  };

  const qualifiedKeys = new Set<string>();
  const bareKeys = new Set<string>();
  for (const sess of openSessions) {
    if (!sess.tableNumber) continue;
    const parsed = parseKey(sess.tableNumber);
    if (!parsed) continue;
    if (parsed.hasArea) qualifiedKeys.add(parsed.key);
    else if (!sessionsWithTableId.has(sess.id)) bareKeys.add(parsed.key);
  }

  const numberCounts = new Map<string, number>();
  for (const t of tbls) {
    const k = t.tableNumber.trim().toLowerCase();
    numberCounts.set(k, (numberCounts.get(k) ?? 0) + 1);
  }

  for (const t of tbls) {
    const tn = t.tableNumber.trim().toLowerCase();
    const ar = t.area?.trim().toLowerCase() ?? "";
    const qk = ar ? `${ar}::${tn}` : tn;
    const bareMatch = bareKeys.has(tn) && (!ar || numberCounts.get(tn) === 1);
    if ((ar ? qualifiedKeys.has(qk) : bareKeys.has(tn)) || bareMatch) {
      occupiedIds.add(t.id);
    }
  }
  return occupiedIds;
}

const listTables: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.json([]); return; }
  const tbls = await db
    .select()
    .from(restaurantTables)
    .where(eq(restaurantTables.restaurantId, user.restaurantId))
    .orderBy(asc(restaurantTables.area), asc(restaurantTables.tableNumber), asc(restaurantTables.id));
  const liveOccupied = await getOpenDineInOccupiedTableIds(db, user.restaurantId, tbls);
  res.json(
    tbls.map((t) => ({
      ...t,
      isOccupied: Boolean(t.isOccupied) || liveOccupied.has(t.id),
    })),
  );
};

const createTable: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(400).json({ error: "No restaurant" }); return; }
  const { tableNumber: rawTableNumber, area: rawArea, isActive: rawIsActive } = req.body as {
    tableNumber?: unknown;
    area?: unknown;
    isActive?: unknown;
  };
  const tableNumber = typeof rawTableNumber === "string" ? rawTableNumber.trim() : "";
  if (!tableNumber || tableNumber.length > 40) {
    res.status(400).json({ error: "tableNumber is required (max 40 characters)" });
    return;
  }
  const area = typeof rawArea === "string" ? rawArea.trim() || null : null;
  if (area && area.length > 60) {
    res.status(400).json({ error: "area cannot exceed 60 characters" });
    return;
  }
  if (rawIsActive !== undefined && typeof rawIsActive !== "boolean") {
    res.status(400).json({ error: "isActive must be a boolean" });
    return;
  }
  const isActive = rawIsActive === undefined ? true : rawIsActive;

  const outcome = await db.transaction(async (tx) => {
    const [rest] = await tx
      .select({ id: restaurants.id, slug: restaurants.slug, businessType: restaurants.businessType, seatingLabel: restaurants.seatingLabel })
      .from(restaurants)
      .where(eq(restaurants.id, user.restaurantId!))
      .limit(1)
      .for("update");
    if (!rest) return { ok: false as const, status: 404, error: "Restaurant not found" };

    const existing = await tx
      .select({ id: restaurantTables.id, tableNumber: restaurantTables.tableNumber, area: restaurantTables.area })
      .from(restaurantTables)
      .where(eq(restaurantTables.restaurantId, user.restaurantId!));

    const targetAreaKey = (area ?? "").toLowerCase();
    const targetNumKey = tableNumber.toLowerCase();
    const duplicate = existing.some(
      (t) => (t.area?.trim().toLowerCase() ?? "") === targetAreaKey && t.tableNumber.trim().toLowerCase() === targetNumKey,
    );
    if (duplicate) {
      return {
        ok: false as const,
        status: 409,
        code: "TABLE_ALREADY_EXISTS",
        error: area ? `Table "${tableNumber}" already exists in area "${area}".` : `Table "${tableNumber}" already exists.`,
      };
    }

    if (rest.businessType === "hotel" && rest.seatingLabel === null) {
      await tx.update(restaurants).set({ seatingLabel: "Table" }).where(eq(restaurants.id, rest.id));
    }

    const [tbl] = await tx
      .insert(restaurantTables)
      .values({
        restaurantId: user.restaurantId!,
        tableNumber,
        area,
        isActive,
      })
      .returning();

    const slug = (rest.slug ?? String(rest.id)).toLowerCase();
    const qrUrl = getQrUrl(slug, tbl.id, rest.businessType);
    const qrDataUrl = await QRCode.toDataURL(qrUrl, { width: 600, margin: 4, errorCorrectionLevel: "H" });
    const [updated] = await tx
      .update(restaurantTables)
      .set({ qrCodeUrl: qrDataUrl })
      .where(eq(restaurantTables.id, tbl.id))
      .returning();
    return { ok: true as const, data: updated };
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) });
    return;
  }
  res.status(201).json(outcome.data);
};

const updateTable: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(404).json({ error: "No restaurant" }); return; }
  const tableId = parseInt(String(req.params.tableId));
  if (isNaN(tableId)) { res.status(400).json({ error: "Invalid table ID" }); return; }

  const body = req.body as { tableNumber?: unknown; area?: unknown; isActive?: unknown };
  if (body.tableNumber !== undefined && (typeof body.tableNumber !== "string" || !body.tableNumber.trim() || body.tableNumber.trim().length > 40)) {
    res.status(400).json({ error: "tableNumber must be 1–40 characters" });
    return;
  }
  if (body.area !== undefined && body.area !== null && (typeof body.area !== "string" || body.area.trim().length > 60)) {
    res.status(400).json({ error: "area cannot exceed 60 characters" });
    return;
  }
  if (body.isActive !== undefined && typeof body.isActive !== "boolean") {
    res.status(400).json({ error: "isActive must be a boolean" });
    return;
  }

  const outcome = await db.transaction(async (tx) => {
    await tx
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(eq(restaurants.id, user.restaurantId!))
      .for("update");

    const allTables = await tx
      .select()
      .from(restaurantTables)
      .where(eq(restaurantTables.restaurantId, user.restaurantId!));

    const current = allTables.find((t) => t.id === tableId);
    if (!current) return { ok: false as const, status: 404, error: "Table not found" };

    const nextTableNumber = body.tableNumber !== undefined ? (body.tableNumber as string).trim() : current.tableNumber;
    const nextArea =
      body.area !== undefined
        ? (typeof body.area === "string" ? body.area.trim() || null : null)
        : current.area;
    const nextIsActive = body.isActive !== undefined ? (body.isActive as boolean) : current.isActive;

    const occupiedIds = await getOpenDineInOccupiedTableIds(tx, user.restaurantId!, allTables);
    const isModifyingOccupiedTable =
      occupiedIds.has(current.id) &&
      (!nextIsActive || nextTableNumber !== current.tableNumber || (nextArea ?? null) !== (current.area ?? null));
    if (isModifyingOccupiedTable) {
      return {
        ok: false as const,
        status: 409,
        code: "TABLE_IN_USE",
        error: "Cannot edit or disable this table while it has an active dine-in session.",
      };
    }

    const nextAreaKey = (nextArea ?? "").toLowerCase();
    const nextNumKey = nextTableNumber.toLowerCase();
    const dup = allTables.some(
      (t) => t.id !== tableId && (t.area?.trim().toLowerCase() ?? "") === nextAreaKey && t.tableNumber.trim().toLowerCase() === nextNumKey,
    );
    if (dup) {
      return {
        ok: false as const,
        status: 409,
        code: "TABLE_ALREADY_EXISTS",
        error: nextArea
          ? `Table "${nextTableNumber}" already exists in area "${nextArea}".`
          : `Table "${nextTableNumber}" already exists.`,
      };
    }

    const [updated] = await tx
      .update(restaurantTables)
      .set({
        tableNumber: nextTableNumber,
        area: nextArea,
        isActive: nextIsActive,
      })
      .where(and(eq(restaurantTables.id, tableId), eq(restaurantTables.restaurantId, user.restaurantId!)))
      .returning();

    return {
      ok: true as const,
      data: { ...updated, isOccupied: Boolean(updated.isOccupied) || occupiedIds.has(updated.id) },
    };
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) });
    return;
  }
  res.json(outcome.data);
};

const renameTableArea: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(404).json({ error: "No restaurant" }); return; }

  const { fromArea: rawFrom, toArea: rawTo } = req.body as { fromArea?: unknown; toArea?: unknown };
  const fromArea = typeof rawFrom === "string" ? rawFrom.trim() : "";
  const toArea = typeof rawTo === "string" ? rawTo.trim() : "";
  if (!fromArea || !toArea || toArea.length > 60) {
    res.status(400).json({ error: "Valid fromArea and toArea (1–60 characters) are required." });
    return;
  }

  const outcome = await db.transaction(async (tx) => {
    await tx
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(eq(restaurants.id, user.restaurantId!))
      .for("update");

    const allTables = await tx
      .select()
      .from(restaurantTables)
      .where(eq(restaurantTables.restaurantId, user.restaurantId!));

    const fromKey = fromArea.toLowerCase();
    const toKey = toArea.toLowerCase();
    const matching = allTables.filter((t) => (t.area?.trim().toLowerCase() ?? "") === fromKey);
    if (matching.length === 0) {
      return { ok: false as const, status: 404, error: `Dining area "${fromArea}" was not found.` };
    }

    const occupiedIds = await getOpenDineInOccupiedTableIds(tx, user.restaurantId!, allTables);
    if (matching.some((t) => occupiedIds.has(t.id))) {
      return {
        ok: false as const,
        status: 409,
        code: "AREA_IN_USE",
        error: "Cannot rename this dining area while one of its tables has an active dine-in session.",
      };
    }

    if (fromKey !== toKey) {
      const targetNumbers = new Set(
        allTables
          .filter((t) => (t.area?.trim().toLowerCase() ?? "") === toKey)
          .map((t) => t.tableNumber.trim().toLowerCase()),
      );
      const conflict = matching.find((t) => targetNumbers.has(t.tableNumber.trim().toLowerCase()));
      if (conflict) {
        return {
          ok: false as const,
          status: 409,
          code: "TABLE_ALREADY_EXISTS",
          error: `Table "${conflict.tableNumber}" already exists in "${toArea}".`,
        };
      }
    }

    const idsToUpdate = matching.map((t) => t.id);
    await tx
      .update(restaurantTables)
      .set({ area: toArea })
      .where(and(eq(restaurantTables.restaurantId, user.restaurantId!), inArray(restaurantTables.id, idsToUpdate)));

    return { ok: true as const, updatedCount: idsToUpdate.length, fromArea, toArea };
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) });
    return;
  }
  res.json(outcome);
};

const deleteTable: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(404).json({ error: "No restaurant" }); return; }
  const tableId = parseInt(String(req.params.tableId));
  if (isNaN(tableId)) { res.status(400).json({ error: "Invalid table ID" }); return; }

  const outcome = await db.transaction(async (tx) => {
    await tx
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(eq(restaurants.id, user.restaurantId!))
      .for("update");

    const allTables = await tx
      .select()
      .from(restaurantTables)
      .where(eq(restaurantTables.restaurantId, user.restaurantId!));
    const current = allTables.find((t) => t.id === tableId);
    if (!current) return { ok: false as const, status: 404, error: "Table not found" };

    const occupiedIds = await getOpenDineInOccupiedTableIds(tx, user.restaurantId!, allTables);
    if (occupiedIds.has(tableId)) {
      return {
        ok: false as const,
        status: 409,
        code: "TABLE_IN_USE",
        error: "Cannot delete a table while it has an active dine-in session.",
      };
    }

    await tx
      .delete(restaurantTables)
      .where(and(eq(restaurantTables.id, tableId), eq(restaurantTables.restaurantId, user.restaurantId!)));
    return { ok: true as const };
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) });
    return;
  }
  res.status(204).send();
};

const regenerateQr: RequestHandler = async (req, res) => {
  const user = req.user!;
  const tableId = parseInt(String(req.params.tableId));
  const [tbl] = await db
    .select()
    .from(restaurantTables)
    .where(and(eq(restaurantTables.id, tableId), eq(restaurantTables.restaurantId, user.restaurantId!)))
    .limit(1);
  if (!tbl) { res.status(404).json({ error: "Table not found" }); return; }

  const { slug, businessType } = await getRestaurantQrContext(user.restaurantId!);
  const qrUrl = getQrUrl(slug, tableId, businessType);
  const qrDataUrl = await QRCode.toDataURL(qrUrl, { width: 600, margin: 4, errorCorrectionLevel: "H" });

  const [updated] = await db.update(restaurantTables).set({ qrCodeUrl: qrDataUrl }).where(eq(restaurantTables.id, tableId)).returning();
  res.json(updated);
};

// ─── Orders ───────────────────────────────────────────────────────────────────

const listOrders: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.json([]); return; }

  const {
    status,
    date,
    orderMode,
    floorId,
    roomId,
    paymentFilter,
    staySessionId,
  } = req.query as {
    status?: string;
    date?: string;
    orderMode?: string;
    floorId?: string;
    roomId?: string;
    paymentFilter?: string;
    staySessionId?: string;
  };

  const parsedFloorId = floorId ? parseInt(floorId) : NaN;
  const parsedRoomId = roomId ? parseInt(roomId) : NaN;
  const parsedStayId = staySessionId ? parseInt(staySessionId) : NaN;

  const allOrders = await db
    .select()
    .from(orders)
    .where(
      and(
        eq(orders.restaurantId, user.restaurantId),
        status && status !== "all" ? eq(orders.status, status as "pending_payment" | "awaiting_confirmation" | "pending" | "confirmed" | "preparing" | "ready" | "completed" | "cancelled") : undefined,
        date ? gte(orders.createdAt, new Date(date)) : undefined,
        orderMode && (orderMode === "room_service" || orderMode === "dine_in" || orderMode === "takeaway")
          ? eq(orders.orderMode, orderMode)
          : undefined,
        !isNaN(parsedFloorId) ? eq(orders.hotelFloorId, parsedFloorId) : undefined,
        !isNaN(parsedRoomId) ? eq(orders.hotelRoomId, parsedRoomId) : undefined,
        !isNaN(parsedStayId) ? eq(orders.hotelStaySessionId, parsedStayId) : undefined,
        paymentFilter === "paid"
          ? eq(orders.paymentStatus, "paid")
          : paymentFilter === "pending"
            ? ne(orders.paymentStatus, "paid")
            : undefined,
      )
    )
    .orderBy(desc(orders.createdAt));

  if (allOrders.length === 0) { res.json([]); return; }

  const orderIds = allOrders.map((o) => o.id);
  const allItems = await db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds));

  const itemsByOrder = new Map<number, typeof allItems>();
  for (const item of allItems) {
    if (!itemsByOrder.has(item.orderId)) itemsByOrder.set(item.orderId, []);
    itemsByOrder.get(item.orderId)!.push(item);
  }

  const staffRows = await db
    .select({
      id: restaurantStaff.id,
      name: restaurantStaff.name,
      role: restaurantStaff.role,
      isActive: restaurantStaff.isActive,
    })
    .from(restaurantStaff)
    .where(eq(restaurantStaff.restaurantId, user.restaurantId));

  const staffMap = new Map(staffRows.map((s) => [s.id, s]));

  res.json(allOrders.map((o) => {
    const waiter = o.assignedWaiterId ? staffMap.get(o.assignedWaiterId) : null;
    return {
      ...o,
      paymentScreenshotUrl: null,          // excluded from list — fetch individually on demand
      hasScreenshot: !!o.paymentScreenshotUrl,
      items: itemsByOrder.get(o.id) ?? [],
      assignedWaiterName: waiter ? waiter.name : null,
      isWaiterInactive: waiter ? !waiter.isActive : false,
    };
  }));
};

const getOwnerOrder: RequestHandler = async (req, res) => {
  const user = req.user!;
  const orderId = parseInt(String(req.params.orderId));
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
    .limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
  res.json({ ...order, items });
};

const updateOrder: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No restaurant found for this account" });
    return;
  }
  const orderId = parseInt(String(req.params.orderId));
  if (isNaN(orderId)) {
    res.status(400).json({ error: "Invalid order ID" });
    return;
  }
  const { status, paymentStatus, paymentMethod } = req.body as {
    status?: "ordered" | "preparing" | "ready" | "completed" | "cancelled";
    paymentStatus?: "unpaid" | "paid";
    paymentMethod?: string | null;
  };

  const result = await db.transaction(async (tx) => {
    // 1. Lock restaurant row FOR UPDATE
    const [resto] = await tx
      .select({ id: restaurants.id, chefDashboardEnabled: restaurants.chefDashboardEnabled })
      .from(restaurants)
      .where(eq(restaurants.id, user.restaurantId!))
      .limit(1)
      .for("update");

    if (!resto) {
      return { status: 404, error: "Restaurant not found" };
    }

    // Pre-read session/stay hint before row locking to preserve global lock order:
    // restaurants -> hotel_stay_sessions -> table_sessions -> orders
    const [orderHint] = await tx
      .select({
        sessionId: orders.sessionId,
        hotelStaySessionId: orders.hotelStaySessionId,
      })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .limit(1);

    if (orderHint?.hotelStaySessionId !== null && orderHint?.hotelStaySessionId !== undefined) {
      await tx
        .select({ id: hotelStaySessions.id })
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.id, orderHint.hotelStaySessionId),
            eq(hotelStaySessions.restaurantId, user.restaurantId!),
          ),
        )
        .for("update");
    }
    if (orderHint?.sessionId !== null && orderHint?.sessionId !== undefined) {
      await tx
        .select({ id: tableSessions.id })
        .from(tableSessions)
        .where(
          and(
            eq(tableSessions.id, orderHint.sessionId),
            eq(tableSessions.restaurantId, user.restaurantId!),
          ),
        )
        .for("update");
    }

    // 2. Lock target order row FOR UPDATE
    const [existing] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .limit(1)
      .for("update");

    if (!existing) {
      return { status: 404, error: "Order not found" };
    }

    // Strict transition validation when advancing order status
    if (status && status !== "cancelled") {
      // Map legacy entry states to "ordered" for transition purposes
      const LEGACY_ENTRY = new Set(["pending_payment", "awaiting_confirmation", "pending", "confirmed"]);
      const currentNorm = LEGACY_ENTRY.has(existing.status) ? "ordered" : existing.status;

      const NEXT: Record<string, string> = { ordered: "preparing", preparing: "ready", ready: "completed" };
      const expectedNext = NEXT[currentNorm];

      if (!expectedNext) {
        return { status: 400, error: `Cannot advance order from status: ${existing.status}` };
      }
      if (status !== expectedNext) {
        return { status: 400, error: `Invalid transition: expected ${expectedNext} but got ${status}` };
      }
      // Payment guard: only enforce for orders without a sessionId (legacy data).
      // All current orders are session-based; payment is handled at the session
      // level via Generate Bill → Approve Payment / Mark Paid.
      if (status === "completed" && existing.sessionId === null && existing.paymentStatus !== "paid") {
        return { status: 400, error: "Please complete payment before closing the order" };
      }
    }

    const now = new Date();
    const updates: Record<string, unknown> = { updatedAt: now };
    if (status) updates.status = status;
    if (paymentStatus) {
      updates.paymentStatus = paymentStatus;
      if (paymentStatus === "paid") {
        if (!existing.paidAt) updates.paidAt = now;
        if (!existing.verifiedAt) updates.verifiedAt = now;
        if (!existing.verifiedBy) updates.verifiedBy = user.id;
        if (!existing.verificationMethod) updates.verificationMethod = "owner_manual";
        updates.paymentVerificationStatus = "approved";
      } else if (paymentStatus === "unpaid") {
        updates.paidAt = null;
        updates.verifiedAt = null;
        updates.verifiedBy = null;
        updates.verificationMethod = null;
        updates.paymentVerificationStatus = null;
      }
    }
    if (paymentMethod !== undefined) updates.paymentMethod = paymentMethod;

    const [order] = await tx
      .update(orders)
      .set(updates)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .returning();

    if (!order) {
      return { status: 404, error: "Order not found" };
    }

    // If status changed, insert order_activity_logs in the same transaction
    if (status && status !== existing.status) {
      await tx.insert(orderActivityLogs).values({
        restaurantId: user.restaurantId!,
        sessionId: order.sessionId,
        orderId: order.id,
        action: status === "cancelled" ? "order_cancelled" : "order_status_override",
        previousStatus: existing.status,
        newStatus: status,
        actorType: "owner",
        userActorId: user.id,
        staffActorId: null,
        metadata: { reason: "owner_override" },
      });
    }

    // Option A for stay-linked orders: when all orders in a stay-linked dine-in visit
    // reach terminal state, close ONLY the operational dine-in visit and release its
    // physical table (if no other open dine-in session holds it), keeping stay active.
    // Walk-in orders preserve existing session-owned table release behavior unchanged.
    if (status === "completed" || status === "cancelled") {
      if (order.sessionId !== null && order.hotelStaySessionId !== null) {
        await reconcileOperationalStayDineInVisit({
          tx,
          restaurantId: user.restaurantId!,
          sessionId: order.sessionId,
          actorType: "owner",
          userActorId: user.id,
        });
      } else if (order.tableId) {
        let sessionStillOpen = false;
        if (order.sessionId !== null) {
          const [sess] = await tx
            .select({ status: tableSessions.status })
            .from(tableSessions)
            .where(eq(tableSessions.id, order.sessionId))
            .limit(1);
          if (sess && sess.status !== "closed" && sess.status !== "paid") {
            sessionStillOpen = true;
          }
        }

        if (!sessionStillOpen) {
          const [otherOpenOnTable] = await tx
            .select({ id: tableSessions.id })
            .from(tableSessions)
            .innerJoin(orders, eq(orders.sessionId, tableSessions.id))
            .where(
              and(
                eq(tableSessions.restaurantId, user.restaurantId!),
                eq(tableSessions.sessionType, "dine_in"),
                inArray(tableSessions.status, ["active", "awaiting_payment", "awaiting_verification"]),
                eq(orders.tableId, order.tableId),
              ),
            )
            .limit(1);

          if (!otherOpenOnTable) {
            await tx
              .update(restaurantTables)
              .set({ isOccupied: false })
              .where(eq(restaurantTables.id, order.tableId));
          }
        }
      }
    }

    const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
    return { status: 200, data: { ...order, items } };
  });

  if (result.error) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  res.json(result.data);
};

const verifyUpiPayment: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const orderId = parseInt(String(req.params.orderId));
  if (isNaN(orderId)) { res.status(400).json({ error: "Invalid order ID" }); return; }

  const outcome = await db.transaction(async (tx) => {
    // Pre-read session/stay hint to preserve global lock order:
    // hotel_stay_sessions -> table_sessions -> orders
    const [hint] = await tx
      .select({
        sessionId: orders.sessionId,
        hotelStaySessionId: orders.hotelStaySessionId,
      })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .limit(1);

    if (hint?.hotelStaySessionId !== null && hint?.hotelStaySessionId !== undefined) {
      await tx
        .select({ id: hotelStaySessions.id })
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.id, hint.hotelStaySessionId),
            eq(hotelStaySessions.restaurantId, user.restaurantId!),
          ),
        )
        .for("update");
    }
    if (hint?.sessionId !== null && hint?.sessionId !== undefined) {
      await tx
        .select({ id: tableSessions.id })
        .from(tableSessions)
        .where(
          and(
            eq(tableSessions.id, hint.sessionId),
            eq(tableSessions.restaurantId, user.restaurantId!),
          ),
        )
        .for("update");
    }

    const [existing] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .limit(1)
      .for("update");

    if (!existing) {
      return { status: 404 as const, error: "Order not found" };
    }
    if (existing.status !== "awaiting_confirmation" || existing.paymentMethod !== "upi") {
      return { status: 400 as const, error: "Order is not pending UPI payment verification" };
    }

    if (
      existing.paymentStatus === "paid" &&
      existing.paidAt &&
      existing.verifiedAt &&
      existing.verifiedBy &&
      existing.verificationMethod &&
      existing.paymentVerificationStatus === "approved"
    ) {
      const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
      return { status: 200 as const, data: { ...existing, items } };
    }

    const now = new Date();
    const [order] = await tx
      .update(orders)
      .set({
        paymentStatus: "paid",
        paidAt: existing.paidAt ?? now,
        verifiedAt: existing.verifiedAt ?? now,
        verifiedBy: existing.verifiedBy ?? user.id,
        verificationMethod: existing.verificationMethod ?? "manual_staff",
        paymentVerificationStatus: "approved",
        updatedAt: now,
      })
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .returning();

    const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
    return { status: 200 as const, data: { ...order, items } };
  });

  if ("error" in outcome) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }

  res.json(outcome.data);
};

const rejectUpiPayment: RequestHandler = async (req, res) => {
  const user = req.user!;
  const orderId = parseInt(String(req.params.orderId));

  const outcome = await db.transaction(async (tx) => {
    const [hint] = await tx
      .select({
        sessionId: orders.sessionId,
        hotelStaySessionId: orders.hotelStaySessionId,
      })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .limit(1);

    if (hint?.hotelStaySessionId !== null && hint?.hotelStaySessionId !== undefined) {
      await tx
        .select({ id: hotelStaySessions.id })
        .from(hotelStaySessions)
        .where(eq(hotelStaySessions.id, hint.hotelStaySessionId))
        .for("update");
    }
    if (hint?.sessionId !== null && hint?.sessionId !== undefined) {
      await tx
        .select({ id: tableSessions.id })
        .from(tableSessions)
        .where(eq(tableSessions.id, hint.sessionId))
        .for("update");
    }

    const [existing] = await tx
      .select({
        id: orders.id,
        status: orders.status,
        paymentMethod: orders.paymentMethod,
        tableId: orders.tableId,
        sessionId: orders.sessionId,
        hotelStaySessionId: orders.hotelStaySessionId,
      })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .limit(1)
      .for("update");

    if (!existing) return { status: 404 as const, error: "Order not found" };
    if (existing.status !== "awaiting_confirmation" || existing.paymentMethod !== "upi") {
      return { status: 400 as const, error: "Order is not pending UPI payment verification" };
    }

    const [order] = await tx
      .update(orders)
      .set({ status: "payment_failed", updatedAt: new Date() })
      .where(eq(orders.id, orderId))
      .returning();

    if (existing.sessionId !== null && existing.hotelStaySessionId !== null) {
      await reconcileOperationalStayDineInVisit({
        tx,
        restaurantId: user.restaurantId!,
        sessionId: existing.sessionId,
        actorType: "owner",
        userActorId: user.id,
      });
    } else if (existing.tableId) {
      await tx.update(restaurantTables).set({ isOccupied: false }).where(eq(restaurantTables.id, existing.tableId));
    }

    const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
    return { status: 200 as const, data: { ...order, items } };
  });

  if ("error" in outcome) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }
  res.json(outcome.data);
};

const getWhatsappBill: RequestHandler = async (req, res) => {
  const user = req.user!;
  const orderId = parseInt(String(req.params.orderId));

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
    .limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  const [restaurant] = await db.select().from(restaurants).where(eq(restaurants.id, user.restaurantId!)).limit(1);
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));

  let msg = `🧾 *Bill from ${restaurant?.name ?? "Restaurant"}*\n`;
  msg += `Order #${order.id} | ${order.tableNumber ? `Table: ${order.tableNumber}` : "Takeaway"}\n`;
  msg += `━━━━━━━━━━━━━━━━\n`;
  for (const item of items) {
    msg += `${item.quantity}x ${item.name} — ₹${item.unitPrice * item.quantity}\n`;
  }
  msg += `━━━━━━━━━━━━━━━━\n`;
  msg += `Subtotal: ₹${order.subtotal}\n`;
  if (order.tax > 0) msg += `Tax (${restaurant?.taxPercent ?? 5}%): ₹${order.tax}\n`;
  msg += `*Total: ₹${order.total}*\n`;
  if (restaurant?.upiId) {
    msg += `\nPay via UPI: *${restaurant.upiId}*\n`;
  }
  msg += `\n📸 After payment, please *reply with your payment screenshot* so we can verify it instantly.\n`;
  msg += `\nThank you for dining with us! 🙏`;

  const rawPhone = order.customerPhone.replace(/\D/g, "");
  const phone = rawPhone.startsWith("91") && rawPhone.length === 12
    ? rawPhone
    : rawPhone.length === 10
      ? `91${rawPhone}`
      : rawPhone;
  const url = `https://wa.me/${phone}?text=${encodeURIComponent(msg)}`;

  res.json({ url, message: msg });
};

// ─── Table label helper ───────────────────────────────────────────────────────
// Derives a display label from the table numbers across all orders in a session.
// Single table  → "T2"
// Multiple tables → "T2, T6"  (sorted, deduplicated)
// No table numbers found → falls back to the session-row's tableNumber column.
function deriveTableLabel(
  sessionOrders: Array<{ tableNumber: string | null }>,
  sessionTableNumber: string | null,
): string | null {
  const tables = [
    ...new Set(
      sessionOrders
        .map((o) => o.tableNumber)
        .filter((t): t is string => t !== null && t.trim() !== ""),
    ),
  ].sort();
  if (tables.length === 0) return sessionTableNumber;
  return tables.join(", ");
}

// ─── Bill image generator (server-side) ──────────────────────────────────────
// Produces a 600×N pixel PNG payment bill with embedded UPI QR code using sharp.
// No browser Canvas needed — runs entirely on the server.

interface BillItem { name: string; quantity: number; unitPrice: number; isVeg: boolean }

async function generateBillPng(opts: {
  restaurantName: string;
  orderId: number;
  tableNumber: string | null;
  customerName: string;
  items: BillItem[];
  subtotal: number;
  tax: number;
  total: number;
  qrPngBuffer: Buffer;
}): Promise<Buffer> {
  const W = 600;
  const ITEM_H = 28;
  const itemsH = opts.items.length * ITEM_H;
  const H = 680 + itemsH;

  const svgLines: string[] = [];

  const line = (x1: number, y1: number, x2: number, y2: number) =>
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#E5E7EB" stroke-width="1"/>`;

  const text = (x: number, y: number, content: string, opts: {
    size?: number; weight?: string; fill?: string; anchor?: string
  } = {}) => {
    const { size = 15, weight = "normal", fill = "#111827", anchor = "start" } = opts;
    const escaped = content
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    return `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}" font-family="Arial,sans-serif">${escaped}</text>`;
  };

  svgLines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">`);

  // White background
  svgLines.push(`<rect width="${W}" height="${H}" fill="#FFFFFF"/>`);

  // Orange header
  svgLines.push(`<rect width="${W}" height="86" fill="#F97316"/>`);
  svgLines.push(text(W / 2, 52, opts.restaurantName, { size: 26, weight: "bold", fill: "#FFFFFF", anchor: "middle" }));
  svgLines.push(text(W / 2, 76, "Payment Bill", { size: 13, fill: "#FED7AA", anchor: "middle" }));

  let y = 120;

  // Title
  svgLines.push(text(W / 2, y, "Payment Bill", { size: 22, weight: "bold", fill: "#111827", anchor: "middle" }));
  y += 32;

  // Order meta
  svgLines.push(text(40, y, `Order #${opts.orderId}`, { size: 14, fill: "#6B7280" }));
  if (opts.tableNumber) {
    svgLines.push(text(W - 40, y, `Table: ${opts.tableNumber}`, { size: 14, fill: "#6B7280", anchor: "end" }));
  }
  y += 24;
  svgLines.push(text(40, y, `Customer: ${opts.customerName}`, { size: 14, fill: "#6B7280" }));
  y += 28;

  // Divider
  svgLines.push(line(40, y, W - 40, y));
  y += 24;

  // Items header
  svgLines.push(text(40, y, "Items Ordered", { size: 15, weight: "bold", fill: "#374151" }));
  y += 10;

  // Item rows
  for (const item of opts.items) {
    y += ITEM_H;
    const dotColor = item.isVeg ? "#22C55E" : "#EF4444";
    svgLines.push(`<circle cx="50" cy="${y - 5}" r="5" fill="${dotColor}"/>`);
    svgLines.push(text(64, y, `${item.quantity}\u00D7 ${item.name}`, { size: 14, fill: "#111827" }));
    svgLines.push(text(W - 40, y, `\u20B9${item.unitPrice * item.quantity}`, { size: 14, fill: "#111827", anchor: "end" }));
  }
  y += 24;

  // Divider
  svgLines.push(line(40, y, W - 40, y));
  y += 28;

  // Subtotal / tax / total
  if (opts.tax > 0) {
    svgLines.push(text(40, y, "Subtotal", { size: 14, fill: "#6B7280" }));
    svgLines.push(text(W - 40, y, `\u20B9${opts.subtotal}`, { size: 14, fill: "#6B7280", anchor: "end" }));
    y += 24;
    svgLines.push(text(40, y, "Tax", { size: 14, fill: "#6B7280" }));
    svgLines.push(text(W - 40, y, `\u20B9${opts.tax}`, { size: 14, fill: "#6B7280", anchor: "end" }));
    y += 24;
    svgLines.push(line(40, y, W - 40, y));
    y += 20;
  }

  svgLines.push(text(40, y, "Total", { size: 20, weight: "bold", fill: "#111827" }));
  svgLines.push(text(W - 40, y, `\u20B9${opts.total}`, { size: 22, weight: "bold", fill: "#F97316", anchor: "end" }));
  y += 44;

  // QR label
  svgLines.push(text(W / 2, y, "Scan QR Code to Pay", { size: 17, weight: "bold", fill: "#374151", anchor: "middle" }));
  y += 18;

  // QR placeholder (replaced below with actual PNG embed)
  const QR_SIZE = 220;
  const qrX = (W - QR_SIZE) / 2;
  svgLines.push(`<rect x="${qrX - 10}" y="${y - 4}" width="${QR_SIZE + 20}" height="${QR_SIZE + 20}" rx="12" fill="#FFFFFF" stroke="#E5E7EB"/>`);
  // Mark position for QR overlay: store y in a sentinel comment
  svgLines.push(`<!--QR:${qrX}:${y + 4}:${QR_SIZE}-->`);
  y += QR_SIZE + 32;

  // Footer
  svgLines.push(text(W / 2, y, "After payment, reply with your payment screenshot", { size: 13, fill: "#6B7280", anchor: "middle" }));
  y += 20;
  svgLines.push(text(W / 2, y, `Reference: Order#${opts.orderId}`, { size: 13, fill: "#6B7280", anchor: "middle" }));
  y += 28;

  // Thank-you strip
  svgLines.push(`<rect x="0" y="${H - 44}" width="${W}" height="44" fill="#FFF7ED"/>`);
  svgLines.push(text(W / 2, H - 16, "Thank you for dining with us!", { size: 14, fill: "#EA580C", anchor: "middle" }));

  svgLines.push("</svg>");

  const svgStr = svgLines.join("\n");

  // Extract QR position from sentinel comment
  const qrMatch = svgStr.match(/<!--QR:(\d+\.?\d*):(\d+\.?\d*):(\d+\.?\d*)-->/);
  const qrLeft = qrMatch ? Number(qrMatch[1]) : qrX;
  const qrTop  = qrMatch ? Number(qrMatch[2]) : 118 + 32 + 24 + 28 + 28 + 24 + itemsH + 24 + 28 + 44 + 18;

  // Composite: SVG base + QR PNG overlay
  const svgBuffer = Buffer.from(svgStr, "utf-8");

  const png = await sharp(svgBuffer)
    .resize(W, H)
    .composite([{
      input: await sharp(opts.qrPngBuffer).resize(QR_SIZE, QR_SIZE).toBuffer(),
      top: Math.round(qrTop),
      left: Math.round(qrLeft),
    }])
    .png()
    .toBuffer();

  return png;
}

// ─── Bill HTML helpers ────────────────────────────────────────────────────────

function buildSiteUrl(): string {
  return (
    process.env["SITE_URL"]?.trim() ||
    (() => {
      const d = process.env["REPLIT_DOMAINS"]?.split(",")[0]?.trim();
      return d ? `https://${d}` : null;
    })() ||
    (process.env["REPLIT_DEV_DOMAIN"]
      ? `https://${process.env["REPLIT_DEV_DOMAIN"]}`
      : `http://localhost:${process.env["PORT"] ?? 8080}`)
  );
}

const BILL_CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
         background: #fff8f0; min-height: 100vh; display: flex; flex-direction: column;
         align-items: center; justify-content: center; padding: 20px; color: #1a1a1a; }
  .card { background: #fff; border-radius: 16px; padding: 24px; max-width: 480px;
          width: 100%; box-shadow: 0 4px 24px rgba(0,0,0,.08); }
  .header { text-align: center; margin-bottom: 16px; }
  .header h1 { font-size: 18px; font-weight: 700; color: #1a1a1a; }
  .header p { font-size: 13px; color: #888; margin-top: 4px; }
  .bill-img { width: 100%; height: auto; border-radius: 8px; display: block; }
  .hint { text-align: center; margin-top: 16px; font-size: 13px; color: #666; line-height: 1.5; }
  .brand { text-align: center; margin-top: 24px; font-size: 11px; color: #ccc; }
  .icon { font-size: 48px; margin-bottom: 16px; text-align: center; }
  .sub { font-size: 15px; color: #555; line-height: 1.5; margin-bottom: 12px; text-align: center; }
  .meta { font-size: 13px; color: #888; margin-top: 4px; text-align: center; }`;

function renderBillPage(
  imageUrl: string,
  restaurantName: string,
  orderId: number,
  tableNumber: string | null,
): string {
  const tableText = tableNumber ? ` · Table ${tableNumber}` : "";
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const safeRestaurant = esc(restaurantName);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Payment Bill — ${safeRestaurant}</title>
  <meta property="og:title" content="Payment Bill — ${safeRestaurant}" />
  <meta property="og:description" content="Order #${orderId}${tableText} — Scan the QR code to pay instantly" />
  <meta property="og:image" content="${esc(imageUrl)}" />
  <meta property="og:image:type" content="image/png" />
  <meta property="og:image:width" content="600" />
  <meta property="og:type" content="website" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="Payment Bill — ${safeRestaurant}" />
  <meta name="twitter:image" content="${esc(imageUrl)}" />
  <style>${BILL_CSS}</style>
</head>
<body>
  <div class="card">
    <div class="header">
      <h1>Payment Bill</h1>
      <p>${safeRestaurant}${tableText}</p>
    </div>
    <img class="bill-img" src="${esc(imageUrl)}" alt="Payment Bill" />
    <p class="hint">Scan the QR code in the bill to pay instantly.<br>The amount is already pre-filled.</p>
  </div>
  <p class="brand">Powered by Bitebend</p>
</body>
</html>`;
}

function renderBillError(result: BillResult): { statusCode: number; html: string } {
  const isExpired = result.status === "expired";
  const statusCode = isExpired ? 410 : 404;
  const title = isExpired ? "Bill Expired" : "Bill Not Found";
  const restaurantName = isExpired ? result.context.restaurantName : "";
  const orderId = isExpired ? result.context.orderId : null;
  const tableNumber = isExpired ? result.context.tableNumber : null;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} — Bitebend</title>
  <style>${BILL_CSS}</style>
</head>
<body>
  <div class="card">
    <div class="icon">${isExpired ? "&#x23F1;&#xFE0F;" : "&#x1F50D;"}</div>
    <h1 style="text-align:center;font-size:22px;font-weight:700;margin-bottom:8px">${title}</h1>
    <p class="sub">${
      isExpired
        ? `This payment bill from <strong>${restaurantName}</strong> has expired. Bills are valid for 24 hours. Please ask staff to resend it.`
        : "This bill link is invalid or has already been removed."
    }</p>
    ${orderId ? `<p class="meta">Order #${orderId}</p>` : ""}
    ${tableNumber ? `<p class="meta">Table: ${tableNumber}</p>` : ""}
  </div>
  <p class="brand">Powered by Bitebend</p>
</body>
</html>`;
  return { statusCode, html };
}

// ─── GET /api/bills/:token ─────────────────────────────────────────────────────
// Public — serves an OpenGraph-tagged HTML page with the bill image.
// WhatsApp scrapes this URL and shows a rich card preview in chat.
const serveBillPage: RequestHandler = async (req, res) => {
  const token = String(req.params.token);
  const result = await getBillByToken(token);

  if (result.status === "ok") {
    const imageUrl = `${buildSiteUrl()}/api/bills/${token}/image`;
    res.setHeader("Content-Type", "text/html; charset=utf-8")
       .setHeader("Cache-Control", "public, max-age=3600")
       .send(renderBillPage(imageUrl, result.context.restaurantName, result.context.orderId, result.context.tableNumber));
    return;
  }

  const { statusCode, html } = renderBillError(result);
  res.status(statusCode).setHeader("Content-Type", "text/html; charset=utf-8").send(html);
};

// ─── GET /api/bills/:token/image ──────────────────────────────────────────────
// Public — serves the raw PNG. Used as og:image src and for direct image access.
const serveBillImageRaw: RequestHandler = async (req, res) => {
  const token = String(req.params.token);
  const result = await getBillByToken(token);

  if (result.status === "ok") {
    res.setHeader("Content-Type", "image/png")
       .setHeader("Cache-Control", "public, max-age=3600")
       .setHeader("Content-Disposition", `inline; filename="bill.png"`)
       .end(result.png);
    return;
  }

  if (result.status === "expired") {
    res.status(410).json({ error: "Bill expired" });
    return;
  }
  res.status(404).json({ error: "Bill not found" });
};

// ─── GET /api/b/:shortId ──────────────────────────────────────────────────────
// Public — short URL used in WhatsApp messages (e.g. /api/b/a1b2c3d4e5).
// Serves the same OpenGraph HTML page as /api/bills/:token.
const serveBillShort: RequestHandler = async (req, res) => {
  const shortId = String(req.params.shortId);
  const result = await getBillByShortId(shortId);

  if (result.status === "ok") {
    const imageUrl = `${buildSiteUrl()}/api/bills/${result.context.token}/image`;
    res.setHeader("Content-Type", "text/html; charset=utf-8")
       .setHeader("Cache-Control", "public, max-age=3600")
       .send(renderBillPage(imageUrl, result.context.restaurantName, result.context.orderId, result.context.tableNumber));
    return;
  }

  const { statusCode, html } = renderBillError(result);
  res.status(statusCode).setHeader("Content-Type", "text/html; charset=utf-8").send(html);
};

// ─── GET /owner/orders/:orderId/bill ─────────────────────────────────────────
// Generates a payment bill PNG on the server, stores it persistently with a
// 24-hour signed token, and returns a public billUrl + WhatsApp deep-link.
// No file download on the restaurant device. Rate-limited to 5 sends/order/day.
const getBill: RequestHandler = async (req, res) => {
  const user = req.user!;
  const orderId = parseInt(String(req.params.orderId));

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
    .limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  const [restaurant] = await db.select().from(restaurants).where(eq(restaurants.id, user.restaurantId!)).limit(1);
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));

  // UPI QR payload — auto-fills amount in GPay / PhonePe / Paytm.
  // Amount is formatted with toFixed(2) to match PaymentBillView's generateUPILink()
  // so both QR codes encode identical payloads (e.g. "249.10" not "249.1").
  const upiId = restaurant?.upiId ?? "";
  const qrPayload = upiId
    ? `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(restaurant?.name ?? "")}&am=${Number(order.total).toFixed(2)}&tn=${encodeURIComponent(`Order#${order.id}`)}&cu=INR`
    : `Order #${order.id} | Total: Rs.${Number(order.total).toFixed(2)}`;

  const qrPngBuffer = await QRCode.toBuffer(qrPayload, { width: 400, margin: 2, errorCorrectionLevel: "H", type: "png" });

  const billPng = await generateBillPng({
    restaurantName: restaurant?.name ?? "Restaurant",
    orderId: order.id,
    tableNumber: order.tableNumber ?? null,
    customerName: order.customerName,
    items: items.map((i) => ({ name: i.name, quantity: i.quantity, unitPrice: i.unitPrice, isVeg: i.isVeg ?? true })),
    subtotal: order.subtotal,
    tax: order.tax,
    total: order.total,
    qrPngBuffer,
  });

  // Persist PNG + metadata; throws on rate limit or cooldown
  let token: string;
  let shortId: string;
  try {
    ({ token, shortId } = await storeBill(billPng, orderId, user.restaurantId!));
  } catch (err) {
    if (err instanceof BillRateLimitError || err instanceof BillCooldownError) {
      res.status(429).json({ error: err.message });
      return;
    }
    throw err;
  }

  const siteUrl = buildSiteUrl();
  // Short URL goes in the WhatsApp message; full token URL used for OG image
  const shortUrl = `${siteUrl}/api/b/${shortId}`;
  const billUrl = `${siteUrl}/api/bills/${token}`;

  req.log.info({ orderId, restaurantId: user.restaurantId, shortId }, "bill_send_attempted");

  const { whatsappUrl, message } = sendPaymentBill({
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    restaurantName: restaurant?.name ?? "Restaurant",
    tableNumber: order.tableNumber ?? null,
    orderId: order.id,
    total: order.total,
    upiId: upiId || null,
    billUrl: shortUrl,
  });

  // Caption sent alongside the bill PNG when the bridge is connected.
  // Keeps the shortUrl so the customer can open the hosted bill if needed.
  const mediaCaption = [
    `🧾 *${restaurant?.name ?? "Restaurant"}*`,
    `Order #${order.id} · Amount: ₹${Number(order.total).toFixed(2)}`,
    `Scan the QR code in this bill to pay via GPay, PhonePe or any UPI app.`,
    ``,
    shortUrl,
  ].join("\n");

  // Delivery priority:
  //   1. Bridge connected → send PNG bill as image attachment with caption
  //   2. Bridge connected but media failed → send text-only message via bridge
  //   3. Bridge unavailable → wa.me deeplink (manual WhatsApp open by staff)
  let sentViaBridge = await tryBridgeSendMedia(
    user.restaurantId!,
    order.customerPhone,
    billPng.toString("base64"),
    mediaCaption,
  );

  if (!sentViaBridge) {
    sentViaBridge = await tryBridgeSend(
      user.restaurantId!,
      order.customerPhone,
      message,
    );
  }

  req.log.info(
    { orderId, restaurantId: user.restaurantId, shortId, sentViaBridge },
    "bill_send_success",
  );

  res.json({
    billUrl: shortUrl,
    whatsappUrl,
    message,
    total: order.total,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    restaurantName: restaurant?.name ?? "Restaurant",
    tableNumber: order.tableNumber ?? null,
    imageUrl: `${billUrl}/image`,
    // deliveryMethod tells the portal how the message was dispatched
    deliveryMethod: sentViaBridge ? "bridge" : "deeplink",
    sent: sentViaBridge,
  });
};

// ─── POST /owner/orders/:orderId/verify-payment ───────────────────────────────
// Owner uploads a payment screenshot on behalf of the customer (manual OCR trigger).
const verifyOrderPayment: RequestHandler = async (req, res) => {
  const user = req.user!;
  const orderId = parseInt(String(req.params.orderId));

  const { screenshotBase64, mimeType = "image/jpeg" } = req.body as {
    screenshotBase64?: string;
    mimeType?: string;
  };

  if (!screenshotBase64) {
    res.status(400).json({ error: "screenshotBase64 is required" });
    return;
  }

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
    .limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  if (order.paymentStatus === "paid") {
    res.json({ alreadyPaid: true, ocrConfigured: true, matched: true, confidence: 100 });
    return;
  }

  if (!isOcrConfigured()) {
    await db
      .update(orders)
      .set({
        paymentScreenshotUrl: screenshotBase64,
        paymentVerificationStatus: "manual_review",
        paymentStatus: "manual_review",
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderId));
    res.json({ ocrConfigured: false, matched: false, confidence: 0 });
    return;
  }

  const ocrResult = await extractPaymentData(screenshotBase64, mimeType);
  const match = matchPayment(ocrResult, order.total);
  const newPaymentStatus = match.matched ? "paid" : "manual_review";
  const newVerificationStatus = match.matched ? "ai_verified" : "manual_review";

  await db
    .update(orders)
    .set({
      paymentScreenshotUrl: screenshotBase64,
      paymentOcrData: JSON.stringify(ocrResult),
      paymentVerificationStatus: newVerificationStatus,
      paymentStatus: newPaymentStatus,
      updatedAt: new Date(),
    })
    .where(eq(orders.id, orderId));

  req.log.info(
    { orderId, matched: match.matched, confidence: ocrResult.confidence },
    "Owner triggered payment verification",
  );

  res.json({
    ocrConfigured: true,
    matched: match.matched,
    paymentStatus: newPaymentStatus,
    confidence: ocrResult.confidence,
    utr: ocrResult.utr,
    amount: ocrResult.amount,
    reason: match.reason,
  });
};

// ─── PATCH /owner/orders/:orderId/approve-payment ────────────────────────────
const approvePayment: RequestHandler = async (req, res) => {
  const user = req.user!;
  const orderId = parseInt(String(req.params.orderId));

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
    .limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  const now = new Date();
  await db
    .update(orders)
    .set({
      paymentStatus: "paid",
      paymentVerificationStatus: "approved",
      verificationMethod: "manual_staff",
      verifiedBy: user.id,
      verifiedAt: now,
      paidAt: now,
      updatedAt: now,
    })
    .where(eq(orders.id, orderId));

  req.log.info({ orderId, userId: user.id }, "Payment manually approved");
  res.json({ success: true });
};

// ─── POST /owner/orders/:orderId/confirm-staff-payment ───────────────────────
// Staff confirms customer paid by showing payment confirmation at counter.
// Works for awaiting_verification (Path B) and manual_review (low-confidence OCR).
const confirmStaffPayment: RequestHandler = async (req, res) => {
  const user = req.user!;
  const orderId = parseInt(String(req.params.orderId));
  const { utr, notes } = req.body as { utr?: string; notes?: string };

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
    .limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  if (order.paymentStatus === "paid") {
    res.json({ success: true, alreadyPaid: true });
    return;
  }

  const now = new Date();
  await db
    .update(orders)
    .set({
      paymentStatus: "paid",
      paymentVerificationStatus: "approved",
      verificationMethod: "manual_staff",
      verifiedBy: user.id,
      verifiedAt: now,
      paidAt: now,
      paymentOcrData: JSON.stringify({ source: "manual_staff", utr: utr ?? null, notes: notes ?? null }),
      updatedAt: now,
    })
    .where(eq(orders.id, orderId));

  req.log.info(
    { event: "manual_payment_verified", orderId, userId: user.id, utr: utr ?? null },
    "manual_payment_verified: staff confirmed payment at counter",
  );
  res.json({ success: true });
};

// ─── PATCH /owner/orders/:orderId/reject-payment ─────────────────────────────
const rejectPayment: RequestHandler = async (req, res) => {
  const user = req.user!;
  const orderId = parseInt(String(req.params.orderId));

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
    .limit(1);
  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  await db
    .update(orders)
    .set({ paymentStatus: "unpaid", paymentVerificationStatus: "rejected", updatedAt: new Date() })
    .where(eq(orders.id, orderId));

  req.log.info(
    { event: "manual_payment_rejected", orderId, userId: user.id },
    "manual_payment_rejected: staff rejected payment screenshot",
  );
  res.json({ success: true });
};

// ─── Customer Analytics ───────────────────────────────────────────────────────

const HIGH_VALUE_THRESHOLD = 2000;

const getCustomerAnalytics: RequestHandler = async (req, res) => {
  const user = req.user!;
  const rid = user.restaurantId;

  const empty = {
    summary: { totalCustomers: 0, repeatCustomers: 0, repeatRate: 0, avgSpend: 0, newLast7Days: 0, inactiveCount: 0 },
    segments: [
      { label: "New", key: "new", count: 0, revenue: 0 },
      { label: "Repeat", key: "repeat", count: 0, revenue: 0 },
      { label: "Loyal", key: "loyal", count: 0, revenue: 0 },
      { label: "High Value", key: "highValue", count: 0, revenue: 0 },
    ],
    growth: [], spending: [],
    repeatBehavior: { avgOrdersPerCustomer: 0, repeatRate: 0, avgDaysBetween: 0 },
    topCustomers: [], inactiveList: [],
  };
  if (!rid) { res.json(empty); return; }

  const { startDate, endDate, orderType } = req.query as Record<string, string | undefined>;

  const conditions: ReturnType<typeof eq>[] = [eq(orders.restaurantId, rid) as ReturnType<typeof eq>];
  if (startDate) (conditions as Parameters<typeof and>[0][]) .push(gte(orders.createdAt, new Date(startDate)) as ReturnType<typeof eq>);
  if (endDate) (conditions as Parameters<typeof and>[0][]).push(lte(orders.createdAt, new Date(`${endDate}T23:59:59`)) as ReturnType<typeof eq>);

  const allOrders = await db
    .select({
      customerPhone: orders.customerPhone,
      customerName: orders.customerName,
      total: orders.total,
      createdAt: orders.createdAt,
      tableId: orders.tableId,
    })
    .from(orders)
    .where(and(...conditions));

  const filtered = orderType === "dine-in"
    ? allOrders.filter((o) => o.tableId !== null)
    : orderType === "takeaway"
      ? allOrders.filter((o) => o.tableId === null)
      : allOrders;

  type CustEntry = {
    phone: string; name: string;
    totalOrders: number; totalSpent: number;
    firstOrder: Date; lastOrder: Date;
    orderDates: Date[];
  };

  const custMap = new Map<string, CustEntry>();
  for (const o of filtered) {
    const key = o.customerPhone;
    if (!custMap.has(key)) {
      custMap.set(key, { phone: o.customerPhone, name: o.customerName, totalOrders: 0, totalSpent: 0, firstOrder: o.createdAt, lastOrder: o.createdAt, orderDates: [] });
    }
    const c = custMap.get(key)!;
    c.totalOrders++;
    c.totalSpent += o.total;
    if (o.createdAt < c.firstOrder) c.firstOrder = o.createdAt;
    if (o.createdAt > c.lastOrder) c.lastOrder = o.createdAt;
    c.orderDates.push(o.createdAt);
  }

  const customers = [...custMap.values()];
  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const totalCustomers = customers.length;
  const repeatCustomers = customers.filter((c) => c.totalOrders >= 2).length;
  const totalRevenue = customers.reduce((s, c) => s + c.totalSpent, 0);
  const avgSpend = totalCustomers > 0 ? Math.round(totalRevenue / totalCustomers) : 0;
  const newLast7Days = customers.filter((c) => c.firstOrder >= sevenDaysAgo).length;
  const inactiveCount = customers.filter((c) => c.lastOrder < sevenDaysAgo).length;
  const repeatRate = totalCustomers > 0 ? Math.round((repeatCustomers / totalCustomers) * 100) : 0;

  const seg = { new: { count: 0, revenue: 0 }, repeat: { count: 0, revenue: 0 }, loyal: { count: 0, revenue: 0 }, highValue: { count: 0, revenue: 0 } };
  for (const c of customers) {
    if (c.totalOrders === 1) { seg.new.count++; seg.new.revenue += c.totalSpent; }
    else if (c.totalOrders <= 5) { seg.repeat.count++; seg.repeat.revenue += c.totalSpent; }
    else { seg.loyal.count++; seg.loyal.revenue += c.totalSpent; }
    if (c.totalSpent >= HIGH_VALUE_THRESHOLD) { seg.highValue.count++; seg.highValue.revenue += c.totalSpent; }
  }

  const growthMap = new Map<string, number>();
  for (const c of customers) {
    if (c.firstOrder >= thirtyDaysAgo) {
      const dk = c.firstOrder.toISOString().slice(0, 10);
      growthMap.set(dk, (growthMap.get(dk) ?? 0) + 1);
    }
  }
  const growth = [...growthMap.entries()]
    .map(([date, newCustomers]) => ({ date, newCustomers }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const spending = [
    { label: "Low (< ₹500)", count: customers.filter((c) => c.totalSpent < 500).length },
    { label: "Mid (₹500–₹2k)", count: customers.filter((c) => c.totalSpent >= 500 && c.totalSpent <= 2000).length },
    { label: "High (> ₹2k)", count: customers.filter((c) => c.totalSpent > 2000).length },
  ];

  const avgOrdersPerCustomer = totalCustomers > 0
    ? Math.round((customers.reduce((s, c) => s + c.totalOrders, 0) / totalCustomers) * 10) / 10 : 0;

  const multi = customers.filter((c) => c.orderDates.length >= 2);
  let avgDaysBetween = 0;
  if (multi.length > 0) {
    const total = multi.reduce((sum, c) => {
      const sorted = [...c.orderDates].sort((a, b) => a.getTime() - b.getTime());
      return sum + (sorted[sorted.length - 1].getTime() - sorted[0].getTime()) / (86400000 * (sorted.length - 1));
    }, 0);
    avgDaysBetween = Math.round(total / multi.length);
  }

  const topCustomers = [...customers]
    .sort((a, b) => b.totalSpent - a.totalSpent).slice(0, 10)
    .map((c) => ({ phone: c.phone, name: c.name, totalOrders: c.totalOrders, totalSpent: c.totalSpent, lastOrderAt: c.lastOrder.toISOString() }));

  const inactiveList = customers
    .filter((c) => c.lastOrder < sevenDaysAgo)
    .sort((a, b) => b.totalOrders - a.totalOrders).slice(0, 20)
    .map((c) => ({ phone: c.phone, name: c.name, totalOrders: c.totalOrders, totalSpent: c.totalSpent, lastOrderAt: c.lastOrder.toISOString() }));

  res.json({
    summary: { totalCustomers, repeatCustomers, repeatRate, avgSpend, newLast7Days, inactiveCount },
    segments: [
      { label: "New", key: "new", ...seg.new },
      { label: "Repeat", key: "repeat", ...seg.repeat },
      { label: "Loyal", key: "loyal", ...seg.loyal },
      { label: "High Value", key: "highValue", ...seg.highValue },
    ],
    growth, spending,
    repeatBehavior: { avgOrdersPerCustomer, repeatRate, avgDaysBetween },
    topCustomers, inactiveList,
  });
};

// ─── Stats ────────────────────────────────────────────────────────────────────

// ─── Sessions: table session summary with embedded orders ─────────────────────

const listSessions: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.json([]); return; }

  const { status, sessionType, floorId, roomId, paymentFilter, staySessionId } = req.query as {
    status?: string;
    sessionType?: string;
    floorId?: string;
    roomId?: string;
    paymentFilter?: string;
    staySessionId?: string;
  };

  const parsedFloorId = floorId ? parseInt(floorId) : NaN;
  const parsedRoomId = roomId ? parseInt(roomId) : NaN;
  const parsedStayId = staySessionId ? parseInt(staySessionId) : NaN;

  const sessionRows = await db
    .select()
    .from(tableSessions)
    .where(
      and(
        eq(tableSessions.restaurantId, user.restaurantId),
        status && status !== "all"
          ? eq(tableSessions.status, status as "active" | "awaiting_payment" | "awaiting_verification" | "paid" | "closed")
          : undefined,
        sessionType && (sessionType === "dine_in" || sessionType === "takeaway" || sessionType === "room_service")
          ? eq(tableSessions.sessionType, sessionType)
          : undefined,
        !isNaN(parsedFloorId) ? eq(tableSessions.hotelFloorId, parsedFloorId) : undefined,
        !isNaN(parsedRoomId) ? eq(tableSessions.hotelRoomId, parsedRoomId) : undefined,
        !isNaN(parsedStayId) ? eq(tableSessions.hotelStaySessionId, parsedStayId) : undefined,
      ),
    )
    .orderBy(desc(tableSessions.createdAt));

  if (sessionRows.length === 0) { res.json([]); return; }

  const sessionIds = sessionRows.map((s) => s.id);

  const [sessionOrders, billRows, staffRows] = await Promise.all([
    db.select().from(orders).where(inArray(orders.sessionId, sessionIds)).orderBy(desc(orders.createdAt)),
    db.select().from(sessionBills).where(
      and(inArray(sessionBills.sessionId, sessionIds), ne(sessionBills.status, "cancelled" as const))
    ).orderBy(desc(sessionBills.createdAt)),
    db.select({
      id: restaurantStaff.id,
      name: restaurantStaff.name,
      role: restaurantStaff.role,
      isActive: restaurantStaff.isActive,
    }).from(restaurantStaff).where(eq(restaurantStaff.restaurantId, user.restaurantId)),
  ]);

  const staffMap = new Map(staffRows.map((s) => [s.id, s]));

  const orderIds = sessionOrders.map((o) => o.id);
  const allItems = orderIds.length > 0
    ? await db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds))
    : [];

  const itemsByOrder = new Map<number, typeof allItems>();
  for (const item of allItems) {
    if (!itemsByOrder.has(item.orderId)) itemsByOrder.set(item.orderId, []);
    itemsByOrder.get(item.orderId)!.push(item);
  }

  const ordersWithItems = sessionOrders.map((o) => {
    const waiter = o.assignedWaiterId ? staffMap.get(o.assignedWaiterId) : null;
    return {
      ...o,
      paymentScreenshotUrl: null,
      hasScreenshot: !!o.paymentScreenshotUrl,
      items: itemsByOrder.get(o.id) ?? [],
      assignedWaiterName: waiter ? waiter.name : null,
      isWaiterInactive: waiter ? !waiter.isActive : false,
    };
  });

  const ordersBySession = new Map<number, typeof ordersWithItems>();
  for (const o of ordersWithItems) {
    if (o.sessionId !== null) {
      if (!ordersBySession.has(o.sessionId)) ordersBySession.set(o.sessionId, []);
      ordersBySession.get(o.sessionId)!.push(o);
    }
  }

  const billBySession = new Map<number, typeof billRows[0]>();
  for (const bill of billRows) {
    if (!billBySession.has(bill.sessionId)) billBySession.set(bill.sessionId, bill);
  }

  const formattedSessions = sessionRows.map((session) => {
      const sessionOrdersList = ordersBySession.get(session.id) ?? [];
      const itemCount = sessionOrdersList.reduce(
        (sum, o) => sum + o.items.reduce((s, item) => s + item.quantity, 0),
        0,
      );
      const totalAmount = sessionOrdersList.reduce((sum, o) => sum + o.total, 0);
      const bill = billBySession.get(session.id) ?? null;
      const sessionWaiter = session.assignedWaiterId ? staffMap.get(session.assignedWaiterId) : null;
      const payableSessionOrders = sessionOrdersList.filter(
        (o) => o.status !== "cancelled" && o.status !== "payment_failed",
      );
      const isStayLinkedSession =
        session.hotelStaySessionId !== null || session.sessionType === "room_service";
      const allPayablePaid =
        sessionOrdersList.length > 0 &&
        payableSessionOrders.every((o) => o.paymentStatus === "paid");
      const isPaid = isStayLinkedSession
        ? session.status === "paid" || bill?.status === "paid" || allPayablePaid
        : session.status === "paid" ||
          session.status === "closed" ||
          bill?.status === "paid" ||
          allPayablePaid;

      return {
        id: session.id,
        tableNumber: session.tableNumber ?? null,
        sessionType: session.sessionType,
        customerPhone: session.customerPhone ?? null,
        status: session.status,
        hotelStaySessionId: session.hotelStaySessionId ?? null,
        hotelRoomId: session.hotelRoomId ?? null,
        hotelFloorId: session.hotelFloorId ?? null,
        roomNumber: session.roomNumber ?? null,
        floorName: session.floorName ?? null,
        isPaidSession: isPaid,
        createdAt: session.createdAt.toISOString(),
        updatedAt: session.updatedAt.toISOString(),
        assignedWaiterId: session.assignedWaiterId ?? null,
        assignedWaiterName: sessionWaiter ? sessionWaiter.name : null,
        isWaiterInactive: sessionWaiter ? !sessionWaiter.isActive : false,
        orderCount: sessionOrdersList.length,
        itemCount,
        totalAmount,
        orders: sessionOrdersList,
        bill: bill ? {
          id: bill.id,
          sessionId: bill.sessionId,
          restaurantId: bill.restaurantId,
          billNumber: bill.billNumber,
          subtotal: bill.subtotal,
          tax: bill.tax,
          total: bill.total,
          status: bill.status,
          customerPhone: bill.customerPhone ?? null,
          sentAt: bill.sentAt?.toISOString() ?? null,
          hasScreenshot: !!bill.screenshotUrl,
          screenshotReceivedAt: bill.screenshotReceivedAt?.toISOString() ?? null,
          senderPhone: bill.senderPhone ?? null,
          phoneMismatch: bill.phoneMismatch,
          verifiedAt: bill.verifiedAt?.toISOString() ?? null,
          verifiedBy: bill.verifiedBy ?? null,
          createdAt: bill.createdAt.toISOString(),
          updatedAt: bill.updatedAt.toISOString(),
        } : null,
      };
    });

  const filteredSessions =
    paymentFilter === "paid"
      ? formattedSessions.filter((s) => s.isPaidSession)
      : paymentFilter === "pending"
        ? formattedSessions.filter((s) => !s.isPaidSession)
        : formattedSessions;

  res.json(filteredSessions);
};

const generateBill: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const sessionId = parseInt(String(req.params.sessionId));
  if (isNaN(sessionId)) { res.status(400).json({ error: "Invalid session ID" }); return; }

  const txOutcome = await db.transaction(async (tx) => {
    const [session] = await tx
      .select()
      .from(tableSessions)
      .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId!)))
      .for("update");

    if (!session) {
      return { ok: false as const, status: 404, error: "Session not found" };
    }

    if (session.sessionType === "room_service" || session.hotelStaySessionId !== null) {
      return {
        ok: false as const,
        status: 409,
        code: "STAY_SESSION_USES_CONSOLIDATED_BILLING",
        error: "Independent session bills cannot be generated for Room Service or stay-linked Hotel Dine-In sessions. All stay charges are billed under the guest's Hotel Stay at checkout.",
      };
    }

    if (session.status !== "active") {
      return { ok: false as const, status: 400, error: "Bill can only be generated for active sessions" };
    }

    const existingBills = await tx
      .select()
      .from(sessionBills)
      .where(and(eq(sessionBills.sessionId, sessionId), ne(sessionBills.status, "cancelled" as const)))
      .orderBy(asc(sessionBills.id))
      .for("update");

    if (existingBills.length > 0) {
      return {
        ok: false as const,
        status: 409,
        error: "An active bill already exists for this session",
        bill: existingBills[0],
      };
    }

    const sessionOrders = await tx
      .select()
      .from(orders)
      .where(eq(orders.sessionId, sessionId))
      .orderBy(asc(orders.id))
      .for("update");

    const payableOrders = sessionOrders.filter(
      (o) => o.status !== "cancelled" && o.status !== "payment_failed",
    );

    if (payableOrders.length === 0) {
      return { ok: false as const, status: 400, error: "No payable orders in this session" };
    }

    const incompleteOrders = payableOrders.filter((o) => o.status !== "completed");
    if (incompleteOrders.length > 0) {
      return { ok: false as const, status: 409, error: "All orders must be marked Completed before generating a bill." };
    }

    const subtotal = payableOrders.reduce((sum, o) => sum + o.subtotal, 0);
    const tax = payableOrders.reduce((sum, o) => sum + o.tax, 0);
    const total = payableOrders.reduce((sum, o) => sum + o.total, 0);

    if (total === 0) {
      return { ok: false as const, status: 400, error: "Cannot generate a ₹0 bill" };
    }

    const [inserted] = await tx
      .insert(sessionBills)
      .values({
        sessionId,
        restaurantId: user.restaurantId!,
        hotelStaySessionId: session.hotelStaySessionId ?? null,
        billNumber: `BILL-PENDING-${Date.now()}`,
        subtotal,
        tax,
        total,
        status: "generated",
        customerPhone: session.customerPhone ?? null,
      })
      .returning();

    const today = new Date();
    const dateStr = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, "0")}${String(today.getDate()).padStart(2, "0")}`;
    const billNumber = `BILL-${user.restaurantId}-${dateStr}-${inserted.id}`;

    const [finalBill] = await tx
      .update(sessionBills)
      .set({ billNumber, updatedAt: new Date() })
      .where(eq(sessionBills.id, inserted.id))
      .returning();

    await tx
      .update(tableSessions)
      .set({ status: "awaiting_payment", updatedAt: new Date() })
      .where(eq(tableSessions.id, sessionId));

    return { ok: true as const, bill: finalBill };
  });

  if (!txOutcome.ok) {
    res.status(txOutcome.status).json({
      error: txOutcome.error,
      ...("code" in txOutcome && txOutcome.code ? { code: txOutcome.code } : {}),
      ...("bill" in txOutcome && txOutcome.bill ? { bill: txOutcome.bill } : {}),
    });
    return;
  }

  const newBill = txOutcome.bill;
  logger.info({ sessionId, billId: newBill.id, billNumber: newBill.billNumber, total: newBill.total }, "Session bill generated");

  res.status(201).json({
    id: newBill.id,
    sessionId: newBill.sessionId,
    restaurantId: newBill.restaurantId,
    hotelStaySessionId: newBill.hotelStaySessionId ?? null,
    billNumber: newBill.billNumber,
    subtotal: newBill.subtotal,
    tax: newBill.tax,
    total: newBill.total,
    status: newBill.status,
    createdAt: newBill.createdAt.toISOString(),
    updatedAt: newBill.updatedAt.toISOString(),
  });
};

const getSessionBill: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const sessionId = parseInt(String(req.params.sessionId));
  if (isNaN(sessionId)) { res.status(400).json({ error: "Invalid session ID" }); return; }

  const [session] = await db
    .select()
    .from(tableSessions)
    .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId)));

  if (!session) { res.status(404).json({ error: "Session not found" }); return; }

  const bills = await db
    .select()
    .from(sessionBills)
    .where(and(eq(sessionBills.sessionId, sessionId), ne(sessionBills.status, "cancelled" as const)))
    .orderBy(desc(sessionBills.createdAt));

  if (bills.length === 0) { res.status(404).json({ error: "No bill found for this session" }); return; }

  const bill = bills[0];
  res.json({
    id: bill.id,
    sessionId: bill.sessionId,
    restaurantId: bill.restaurantId,
    billNumber: bill.billNumber,
    subtotal: bill.subtotal,
    tax: bill.tax,
    total: bill.total,
    status: bill.status,
    createdAt: bill.createdAt.toISOString(),
    updatedAt: bill.updatedAt.toISOString(),
  });
};

// ─── Sessions: send bill via WhatsApp ─────────────────────────────────────────

const sendSessionBill: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const sessionId = parseInt(String(req.params.sessionId));
  if (isNaN(sessionId)) { res.status(400).json({ error: "Invalid session ID" }); return; }

  // Load session + restaurant in parallel
  const [[session], [restaurant]] = await Promise.all([
    db.select().from(tableSessions)
      .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId))),
    db.select().from(restaurants).where(eq(restaurants.id, user.restaurantId)).limit(1),
  ]);

  if (!session) { res.status(404).json({ error: "Session not found" }); return; }
  if (session.sessionType === "room_service" || session.hotelStaySessionId !== null) {
    res.status(409).json({
      error: "Stay-linked sessions are billed under Hotel Stay checkout, not independent session bills.",
      code: "STAY_SESSION_USES_CONSOLIDATED_BILLING",
    });
    return;
  }
  if (!restaurant) { res.status(404).json({ error: "Restaurant not found" }); return; }

  // Load the active bill
  const [bill] = await db
    .select()
    .from(sessionBills)
    .where(and(
      eq(sessionBills.sessionId, sessionId),
      ne(sessionBills.status, "cancelled" as const),
    ))
    .orderBy(desc(sessionBills.createdAt))
    .limit(1);

  if (!bill) { res.status(404).json({ error: "No bill found for this session" }); return; }

  if (bill.status !== "generated" && bill.status !== "sent") {
    res.status(400).json({ error: `Cannot send bill in status '${bill.status}'` });
    return;
  }

  // Load orders in session to get customer phone + build message
  const sessionOrders = await db
    .select()
    .from(orders)
    .where(eq(orders.sessionId, sessionId))
    .orderBy(desc(orders.createdAt));

  const payableOrders = sessionOrders.filter(
    (o) => o.status !== "cancelled" && o.status !== "payment_failed"
  );

  if (payableOrders.length === 0) {
    res.status(400).json({ error: "No payable orders in this session" });
    return;
  }

  // Use most recent order's phone as the customer phone (deterministic matching).
  // Normalise to 12-digit canonical form so it matches the WhatsApp sender
  // phone (which always arrives with the country-code prefix "91…").
  // Customers often type just 10 digits on the menu; without normalisation
  // the payment-screenshot phone match would always fail.
  const rawCustomerPhone = payableOrders[0]!.customerPhone;
  const rawDigits = rawCustomerPhone.replace(/\D/g, "").replace(/^0+/, "");
  const customerPhone =
    rawDigits.length === 10                                    ? `91${rawDigits}`
    : rawDigits.length === 11 && rawDigits.startsWith("0")     ? `91${rawDigits.slice(1)}`
    : rawDigits.length === 12 && rawDigits.startsWith("91")   ? rawDigits
    : rawDigits.length >= 10 && rawDigits.length <= 15        ? rawDigits
    : rawCustomerPhone; // unrecognised format — store as-is
  const customerName = payableOrders[0]!.customerName;

  // Build bill message
  const upiId = restaurant.upiId ?? null;
  const restaurantName = restaurant.name;
  const tableLabel =
    session.sessionType === "room_service" && session.roomNumber
      ? `${session.floorName ? `${session.floorName} · ` : ""}Room ${session.roomNumber}`
      : deriveTableLabel(payableOrders, session.tableNumber);
  const tablePrefix =
    session.sessionType === "room_service"
      ? "Room Service"
      : (() => {
          const uniqueTables = [...new Set(payableOrders.map((o) => o.tableNumber).filter(Boolean))];
          return uniqueTables.length > 1 ? "Tables" : "Table";
        })();

  let itemLines = "";
  for (const order of payableOrders) {
    const lineItems = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, order.id));
    for (const item of lineItems) {
      itemLines += `  • ${item.quantity}× ${item.name} — ₹${(item.unitPrice * item.quantity).toFixed(2)}\n`;
    }
  }

  const totalStr = Number(bill.total).toFixed(2);
  const subtotalStr = Number(bill.subtotal).toFixed(2);
  const taxStr = Number(bill.tax).toFixed(2);

  let message = `🧾 *Bill — ${restaurantName}*\n`;
  message += `${tablePrefix}: *${tableLabel}*\n`;
  message += `Bill No: ${bill.billNumber}\n\n`;
  if (itemLines) {
    message += `*Items:*\n${itemLines}\n`;
  }
  message += `Subtotal: ₹${subtotalStr}\n`;
  if (bill.tax > 0) message += `Tax: ₹${taxStr}\n`;
  message += `*Total: ₹${totalStr}*\n`;
  if (upiId) {
    message += `\n💳 *Pay via UPI:* ${upiId}\n`;
    message += `Amount: ₹${totalStr}\n`;
    message += `Note: ${bill.billNumber}\n`;
  }
  message += `\nPlease send a screenshot of your payment confirmation to this number. Thank you! 🙏`;

  // ── Require WhatsApp bridge to be connected ──────────────────────────────────
  // Sending a session bill requires the bridge so the customer's reply
  // (payment screenshot) can be received and matched to this bill.
  // If the bridge is disconnected, we block the action and keep bill.status
  // as 'generated' so staff can retry once WhatsApp is reconnected.
  const { bridgeUrl, bridgeApiSecret } = getBridgeSettings();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (bridgeApiSecret) headers["x-bridge-secret"] = bridgeApiSecret;

  let bridgeConnected = false;
  try {
    const statusRes = await fetch(`${bridgeUrl}/api/whatsapp/status/${user.restaurantId}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(3000),
    });
    const statusData = (await statusRes.json()) as { status?: string };
    bridgeConnected = statusData.status === "connected";
  } catch (err) {
    logger.warn({ error: (err as Error).message }, "[sendSessionBill] bridge status check failed");
  }

  if (!bridgeConnected) {
    logger.warn({ sessionId, billId: bill.id }, "[sendSessionBill] blocked — WhatsApp bridge not connected");
    res.status(503).json({
      error: "WhatsApp is not connected. Please connect WhatsApp from the Profile page before sending the bill.",
      code: "BRIDGE_DISCONNECTED",
    });
    return;
  }

  // ── Send via bridge ────────────────────────────────────────────────────────
  let sentViaBridge = false;
  let sendData: { success?: boolean; chatJid?: string | null } = {};
  try {
    const sendRes = await fetch(`${bridgeUrl}/api/send-message`, {
      method: "POST",
      headers,
      body: JSON.stringify({ restaurantId: user.restaurantId, phone: customerPhone, message }),
      signal: AbortSignal.timeout(25000),
    });
    sendData = (await sendRes.json()) as { success?: boolean; chatJid?: string | null };
    sentViaBridge = sendData.success === true;
  } catch (err) {
    logger.error({ error: (err as Error).message }, "[sendSessionBill] bridge send failed");
  }

  if (!sentViaBridge) {
    logger.warn({ sessionId, billId: bill.id, customerPhone }, "[sendSessionBill] bridge send returned failure");
    res.status(502).json({
      error: "WhatsApp message could not be delivered. Please try again.",
      code: "BRIDGE_SEND_FAILED",
    });
    return;
  }

  // ── Mark bill as sent ─────────────────────────────────────────────────────
  const now = new Date();
  // chatJid is sentMsg.id.remote._serialized from the bridge — the WhatsApp-
  // server-assigned JID for this conversation.  It equals msg.from on every
  // subsequent inbound message, enabling Priority 0 (deterministic) screenshot
  // matching regardless of @c.us vs @lid.  May be null for older bridge
  // versions that don't return it yet; falls back gracefully in the webhook.
  const chatJid = sendData.chatJid ?? null;
  await db
    .update(sessionBills)
    .set({
      status: "sent",
      customerPhone,
      sentAt: now,
      updatedAt: now,
      chatJid,
    })
    .where(eq(sessionBills.id, bill.id));

  logger.info(
    {
      sessionId,
      billId: bill.id,
      billNumber: bill.billNumber,
      customerPhone,
      chatJid,
      chatJidSuffix: chatJid?.includes('@lid')  ? '@lid'
                   : chatJid?.includes('@c.us') ? '@c.us'
                   : chatJid ? 'other' : null,
    },
    "[sendSessionBill] bill sent via bridge"
  );

  res.json({
    ok: true,
    billNumber: bill.billNumber,
    customerPhone,
    customerName,
    deliveryMethod: "bridge",
    sent: true,
    whatsappUrl: null,
    message,
  });
};

function normalizeStoredScreenshotUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("data:")) {
    const match = trimmed.match(/^data:([^;,]+)?(?:;[^,]*)?,(.*)$/is);
    if (!match || !(match[2] ?? "").trim()) return null;
    const rawMime = (match[1] ?? "image/jpeg").trim().toLowerCase();
    const mime = rawMime.startsWith("image/") ? rawMime : "image/jpeg";
    return `data:${mime};base64,${match[2]!.replace(/\s+/g, "")}`;
  }
  return `data:image/jpeg;base64,${trimmed.replace(/\s+/g, "")}`;
}

// ─── Sessions: get session bill screenshot (base64 data URL) ──────────────────

const getSessionBillScreenshot: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const sessionId = parseInt(String(req.params.sessionId));
  if (isNaN(sessionId)) { res.status(400).json({ error: "Invalid session ID" }); return; }

  const [session] = await db
    .select()
    .from(tableSessions)
    .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId)));

  if (!session) { res.status(404).json({ error: "Session not found" }); return; }

  const [bill] = await db
    .select()
    .from(sessionBills)
    .where(and(eq(sessionBills.sessionId, sessionId), ne(sessionBills.status, "cancelled" as const)))
    .orderBy(desc(sessionBills.createdAt))
    .limit(1);

  if (!bill) { res.status(404).json({ error: "No bill found for this session" }); return; }

  let normalizedUrl = normalizeStoredScreenshotUrl(bill.screenshotUrl);

  // Self-healing fallback: if bill.screenshotUrl is missing while an inbox entry
  // matched to this bill still holds active non-purged screenshot media, serve it.
  if (!normalizedUrl && bill.screenshotReceivedAt) {
    const [inboxBackup] = await db
      .select({ screenshotData: paymentScreenshotInbox.screenshotData })
      .from(paymentScreenshotInbox)
      .where(
        and(
          eq(paymentScreenshotInbox.restaurantId, user.restaurantId),
          eq(paymentScreenshotInbox.matchedBillId, bill.id),
        ),
      )
      .orderBy(desc(paymentScreenshotInbox.receivedAt))
      .limit(1);
    normalizedUrl = normalizeStoredScreenshotUrl(inboxBackup?.screenshotData);
  }

  if (!normalizedUrl) {
    if (bill.screenshotReceivedAt) {
      res.status(410).json({ error: "Screenshot media has expired (24-hour retention policy)" });
      return;
    }
    res.status(404).json({ error: "No screenshot available for this bill" });
    return;
  }

  res.json({ screenshotUrl: normalizedUrl });
};

// ─── Sessions: approve payment (bill paid → session closed) ───────────────────

const approveSessionBill: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const sessionId = parseInt(String(req.params.sessionId));
  if (isNaN(sessionId)) { res.status(400).json({ error: "Invalid session ID" }); return; }

  const [session] = await db
    .select()
    .from(tableSessions)
    .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId)));

  if (!session) { res.status(404).json({ error: "Session not found" }); return; }
  if (session.sessionType === "room_service" || session.hotelStaySessionId !== null) {
    res.status(409).json({
      error: "Stay-linked sessions are settled under Hotel Stay checkout, not independent session bills.",
      code: "STAY_SESSION_USES_CONSOLIDATED_BILLING",
    });
    return;
  }

  const [bill] = await db
    .select()
    .from(sessionBills)
    .where(and(eq(sessionBills.sessionId, sessionId), ne(sessionBills.status, "cancelled" as const)))
    .orderBy(desc(sessionBills.createdAt))
    .limit(1);

  if (!bill) { res.status(404).json({ error: "No bill found for this session" }); return; }

  if (bill.status !== "awaiting_verification") {
    res.status(400).json({ error: `Bill must be in 'awaiting_verification' status to approve (current: ${bill.status})` });
    return;
  }

  if (bill.phoneMismatch) {
    res.status(409).json({
      error: "Phone number mismatch — the payment screenshot was sent from a different phone than the one used to place the order. Ask the customer to resend from the original phone.",
      phoneMismatch: true,
      expectedPhone: bill.customerPhone,
      senderPhone: bill.senderPhone,
    });
    return;
  }

  const now = new Date();

  const sessionOrders = await db
    .select({ id: orders.id, tableId: orders.tableId })
    .from(orders)
    .where(eq(orders.sessionId, sessionId));

  const tableIds = [
    ...new Set(
      sessionOrders
        .map((o) => o.tableId)
        .filter((id): id is number => id !== null),
    ),
  ];

  await db.transaction(async (tx) => {
    // Mark bill as paid
    await tx
      .update(sessionBills)
      .set({ status: "paid", verifiedAt: now, verifiedBy: user.id, updatedAt: now })
      .where(eq(sessionBills.id, bill.id));

    // Close the session
    await tx
      .update(tableSessions)
      .set({ status: "closed", updatedAt: now })
      .where(eq(tableSessions.id, sessionId));

    // Mark all orders in the session as paid
    await tx
      .update(orders)
      .set({ paymentStatus: "paid", verifiedBy: user.id, verifiedAt: now, updatedAt: now })
      .where(eq(orders.sessionId, sessionId));

    // Release all tables used by this session
    if (tableIds.length > 0) {
      await tx
        .update(restaurantTables)
        .set({ isOccupied: false })
        .where(inArray(restaurantTables.id, tableIds));
    }
  });

  logger.info(
    { sessionId, billId: bill.id, billNumber: bill.billNumber, verifiedBy: user.id, tableIds },
    "[approveSessionBill] payment approved — session closed, tables released",
  );

  res.json({ ok: true, sessionId, billId: bill.id });
};

// ─── Sessions: reject payment (bill back to 'sent', screenshot preserved) ────

const rejectSessionBill: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const sessionId = parseInt(String(req.params.sessionId));
  if (isNaN(sessionId)) { res.status(400).json({ error: "Invalid session ID" }); return; }

  const [session] = await db
    .select()
    .from(tableSessions)
    .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId)));

  if (!session) { res.status(404).json({ error: "Session not found" }); return; }
  if (session.sessionType === "room_service" || session.hotelStaySessionId !== null) {
    res.status(409).json({
      error: "Stay-linked sessions are settled under Hotel Stay checkout, not independent session bills.",
      code: "STAY_SESSION_USES_CONSOLIDATED_BILLING",
    });
    return;
  }

  const [bill] = await db
    .select()
    .from(sessionBills)
    .where(and(eq(sessionBills.sessionId, sessionId), ne(sessionBills.status, "cancelled" as const)))
    .orderBy(desc(sessionBills.createdAt))
    .limit(1);

  if (!bill) { res.status(404).json({ error: "No bill found for this session" }); return; }

  if (bill.status !== "awaiting_verification") {
    res.status(400).json({ error: `Bill must be in 'awaiting_verification' status to reject (current: ${bill.status})` });
    return;
  }

  const now = new Date();

  await db.transaction(async (tx) => {
    // Roll bill back to 'sent' — screenshot is preserved for reference
    await tx
      .update(sessionBills)
      .set({ status: "sent", verifiedAt: now, verifiedBy: user.id, updatedAt: now })
      .where(eq(sessionBills.id, bill.id));

    // Roll session back to awaiting_payment
    await tx
      .update(tableSessions)
      .set({ status: "awaiting_payment", updatedAt: now })
      .where(eq(tableSessions.id, sessionId));
  });

  logger.info(
    { sessionId, billId: bill.id, billNumber: bill.billNumber, rejectedBy: user.id },
    "[rejectSessionBill] payment rejected — bill rolled back to sent, awaiting new screenshot"
  );

  res.json({ ok: true, sessionId, billId: bill.id });
};

// ─── Sessions: staff manually marks bill paid (cash / no screenshot) ──────────

const markSessionBillPaid: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const sessionId = parseInt(String(req.params.sessionId));
  if (isNaN(sessionId)) { res.status(400).json({ error: "Invalid session ID" }); return; }

  const [session] = await db
    .select()
    .from(tableSessions)
    .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId)));

  if (!session) { res.status(404).json({ error: "Session not found" }); return; }
  if (session.sessionType === "room_service" || session.hotelStaySessionId !== null) {
    res.status(409).json({
      error: "Stay-linked sessions are settled under Hotel Stay checkout, not independent session bills.",
      code: "STAY_SESSION_USES_CONSOLIDATED_BILLING",
    });
    return;
  }

  const [bill] = await db
    .select()
    .from(sessionBills)
    .where(and(eq(sessionBills.sessionId, sessionId), ne(sessionBills.status, "cancelled" as const)))
    .orderBy(desc(sessionBills.createdAt))
    .limit(1);

  if (!bill) { res.status(404).json({ error: "No bill found for this session" }); return; }

  const ALLOWED_STATUSES = ["generated", "sent", "awaiting_verification"];
  if (!ALLOWED_STATUSES.includes(bill.status)) {
    if (bill.status === "paid") {
      res.json({ ok: true, sessionId, billId: bill.id, alreadyPaid: true });
      return;
    }
    res.status(400).json({
      error: `Bill cannot be manually marked paid from status: ${bill.status}`,
    });
    return;
  }

  const now = new Date();

  const sessionOrders = await db
    .select({ id: orders.id, tableId: orders.tableId })
    .from(orders)
    .where(eq(orders.sessionId, sessionId));

  const tableIds = [
    ...new Set(
      sessionOrders
        .map((o) => o.tableId)
        .filter((id): id is number => id !== null),
    ),
  ];

  let actuallyUpdated = false;

  await db.transaction(async (tx) => {
    const [updatedBill] = await tx
      .update(sessionBills)
      .set({ status: "paid", verifiedAt: now, verifiedBy: user.id, updatedAt: now })
      .where(and(eq(sessionBills.id, bill.id), inArray(sessionBills.status, ALLOWED_STATUSES)))
      .returning();

    if (!updatedBill) {
      // Bill was already transitioned or marked paid by another concurrent request
      return;
    }

    actuallyUpdated = true;

    await tx
      .update(tableSessions)
      .set({ status: "closed", updatedAt: now })
      .where(eq(tableSessions.id, sessionId));

    await tx
      .update(orders)
      .set({ paymentStatus: "paid", verifiedBy: user.id, verifiedAt: now, updatedAt: now })
      .where(eq(orders.sessionId, sessionId));

    if (tableIds.length > 0) {
      await tx
        .update(restaurantTables)
        .set({ isOccupied: false })
        .where(inArray(restaurantTables.id, tableIds));
    }
  });

  logger.info(
    { sessionId, billId: bill.id, billNumber: bill.billNumber, markedBy: user.id, tableIds, actuallyUpdated },
    "[markSessionBillPaid] bill manually marked paid — session closed, tables released",
  );

  res.json({ ok: true, sessionId, billId: bill.id, ...(!actuallyUpdated ? { alreadyPaid: true } : {}) });
};

// ─── Stats ────────────────────────────────────────────────────────────────────

const getStats: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.json({
      todayOrders: 0, todayRevenue: 0, activeOrders: 0, pendingOrders: 0,
      totalMenuItems: 0, totalTables: 0,
      subscriptionStatus: "active", customerLimit: 0, customersUsed: 0,
      planId: null, hasPendingUpi: false, upiVerified: false, verifiedAt: null,
    });
    return;
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const [[todayStats], [activeStats], [pendingStats], [itemCount], [tableCount], [restaurant], pendingUpiTxns] =
    await Promise.all([
      db.select({ count: sql<number>`count(*)::int`, revenue: sql<number>`coalesce(sum(total), 0)::int` })
        .from(orders)
        .where(and(eq(orders.restaurantId, user.restaurantId), gte(orders.createdAt, today))),
      db.select({ count: sql<number>`count(*)::int` })
        .from(orders)
        .where(and(eq(orders.restaurantId, user.restaurantId), inArray(orders.status, ["ordered", "pending_payment", "awaiting_confirmation", "pending", "confirmed", "preparing", "ready"]))),
      db.select({ count: sql<number>`count(*)::int` })
        .from(orders)
        .where(and(eq(orders.restaurantId, user.restaurantId), inArray(orders.status, ["ordered", "pending_payment", "awaiting_confirmation", "pending", "confirmed"]))),
      db.select({ count: sql<number>`count(*)::int` })
        .from(menuItems).where(eq(menuItems.restaurantId, user.restaurantId)),
      db.select({ count: sql<number>`count(*)::int` })
        .from(restaurantTables).where(eq(restaurantTables.restaurantId, user.restaurantId)),
      db.select({
        name: restaurants.name,
        businessType: restaurants.businessType,
        hotelOrderHandlingMode: restaurants.hotelOrderHandlingMode,
        subscriptionStatus: restaurants.subscriptionStatus,
        subscriptionExpiresAt: restaurants.subscriptionExpiresAt,
        subscriptionStartedAt: restaurants.subscriptionStartedAt,
        customerLimit: restaurants.customerLimit,
        customersUsed: restaurants.customersUsed,
        planId: restaurants.planId,
        upiVerified: restaurants.upiVerified,
        verifiedAt: restaurants.verifiedAt,
      }).from(restaurants).where(eq(restaurants.id, user.restaurantId)).limit(1),
      db.select().from(subscriptionTransactions)
        .where(and(eq(subscriptionTransactions.restaurantId, user.restaurantId), eq(subscriptionTransactions.status, "pending"))),
    ]);

  // Auto-expire: if subscription has passed expiry date and is still 'active', mark as 'expired'
  let effectiveStatus = restaurant?.subscriptionStatus ?? "active";
  if (
    restaurant &&
    effectiveStatus === "active" &&
    restaurant.subscriptionExpiresAt &&
    restaurant.subscriptionExpiresAt < new Date() &&
    restaurant.customerLimit > 0
  ) {
    await db
      .update(restaurants)
      .set({ subscriptionStatus: "expired" })
      .where(eq(restaurants.id, user.restaurantId!));
    effectiveStatus = "expired";
  }

  res.json({
    restaurantName: restaurant?.name ?? null,
    businessType: restaurant?.businessType ?? "restaurant",
    hotelOrderHandlingMode: restaurant?.hotelOrderHandlingMode ?? "combined",
    todayOrders: todayStats?.count ?? 0,
    todayRevenue: todayStats?.revenue ?? 0,
    activeOrders: activeStats?.count ?? 0,
    pendingOrders: pendingStats?.count ?? 0,
    totalMenuItems: itemCount?.count ?? 0,
    totalTables: tableCount?.count ?? 0,
    subscriptionStatus: effectiveStatus,
    customerLimit: restaurant?.customerLimit ?? 0,
    customersUsed: restaurant?.customersUsed ?? 0,
    subscriptionExpiresAt: restaurant?.subscriptionExpiresAt?.toISOString() ?? null,
    subscriptionStartedAt: restaurant?.subscriptionStartedAt?.toISOString() ?? null,
    planId: restaurant?.planId ?? null,
    hasPendingUpi: pendingUpiTxns.length > 0,
    upiVerified: restaurant?.upiVerified ?? false,
    verifiedAt: restaurant?.verifiedAt?.toISOString() ?? null,
  });
};

// ─── Account: change login email / password ───────────────────────────────────

const updateAccount: RequestHandler = async (req, res) => {
  const user = req.user!;
  const { currentPassword, newEmail, newPassword } = req.body as {
    currentPassword: string;
    newEmail?: string;
    newPassword?: string;
  };

  if (!currentPassword) {
    res.status(400).json({ error: "Current password is required" });
    return;
  }

  const [dbUser] = await db.select().from(users).where(eq(users.id, user.id)).limit(1);
  if (!dbUser) {
    res.status(404).json({ error: "Account not found" });
    return;
  }

  const valid = await bcrypt.compare(currentPassword, dbUser.passwordHash);
  if (!valid) {
    res.status(401).json({ error: "Current password is incorrect" });
    return;
  }

  const updates: Record<string, unknown> = {};

  if (newEmail && newEmail !== dbUser.email) {
    const [existing] = await db.select().from(users).where(eq(users.email, newEmail.toLowerCase())).limit(1);
    if (existing) {
      res.status(409).json({ error: "That email is already registered to another account" });
      return;
    }
    updates.email = newEmail.toLowerCase();
  }

  if (newPassword) {
    if (newPassword.length < 6) {
      res.status(400).json({ error: "New password must be at least 6 characters" });
      return;
    }
    updates.passwordHash = await bcrypt.hash(newPassword, 10);
    updates.tempPassword = null;
  }

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "Nothing to update" });
    return;
  }

  await db.update(users).set(updates).where(eq(users.id, user.id));

  // ── Mirror users.email → restaurants.email (sync guardian) ────────────────
  // Whenever the login email changes, immediately propagate it to
  // restaurants.email so the two fields can never drift out of sync.
  if (updates.email && user.restaurantId) {
    await db
      .update(restaurants)
      .set({ email: updates.email as string })
      .where(eq(restaurants.id, user.restaurantId));
    req.log.info(
      { userId: user.id, restaurantId: user.restaurantId, newEmail: updates.email },
      "[EMAIL_SYNC] users.email change mirrored to restaurants.email",
    );
  }

  // ── Post-write assertion ───────────────────────────────────────────────────
  if (user.restaurantId) {
    const [check] = await db
      .select({ rEmail: restaurants.email })
      .from(restaurants)
      .where(eq(restaurants.id, user.restaurantId))
      .limit(1);
    const expectedEmail = (updates.email as string | undefined) ?? user.email;
    if (check && check.rEmail !== expectedEmail) {
      req.log.warn(
        { restaurantEmail: check.rEmail, usersEmail: expectedEmail },
        "[EMAIL_SYNC] Post-write assertion FAILED — restaurants.email still diverges",
      );
    }
  }

  res.json({ ok: true, emailChanged: !!updates.email, passwordChanged: !!updates.passwordHash });
};

// ─── SSE: live order notifications ────────────────────────────────────────────

function streamOrders(req: Request, res: Response) {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(403).json({ error: "No restaurant" });
    return;
  }
  const restaurantId = user.restaurantId;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  addConnection(restaurantId, res);

  // Keep-alive heartbeat every 25 s (proxy idle timeouts are typically 60 s)
  const heartbeat = setInterval(() => {
    try {
      res.write("event: heartbeat\ndata: {}\n\n");
    } catch {
      clearInterval(heartbeat);
    }
  }, 25000);

  req.on("close", () => {
    clearInterval(heartbeat);
    removeConnection(restaurantId, res);
  });
}

// ─── History: paginated closed sessions + bills ───────────────────────────────

const getHistory: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.json({ sessions: [], total: 0, page: 1, totalPages: 0 }); return; }

  const page = Math.max(1, parseInt(String(req.query.page ?? "1")));
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit ?? "20"))));
  const search = (req.query.search as string | undefined)?.trim() ?? "";
  const dateRange = (req.query.dateRange as string | undefined) ?? "";
  const fromParam = req.query.from as string | undefined;
  const toParam = req.query.to as string | undefined;

  const now = new Date();
  let fromDate: Date | null = null;
  let toDate: Date | null = null;

  if (dateRange === "today") {
    fromDate = new Date(now); fromDate.setHours(0, 0, 0, 0);
    toDate = new Date(now); toDate.setHours(23, 59, 59, 999);
  } else if (dateRange === "yesterday") {
    fromDate = new Date(now); fromDate.setDate(fromDate.getDate() - 1); fromDate.setHours(0, 0, 0, 0);
    toDate = new Date(fromDate); toDate.setHours(23, 59, 59, 999);
  } else if (dateRange === "7days") {
    fromDate = new Date(now); fromDate.setDate(fromDate.getDate() - 6); fromDate.setHours(0, 0, 0, 0);
    toDate = new Date(now); toDate.setHours(23, 59, 59, 999);
  } else if (dateRange === "30days") {
    fromDate = new Date(now); fromDate.setDate(fromDate.getDate() - 29); fromDate.setHours(0, 0, 0, 0);
    toDate = new Date(now); toDate.setHours(23, 59, 59, 999);
  } else if (dateRange === "custom" && fromParam && toParam) {
    fromDate = new Date(`${fromParam}T00:00:00`);
    toDate = new Date(`${toParam}T23:59:59`);
  }

  // Build the set of session IDs that match search criteria (bill number, final hotel bill, room, customer, table)
  let searchSessionIds: Set<number> | null = null;
  if (search.length >= 2) {
    const likeSearch = `%${search}%`;
    // Match sessions by table number or room number
    const byTableOrRoom = await db
      .select({ id: tableSessions.id })
      .from(tableSessions)
      .where(and(
        eq(tableSessions.restaurantId, user.restaurantId),
        sql`(${tableSessions.tableNumber} ILIKE ${likeSearch} OR ${tableSessions.roomNumber} ILIKE ${likeSearch})`,
      ));

    // Match sessions by bill number, final consolidated hotel bill number, or customer phone/name via orders
    const [byBill, byCustomer, byFinalBillStays] = await Promise.all([
      db.select({ sessionId: sessionBills.sessionId })
        .from(sessionBills)
        .where(and(
          eq(sessionBills.restaurantId, user.restaurantId),
          sql`${sessionBills.billNumber} ILIKE ${likeSearch}`,
        )),
      db.select({ sessionId: orders.sessionId })
        .from(orders)
        .where(and(
          eq(orders.restaurantId, user.restaurantId),
          sql`(${orders.customerPhone} ILIKE ${likeSearch} OR ${orders.customerName} ILIKE ${likeSearch})`,
        )),
      db.select({ staySessionId: hotelCheckoutSettlements.staySessionId })
        .from(hotelCheckoutSettlements)
        .where(and(
          eq(hotelCheckoutSettlements.restaurantId, user.restaurantId),
          ne(hotelCheckoutSettlements.status, "cancelled" as const),
          sql`${hotelCheckoutSettlements.finalBillNumber} ILIKE ${likeSearch}`,
        )),
    ]);

    const matchedStayIds = [...new Set(byFinalBillStays.map((r) => r.staySessionId))];
    const byStaySessions = matchedStayIds.length > 0
      ? await db
          .select({ id: tableSessions.id })
          .from(tableSessions)
          .where(and(
            eq(tableSessions.restaurantId, user.restaurantId),
            inArray(tableSessions.hotelStaySessionId, matchedStayIds),
          ))
      : [];

    searchSessionIds = new Set([
      ...byTableOrRoom.map((r) => r.id),
      ...byBill.map((r) => r.sessionId).filter((id): id is number => id !== null),
      ...byCustomer.map((r) => r.sessionId).filter((id): id is number => id !== null),
      ...byStaySessions.map((r) => r.id),
    ]);
  }

  // Count total matching sessions
  const baseWhere = and(
    eq(tableSessions.restaurantId, user.restaurantId),
    eq(tableSessions.status, "closed"),
    fromDate ? gte(tableSessions.updatedAt, fromDate) : undefined,
    toDate ? lte(tableSessions.updatedAt, toDate) : undefined,
    searchSessionIds !== null && searchSessionIds.size > 0
      ? inArray(tableSessions.id, [...searchSessionIds])
      : searchSessionIds !== null && searchSessionIds.size === 0
        ? sql`false`
        : undefined,
  );

  const [{ total }] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(tableSessions)
    .where(baseWhere);

  const offset = (page - 1) * limit;

  const sessionRows = await db
    .select()
    .from(tableSessions)
    .where(baseWhere)
    .orderBy(desc(tableSessions.updatedAt))
    .limit(limit)
    .offset(offset);

  if (sessionRows.length === 0) {
    res.json({ sessions: [], total: total ?? 0, page, totalPages: Math.ceil((total ?? 0) / limit) });
    return;
  }

  const sessionIds = sessionRows.map((s) => s.id);
  const stayIds = [
    ...new Set(sessionRows.map((s) => s.hotelStaySessionId).filter((id): id is number => id !== null)),
  ];

  const [billRows, representativeOrders, settlementRows] = await Promise.all([
    db.select({
      id: sessionBills.id,
      sessionId: sessionBills.sessionId,
      billNumber: sessionBills.billNumber,
      subtotal: sessionBills.subtotal,
      tax: sessionBills.tax,
      total: sessionBills.total,
      status: sessionBills.status,
      customerPhone: sessionBills.customerPhone,
      createdAt: sessionBills.createdAt,
      sentAt: sessionBills.sentAt,
      screenshotReceivedAt: sessionBills.screenshotReceivedAt,
      verifiedAt: sessionBills.verifiedAt,
      verifiedBy: sessionBills.verifiedBy,
      resentAt: sessionBills.resentAt,
      resentCount: sessionBills.resentCount,
      screenshotUrl: sessionBills.screenshotUrl,
    }).from(sessionBills)
      .where(and(
        inArray(sessionBills.sessionId, sessionIds),
        ne(sessionBills.status, "cancelled" as const),
      ))
      .orderBy(desc(sessionBills.createdAt)),
    // One representative order per session for customer name/phone
    db.select({
      sessionId: orders.sessionId,
      customerName: orders.customerName,
      customerPhone: orders.customerPhone,
    }).from(orders)
      .where(inArray(orders.sessionId, sessionIds))
      .orderBy(desc(orders.createdAt)),
    stayIds.length > 0
      ? db.select({
          id: hotelCheckoutSettlements.id,
          staySessionId: hotelCheckoutSettlements.staySessionId,
          finalBillNumber: hotelCheckoutSettlements.finalBillNumber,
          status: hotelCheckoutSettlements.status,
          paymentMethod: hotelCheckoutSettlements.paymentMethod,
          subtotalAmount: hotelCheckoutSettlements.subtotalAmount,
          taxAmount: hotelCheckoutSettlements.taxAmount,
          totalPayableAmount: hotelCheckoutSettlements.totalPayableAmount,
          roomServiceTotal: hotelCheckoutSettlements.roomServiceTotal,
          dineInTotal: hotelCheckoutSettlements.dineInTotal,
          settledAmount: hotelCheckoutSettlements.settledAmount,
          previouslyPaidAmount: hotelCheckoutSettlements.previouslyPaidAmount,
          settledAt: hotelCheckoutSettlements.settledAt,
          verifiedAt: hotelCheckoutSettlements.verifiedAt,
        }).from(hotelCheckoutSettlements)
          .where(and(
            eq(hotelCheckoutSettlements.restaurantId, user.restaurantId),
            inArray(hotelCheckoutSettlements.staySessionId, stayIds),
            ne(hotelCheckoutSettlements.status, "cancelled" as const),
          ))
          .orderBy(desc(hotelCheckoutSettlements.createdAt), desc(hotelCheckoutSettlements.id))
      : Promise.resolve([] as Array<{
          id: number;
          staySessionId: number;
          finalBillNumber: string | null;
          status: string;
          paymentMethod: string | null;
          subtotalAmount: number;
          taxAmount: number;
          totalPayableAmount: number;
          roomServiceTotal: number;
          dineInTotal: number;
          settledAmount: number;
          previouslyPaidAmount: number;
          settledAt: Date | null;
          verifiedAt: Date | null;
        }>),
  ]);

  // Resolve verifiedBy user names in one query
  const verifierIds = [...new Set(billRows.map((b) => b.verifiedBy).filter((id): id is number => id !== null))];
  const verifierMap = new Map<number, string>();
  if (verifierIds.length > 0) {
    const verifiers = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, verifierIds));
    for (const v of verifiers) verifierMap.set(v.id, v.name);
  }

  const billBySession = new Map<number, typeof billRows[0]>();
  for (const bill of billRows) {
    if (!billBySession.has(bill.sessionId)) billBySession.set(bill.sessionId, bill);
  }

  const settlementByStay = new Map<number, (typeof settlementRows)[number]>();
  for (const st of settlementRows) {
    const existingSt = settlementByStay.get(st.staySessionId);
    if (!existingSt || (existingSt.status !== "paid" && st.status === "paid")) {
      settlementByStay.set(st.staySessionId, st);
    }
  }

  const customerBySession = new Map<number, { name: string; phone: string }>();
  for (const o of representativeOrders) {
    if (o.sessionId !== null && !customerBySession.has(o.sessionId)) {
      customerBySession.set(o.sessionId, { name: o.customerName, phone: o.customerPhone });
    }
  }

  const orderCountRows = await db
    .select({
      sessionId: orders.sessionId,
      count: sql<number>`count(*)::int`,
      items: sql<number>`coalesce(sum(oi.qty),0)::int`,
      payableTotal: sql<number>`coalesce(sum(CASE WHEN ${orders.status} NOT IN ('cancelled', 'payment_failed') THEN ${orders.total} ELSE 0 END), 0)::double precision`,
    })
    .from(orders)
    .leftJoin(
      sql`(SELECT order_id, sum(quantity) as qty FROM order_items GROUP BY order_id) oi`,
      sql`oi.order_id = orders.id`,
    )
    .where(inArray(orders.sessionId, sessionIds))
    .groupBy(orders.sessionId);

  const countBySession = new Map<number, { orderCount: number; itemCount: number; payableTotal: number }>();
  for (const r of orderCountRows) {
    if (r.sessionId !== null) {
      countBySession.set(r.sessionId, {
        orderCount: r.count,
        itemCount: r.items,
        payableTotal: Number((r.payableTotal ?? 0).toFixed(2)),
      });
    }
  }

  const round2 = (n: number) => Math.round(n * 100) / 100;

  const sessions = sessionRows.map((session) => {
    const bill = billBySession.get(session.id) ?? null;
    const customer = customerBySession.get(session.id) ?? null;
    const counts = countBySession.get(session.id) ?? { orderCount: 0, itemCount: 0, payableTotal: 0 };
    const st = session.hotelStaySessionId ? (settlementByStay.get(session.hotelStaySessionId) ?? null) : null;
    return {
      id: session.id,
      tableNumber: session.tableNumber ?? null,
      sessionType: session.sessionType,
      hotelStaySessionId: session.hotelStaySessionId ?? null,
      hotelRoomId: session.hotelRoomId ?? null,
      roomNumber: session.roomNumber ?? null,
      floorName: session.floorName ?? null,
      status: session.status,
      orderCount: counts.orderCount,
      itemCount: counts.itemCount,
      totalAmount: round2(bill?.total ?? counts.payableTotal),
      customerName: customer?.name ?? null,
      customerPhone: customer?.phone ?? null,
      sessionOpenedAt: session.createdAt.toISOString(),
      sessionClosedAt: session.updatedAt.toISOString(),
      hotelSettlement: st
        ? {
            id: st.id,
            finalBillNumber: st.finalBillNumber ?? null,
            status: st.status,
            paymentMethod: st.paymentMethod ?? null,
            subtotalAmount: round2(st.subtotalAmount),
            taxAmount: round2(st.taxAmount),
            totalPayableAmount: round2(st.totalPayableAmount),
            roomServiceTotal: round2(st.roomServiceTotal),
            dineInTotal: round2(st.dineInTotal),
            settledAmount: round2(st.settledAmount),
            previouslyPaidAmount: round2(st.previouslyPaidAmount),
            settledAt: st.settledAt?.toISOString() ?? null,
            verifiedAt: st.verifiedAt?.toISOString() ?? null,
          }
        : null,
      bill: bill ? {
        id: bill.id,
        sessionId: bill.sessionId,
        billNumber: bill.billNumber,
        subtotal: bill.subtotal,
        tax: bill.tax,
        total: bill.total,
        status: bill.status,
        customerPhone: bill.customerPhone ?? null,
        billGeneratedAt: bill.createdAt.toISOString(),
        billSentAt: bill.sentAt?.toISOString() ?? null,
        screenshotReceivedAt: bill.screenshotReceivedAt?.toISOString() ?? null,
        verifiedAt: bill.verifiedAt?.toISOString() ?? null,
        verifiedBy: bill.verifiedBy ?? null,
        verifiedByName: bill.verifiedBy ? (verifierMap.get(bill.verifiedBy) ?? null) : null,
        resentAt: bill.resentAt?.toISOString() ?? null,
        resentCount: bill.resentCount,
        hasScreenshot: !!bill.screenshotUrl,
      } : null,
    };
  });

  res.json({ sessions, total: total ?? 0, page, totalPages: Math.ceil((total ?? 0) / limit) });
};

// ─── History: revenue summary (today / this week / this month from paid bills) ─

const getHistoryRevenue: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.json({ today: 0, thisWeek: 0, thisMonth: 0 }); return; }

  const now = new Date();

  const todayStart = new Date(now); todayStart.setHours(0, 0, 0, 0);

  const weekStart = new Date(now);
  weekStart.setDate(weekStart.getDate() - weekStart.getDay());
  weekStart.setHours(0, 0, 0, 0);

  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const [billRows, settlementRows, directStayOrderRows] = await Promise.all([
    db.select({
      today: sql<number>`coalesce(sum(CASE WHEN ${sessionBills.verifiedAt} >= ${todayStart} THEN ${sessionBills.total} ELSE 0 END), 0)::double precision`,
      thisWeek: sql<number>`coalesce(sum(CASE WHEN ${sessionBills.verifiedAt} >= ${weekStart} THEN ${sessionBills.total} ELSE 0 END), 0)::double precision`,
      thisMonth: sql<number>`coalesce(sum(CASE WHEN ${sessionBills.verifiedAt} >= ${monthStart} THEN ${sessionBills.total} ELSE 0 END), 0)::double precision`,
    })
    .from(sessionBills)
    .where(and(
      eq(sessionBills.restaurantId, user.restaurantId),
      eq(sessionBills.status, "paid"),
    )),
    db.select({
      today: sql<number>`coalesce(sum(CASE WHEN coalesce(${hotelCheckoutSettlements.verifiedAt}, ${hotelCheckoutSettlements.settledAt}, ${hotelCheckoutSettlements.updatedAt}) >= ${todayStart} THEN ${hotelCheckoutSettlements.settledAmount} ELSE 0 END), 0)::double precision`,
      thisWeek: sql<number>`coalesce(sum(CASE WHEN coalesce(${hotelCheckoutSettlements.verifiedAt}, ${hotelCheckoutSettlements.settledAt}, ${hotelCheckoutSettlements.updatedAt}) >= ${weekStart} THEN ${hotelCheckoutSettlements.settledAmount} ELSE 0 END), 0)::double precision`,
      thisMonth: sql<number>`coalesce(sum(CASE WHEN coalesce(${hotelCheckoutSettlements.verifiedAt}, ${hotelCheckoutSettlements.settledAt}, ${hotelCheckoutSettlements.updatedAt}) >= ${monthStart} THEN ${hotelCheckoutSettlements.settledAmount} ELSE 0 END), 0)::double precision`,
    })
    .from(hotelCheckoutSettlements)
    .where(and(
      eq(hotelCheckoutSettlements.restaurantId, user.restaurantId),
      eq(hotelCheckoutSettlements.status, "paid"),
    )),
    db.select({
      today: sql<number>`coalesce(sum(CASE WHEN coalesce(${orders.paidAt}, ${orders.verifiedAt}, ${orders.updatedAt}) >= ${todayStart} THEN ${orders.total} ELSE 0 END), 0)::double precision`,
      thisWeek: sql<number>`coalesce(sum(CASE WHEN coalesce(${orders.paidAt}, ${orders.verifiedAt}, ${orders.updatedAt}) >= ${weekStart} THEN ${orders.total} ELSE 0 END), 0)::double precision`,
      thisMonth: sql<number>`coalesce(sum(CASE WHEN coalesce(${orders.paidAt}, ${orders.verifiedAt}, ${orders.updatedAt}) >= ${monthStart} THEN ${orders.total} ELSE 0 END), 0)::double precision`,
    })
    .from(orders)
    .where(and(
      eq(orders.restaurantId, user.restaurantId),
      isNotNull(orders.hotelStaySessionId),
      eq(orders.paymentStatus, "paid"),
      notInArray(orders.status, ["cancelled", "payment_failed"]),
      sql`NOT (${orders.sessionId} IS NOT NULL AND EXISTS (SELECT 1 FROM session_bills sb WHERE sb.session_id = ${orders.sessionId} AND sb.status = 'paid'))`,
      sql`NOT EXISTS (SELECT 1 FROM hotel_checkout_settlement_items hcsi WHERE hcsi.order_id = ${orders.id} AND hcsi.settlement_status = 'paid' AND hcsi.settled_amount > 0)`,
      sql`NOT (${orders.sessionId} IS NOT NULL AND EXISTS (SELECT 1 FROM hotel_checkout_settlement_items hcsi JOIN hotel_checkout_settlements hcs ON hcs.id = hcsi.checkout_settlement_id WHERE hcs.status = 'paid' AND hcsi.session_id = ${orders.sessionId} AND hcsi.order_id IS NULL AND hcsi.settled_amount > 0))`,
    )),
  ]);

  const billRev = billRows[0];
  const settlementRev = settlementRows[0];
  const directOrderRev = directStayOrderRows[0];

  const round2 = (n: number) => Math.round(n * 100) / 100;
  res.json({
    today: round2((billRev?.today ?? 0) + (settlementRev?.today ?? 0) + (directOrderRev?.today ?? 0)),
    thisWeek: round2((billRev?.thisWeek ?? 0) + (settlementRev?.thisWeek ?? 0) + (directOrderRev?.thisWeek ?? 0)),
    thisMonth: round2((billRev?.thisMonth ?? 0) + (settlementRev?.thisMonth ?? 0) + (directOrderRev?.thisMonth ?? 0)),
  });
};

// ─── History: full session detail (orders + items + bill + audit) ─────────────

const getHistorySession: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const sessionId = parseInt(String(req.params.sessionId));
  if (isNaN(sessionId)) { res.status(400).json({ error: "Invalid session ID" }); return; }

  const [session] = await db
    .select()
    .from(tableSessions)
    .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId)))
    .limit(1);

  if (!session) { res.status(404).json({ error: "Session not found" }); return; }

  const [bill] = await db
    .select()
    .from(sessionBills)
    .where(and(eq(sessionBills.sessionId, sessionId), ne(sessionBills.status, "cancelled" as const)))
    .orderBy(desc(sessionBills.createdAt))
    .limit(1);

  const sessionOrders = await db
    .select()
    .from(orders)
    .where(eq(orders.sessionId, sessionId))
    .orderBy(desc(orders.createdAt));

  const orderIds = sessionOrders.map((o) => o.id);
  const allItems = orderIds.length > 0
    ? await db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds))
    : [];

  const itemsByOrder = new Map<number, typeof allItems>();
  for (const item of allItems) {
    if (!itemsByOrder.has(item.orderId)) itemsByOrder.set(item.orderId, []);
    itemsByOrder.get(item.orderId)!.push(item);
  }

  let verifiedByName: string | null = null;
  if (bill?.verifiedBy) {
    const [verifier] = await db.select({ name: users.name }).from(users).where(eq(users.id, bill.verifiedBy)).limit(1);
    verifiedByName = verifier?.name ?? null;
  }

  let hotelSettlement: {
    id: number;
    finalBillNumber: string | null;
    status: string;
    paymentMethod: string | null;
    subtotalAmount: number;
    taxAmount: number;
    totalPayableAmount: number;
    roomServiceTotal: number;
    dineInTotal: number;
    settledAmount: number;
    previouslyPaidAmount: number;
    settledAt: string | null;
    verifiedAt: string | null;
  } | null = null;

  if (session.hotelStaySessionId) {
    const stRows = await db
      .select()
      .from(hotelCheckoutSettlements)
      .where(and(
        eq(hotelCheckoutSettlements.restaurantId, user.restaurantId),
        eq(hotelCheckoutSettlements.staySessionId, session.hotelStaySessionId),
        ne(hotelCheckoutSettlements.status, "cancelled" as const),
      ))
      .orderBy(desc(hotelCheckoutSettlements.createdAt), desc(hotelCheckoutSettlements.id));
    const st = stRows.find((r) => r.status === "paid") ?? stRows[0] ?? null;
    if (st) {
      const round2 = (n: number) => Math.round(n * 100) / 100;
      hotelSettlement = {
        id: st.id,
        finalBillNumber: st.finalBillNumber ?? null,
        status: st.status,
        paymentMethod: st.paymentMethod ?? null,
        subtotalAmount: round2(st.subtotalAmount),
        taxAmount: round2(st.taxAmount),
        totalPayableAmount: round2(st.totalPayableAmount),
        roomServiceTotal: round2(st.roomServiceTotal),
        dineInTotal: round2(st.dineInTotal),
        settledAmount: round2(st.settledAmount),
        previouslyPaidAmount: round2(st.previouslyPaidAmount),
        settledAt: st.settledAt?.toISOString() ?? null,
        verifiedAt: st.verifiedAt?.toISOString() ?? null,
      };
    }
  }

  const representativeOrder = sessionOrders[0] ?? null;
  const itemCount = allItems.reduce((sum, item) => sum + item.quantity, 0);
  const payableOrdersTotal = Number(
    sessionOrders
      .filter((o) => o.status !== "cancelled" && o.status !== "payment_failed")
      .reduce((s, o) => s + o.total, 0)
      .toFixed(2),
  );

  res.json({
    id: session.id,
    tableNumber: session.tableNumber,
    sessionType: session.sessionType,
    hotelStaySessionId: session.hotelStaySessionId ?? null,
    hotelRoomId: session.hotelRoomId ?? null,
    roomNumber: session.roomNumber ?? null,
    floorName: session.floorName ?? null,
    status: session.status,
    orderCount: sessionOrders.length,
    itemCount,
    totalAmount: bill ? bill.total : payableOrdersTotal,
    customerName: representativeOrder?.customerName ?? null,
    customerPhone: representativeOrder?.customerPhone ?? null,
    sessionOpenedAt: session.createdAt.toISOString(),
    sessionClosedAt: session.updatedAt.toISOString(),
    hotelSettlement,
    bill: bill ? {
      id: bill.id,
      sessionId: bill.sessionId,
      billNumber: bill.billNumber,
      subtotal: bill.subtotal,
      tax: bill.tax,
      total: bill.total,
      status: bill.status,
      customerPhone: bill.customerPhone ?? null,
      billGeneratedAt: bill.createdAt.toISOString(),
      billSentAt: bill.sentAt?.toISOString() ?? null,
      screenshotReceivedAt: bill.screenshotReceivedAt?.toISOString() ?? null,
      verifiedAt: bill.verifiedAt?.toISOString() ?? null,
      verifiedBy: bill.verifiedBy ?? null,
      verifiedByName,
      resentAt: bill.resentAt?.toISOString() ?? null,
      resentCount: bill.resentCount,
      hasScreenshot: !!bill.screenshotUrl,
    } : null,
    orders: sessionOrders.map((o) => ({
      id: o.id,
      customerName: o.customerName,
      customerPhone: o.customerPhone,
      status: o.status,
      orderMode: o.orderMode ?? session.sessionType,
      subtotal: o.subtotal,
      tax: o.tax,
      total: o.total,
      paymentStatus: o.paymentStatus,
      createdAt: o.createdAt.toISOString(),
      items: (itemsByOrder.get(o.id) ?? []).map((item) => ({
        id: item.id,
        name: item.name,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        isVeg: item.isVeg,
        notes: item.notes ?? null,
      })),
    })),
  });
};

// ─── History: get screenshot for a historical session bill ────────────────────

const getHistoryScreenshot: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const sessionId = parseInt(String(req.params.sessionId));
  if (isNaN(sessionId)) { res.status(400).json({ error: "Invalid session ID" }); return; }

  const [session] = await db
    .select({ id: tableSessions.id })
    .from(tableSessions)
    .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId)))
    .limit(1);

  if (!session) { res.status(404).json({ error: "Session not found" }); return; }

  const [bill] = await db
    .select({
      screenshotUrl: sessionBills.screenshotUrl,
      screenshotReceivedAt: sessionBills.screenshotReceivedAt,
    })
    .from(sessionBills)
    .where(and(eq(sessionBills.sessionId, sessionId), ne(sessionBills.status, "cancelled" as const)))
    .orderBy(desc(sessionBills.createdAt))
    .limit(1);

  if (!bill) { res.status(404).json({ error: "No bill found for this session" }); return; }

  const normalizedUrl = normalizeStoredScreenshotUrl(bill.screenshotUrl);
  if (!normalizedUrl) {
    if (bill.screenshotReceivedAt) {
      res.status(410).json({ error: "Screenshot media has expired (24-hour retention policy)" });
      return;
    }
    res.status(404).json({ error: "No screenshot available" });
    return;
  }

  res.json({ screenshotUrl: normalizedUrl });
};

// ─── History: resend bill for a historical/closed session ─────────────────────

const resendHistoryBill: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) { res.status(403).json({ error: "Forbidden" }); return; }

  const sessionId = parseInt(String(req.params.sessionId));
  if (isNaN(sessionId)) { res.status(400).json({ error: "Invalid session ID" }); return; }

  const [[session], [restaurant]] = await Promise.all([
    db.select().from(tableSessions)
      .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId))),
    db.select().from(restaurants).where(eq(restaurants.id, user.restaurantId)).limit(1),
  ]);

  if (!session) { res.status(404).json({ error: "Session not found" }); return; }
  if (!restaurant) { res.status(404).json({ error: "Restaurant not found" }); return; }

  const [bill] = await db
    .select()
    .from(sessionBills)
    .where(and(eq(sessionBills.sessionId, sessionId), ne(sessionBills.status, "cancelled" as const)))
    .orderBy(desc(sessionBills.createdAt))
    .limit(1);

  if (!bill) { res.status(404).json({ error: "No bill found for this session" }); return; }

  if (bill.status !== "sent" && bill.status !== "paid") {
    res.status(400).json({ error: `Cannot resend bill in status '${bill.status}'. Only 'sent' or 'paid' bills can be resent.` });
    return;
  }

  const customerPhone = bill.customerPhone;
  if (!customerPhone) { res.status(400).json({ error: "No customer phone recorded on bill — cannot resend" }); return; }

  // Rebuild the bill message
  const sessionOrders = await db
    .select()
    .from(orders)
    .where(and(eq(orders.sessionId, sessionId), ne(orders.status, "cancelled" as const), ne(orders.status, "payment_failed" as const)))
    .orderBy(desc(orders.createdAt));

  const orderIds = sessionOrders.map((o) => o.id);
  const allItems = orderIds.length > 0
    ? await db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds))
    : [];

  const itemsByOrder = new Map<number, typeof allItems>();
  for (const item of allItems) {
    if (!itemsByOrder.has(item.orderId)) itemsByOrder.set(item.orderId, []);
    itemsByOrder.get(item.orderId)!.push(item);
  }

  let itemLines = "";
  for (const order of sessionOrders) {
    const lineItems = itemsByOrder.get(order.id) ?? [];
    for (const item of lineItems) {
      itemLines += `  • ${item.quantity}× ${item.name} — ₹${(item.unitPrice * item.quantity).toFixed(2)}\n`;
    }
  }

  const upiId = restaurant.upiId ?? null;
  const totalStr = Number(bill.total).toFixed(2);
  const subtotalStr = Number(bill.subtotal).toFixed(2);
  const taxStr = Number(bill.tax).toFixed(2);

  const resendTableLabel = deriveTableLabel(sessionOrders, session.tableNumber);
  const resendTablePrefix = (() => {
    const uniqueTables = [...new Set(sessionOrders.map((o) => o.tableNumber).filter(Boolean))];
    return uniqueTables.length > 1 ? "Tables" : "Table";
  })();

  let message = `🧾 *Bill — ${restaurant.name}*\n`;
  message += `${resendTablePrefix}: *${resendTableLabel}*\n`;
  message += `Bill No: ${bill.billNumber}\n\n`;
  if (itemLines) message += `*Items:*\n${itemLines}\n`;
  message += `Subtotal: ₹${subtotalStr}\n`;
  if (bill.tax > 0) message += `Tax: ₹${taxStr}\n`;
  message += `*Total: ₹${totalStr}*\n`;
  if (upiId) {
    message += `\n💳 *Pay via UPI:* ${upiId}\n`;
    message += `Amount: ₹${totalStr}\n`;
    message += `Note: ${bill.billNumber}\n`;
  }
  message += `\nPlease send a screenshot of your payment confirmation to this number. Thank you! 🙏`;

  const sentViaBridge = await tryBridgeSend(user.restaurantId!, customerPhone, message);

  let whatsappUrl: string | null = null;
  if (!sentViaBridge) {
    const phone = customerPhone.replace(/\D/g, "");
    whatsappUrl = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
  }

  const now = new Date();
  await db.update(sessionBills).set({
    resentAt: now,
    resentCount: bill.resentCount + 1,
    updatedAt: now,
  }).where(eq(sessionBills.id, bill.id));

  logger.info({ sessionId, billId: bill.id, billNumber: bill.billNumber, resentCount: bill.resentCount + 1, sentViaBridge }, "[resendHistoryBill] bill resent");

  res.json({
    ok: true,
    billNumber: bill.billNumber,
    customerPhone,
    deliveryMethod: sentViaBridge ? "bridge" : "deeplink",
    sent: sentViaBridge,
    whatsappUrl: sentViaBridge ? null : whatsappUrl,
    resentCount: bill.resentCount + 1,
  });
};

// ─── Read-Only Owner Phone-Number Order Search ────────────────────────────────

const searchOrdersByPhone: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  const rawQuery = String(req.query["phone"] ?? req.query["q"] ?? "").trim();
  const queryDigits = rawQuery.replace(/\D/g, "");
  if (queryDigits.length < 4) {
    res.status(400).json({
      error: "Enter at least 4 digits of a phone number to search.",
      code: "PHONE_QUERY_TOO_SHORT",
    });
    return;
  }

  const page = Math.max(1, parseInt(String(req.query["page"] ?? "1"), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query["limit"] ?? "20"), 10) || 20));
  const offset = (page - 1) * limit;
  const revealPhone = String(req.query["reveal"] ?? "").toLowerCase() === "true" || req.query["reveal"] === "1";

  const orderModeFilter = typeof req.query["orderMode"] === "string" ? req.query["orderMode"].trim() : "";
  const paymentStatusFilter = typeof req.query["paymentStatus"] === "string" ? req.query["paymentStatus"].trim() : "";
  const orderStatusFilter = typeof req.query["orderStatus"] === "string" ? req.query["orderStatus"].trim() : "";
  const floorIdFilter = req.query["floorId"] ? parseInt(String(req.query["floorId"]), 10) : NaN;
  const roomIdFilter = req.query["roomId"] ? parseInt(String(req.query["roomId"]), 10) : NaN;
  const tableNumberFilter = typeof req.query["tableNumber"] === "string" ? req.query["tableNumber"].trim() : "";
  const fromParam = typeof req.query["from"] === "string" ? req.query["from"].trim() : "";
  const toParam = typeof req.query["to"] === "string" ? req.query["to"].trim() : "";

  // Normalize query digits cleanly without sacrificing partial suffix search:
  // - 10-digit, 11-digit (0-prefixed), 12-digit (91-prefixed) resolve to canonical variants + 10-digit suffix
  // - Any 4+ digit suffix uses indexed reverse(customer_phone_digits) LIKE reverse(suffix) || '%'
  let core10: string | null = null;
  if (queryDigits.length === 10) {
    core10 = queryDigits;
  } else if (queryDigits.length === 11 && queryDigits.startsWith("0")) {
    core10 = queryDigits.slice(1);
  } else if (queryDigits.length === 12 && queryDigits.startsWith("91")) {
    core10 = queryDigits.slice(2);
  }

  const suffixToMatch = core10 ?? queryDigits;
  const reversedPrefix = `${suffixToMatch.split("").reverse().join("")}%`;
  const exactVariants = core10 ? [core10, `91${core10}`, `0${core10}`] : [queryDigits];

  const phoneMatchCondition =
    core10 !== null
      ? or(
          inArray(orders.customerPhoneDigits, exactVariants),
          sql`reverse(${orders.customerPhoneDigits}) LIKE ${reversedPrefix}`,
        )
      : sql`reverse(${orders.customerPhoneDigits}) LIKE ${reversedPrefix}`;

  let fromDate: Date | null = null;
  let toDate: Date | null = null;
  if (fromParam) {
    const d = new Date(fromParam.includes("T") ? fromParam : `${fromParam}T00:00:00`);
    if (!isNaN(d.getTime())) fromDate = d;
  }
  if (toParam) {
    const d = new Date(toParam.includes("T") ? toParam : `${toParam}T23:59:59.999`);
    if (!isNaN(d.getTime())) toDate = d;
  }

  const whereClause = and(
    eq(orders.restaurantId, user.restaurantId),
    phoneMatchCondition,
    orderModeFilter &&
      orderModeFilter !== "all" &&
      (orderModeFilter === "dine_in" || orderModeFilter === "takeaway" || orderModeFilter === "room_service")
      ? eq(orders.orderMode, orderModeFilter)
      : undefined,
    paymentStatusFilter &&
      paymentStatusFilter !== "all" &&
      (paymentStatusFilter === "unpaid" ||
        paymentStatusFilter === "paid" ||
        paymentStatusFilter === "manual_review" ||
        paymentStatusFilter === "awaiting_verification")
      ? eq(orders.paymentStatus, paymentStatusFilter)
      : undefined,
    orderStatusFilter && orderStatusFilter !== "all"
      ? eq(
          orders.status,
          orderStatusFilter as
            | "ordered"
            | "pending_payment"
            | "awaiting_confirmation"
            | "pending"
            | "confirmed"
            | "preparing"
            | "ready"
            | "completed"
            | "cancelled"
            | "payment_failed",
        )
      : undefined,
    !isNaN(floorIdFilter) ? eq(orders.hotelFloorId, floorIdFilter) : undefined,
    !isNaN(roomIdFilter) ? eq(orders.hotelRoomId, roomIdFilter) : undefined,
    tableNumberFilter
      ? sql`${orders.tableNumber} ILIKE ${`%${tableNumberFilter}%`}`
      : undefined,
    fromDate ? gte(orders.createdAt, fromDate) : undefined,
    toDate ? lte(orders.createdAt, toDate) : undefined,
  );

  const [aggStats] = await db
    .select({
      total: sql<number>`count(*)::int`,
      paidOrders: sql<number>`count(*) FILTER (WHERE ${orders.paymentStatus} = 'paid')::int`,
      unpaidOrders: sql<number>`count(*) FILTER (WHERE ${orders.paymentStatus} <> 'paid' AND ${orders.status} NOT IN ('cancelled', 'payment_failed'))::int`,
      totalRevenue: sql<number>`coalesce(sum(CASE WHEN ${orders.status} NOT IN ('cancelled', 'payment_failed') THEN ${orders.total} ELSE 0 END), 0)::double precision`,
    })
    .from(orders)
    .where(whereClause);

  const total = aggStats?.total ?? 0;

  if (total === 0) {
    res.json({
      orders: [],
      total: 0,
      page,
      limit,
      totalPages: 0,
      queryDigits,
      summary: {
        totalOrders: 0,
        paidOrders: 0,
        unpaidOrders: 0,
        totalRevenue: 0,
      },
    });
    return;
  }

  const matchedOrders = await db
    .select({
      id: orders.id,
      sessionId: orders.sessionId,
      tableId: orders.tableId,
      tableNumber: orders.tableNumber,
      customerName: orders.customerName,
      customerPhone: orders.customerPhone,
      status: orders.status,
      subtotal: orders.subtotal,
      tax: orders.tax,
      total: orders.total,
      paymentStatus: orders.paymentStatus,
      paymentMethod: orders.paymentMethod,
      paymentVerificationStatus: orders.paymentVerificationStatus,
      verificationMethod: orders.verificationMethod,
      notes: orders.notes,
      hasScreenshot: sql<boolean>`(${orders.paymentScreenshotUrl} IS NOT NULL AND length(btrim(${orders.paymentScreenshotUrl})) > 0)`,
      orderMode: orders.orderMode,
      hotelStaySessionId: orders.hotelStaySessionId,
      hotelRoomId: orders.hotelRoomId,
      hotelFloorId: orders.hotelFloorId,
      roomNumber: orders.roomNumber,
      floorName: orders.floorName,
      paidAt: orders.paidAt,
      verifiedAt: orders.verifiedAt,
      createdAt: orders.createdAt,
      updatedAt: orders.updatedAt,
    })
    .from(orders)
    .where(whereClause)
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(limit)
    .offset(offset);

  const orderIds = matchedOrders.map((o) => o.id);
  const sessionIds = [
    ...new Set(matchedOrders.map((o) => o.sessionId).filter((id): id is number => id !== null)),
  ];
  const stayIds = [
    ...new Set(
      matchedOrders.map((o) => o.hotelStaySessionId).filter((id): id is number => id !== null),
    ),
  ];

  const [itemRows, billRows, stayRows] = await Promise.all([
    orderIds.length > 0
      ? db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds)).orderBy(asc(orderItems.id))
      : Promise.resolve([] as (typeof orderItems.$inferSelect)[]),
    sessionIds.length > 0
      ? db
          .select({
            id: sessionBills.id,
            sessionId: sessionBills.sessionId,
            billNumber: sessionBills.billNumber,
            status: sessionBills.status,
            subtotal: sessionBills.subtotal,
            tax: sessionBills.tax,
            total: sessionBills.total,
            verifiedAt: sessionBills.verifiedAt,
          })
          .from(sessionBills)
          .where(
            and(
              eq(sessionBills.restaurantId, user.restaurantId),
              inArray(sessionBills.sessionId, sessionIds),
              ne(sessionBills.status, "cancelled" as const),
            ),
          )
      : Promise.resolve(
          [] as Array<{
            id: number;
            sessionId: number;
            billNumber: string;
            status: typeof sessionBills.$inferSelect.status;
            subtotal: number;
            tax: number;
            total: number;
            verifiedAt: Date | null;
          }>,
        ),
    stayIds.length > 0
      ? db
          .select({
            id: hotelStaySessions.id,
            status: hotelStaySessions.status,
            guestName: hotelStaySessions.guestName,
          })
          .from(hotelStaySessions)
          .where(
            and(
              eq(hotelStaySessions.restaurantId, user.restaurantId),
              inArray(hotelStaySessions.id, stayIds),
            ),
          )
      : Promise.resolve(
          [] as Array<{
            id: number;
            status: typeof hotelStaySessions.$inferSelect.status;
            guestName: string | null;
          }>,
        ),
  ]);

  const itemsByOrder = new Map<number, (typeof orderItems.$inferSelect)[]>();
  for (const it of itemRows) {
    if (!itemsByOrder.has(it.orderId)) itemsByOrder.set(it.orderId, []);
    itemsByOrder.get(it.orderId)!.push(it);
  }

  const billBySession = new Map<number, (typeof billRows)[number]>();
  for (const b of billRows) {
    if (!billBySession.has(b.sessionId)) billBySession.set(b.sessionId, b);
  }

  const stayById = new Map(stayRows.map((s) => [s.id, s]));

  res.json({
    orders: matchedOrders.map((o) => {
      const bill = o.sessionId ? billBySession.get(o.sessionId) ?? null : null;
      const stayInfo = o.hotelStaySessionId ? stayById.get(o.hotelStaySessionId) ?? null : null;
      return {
        id: o.id,
        sessionId: o.sessionId,
        tableId: o.tableId,
        tableNumber: o.tableNumber,
        customerName: o.customerName,
        customerPhoneMasked: maskPhone(o.customerPhone),
        customerPhone: revealPhone ? o.customerPhone : null,
        status: o.status,
        subtotal: o.subtotal,
        tax: o.tax,
        total: o.total,
        paymentStatus: o.paymentStatus,
        paymentMethod: o.paymentMethod ?? null,
        paymentVerificationStatus: o.paymentVerificationStatus ?? null,
        verificationMethod: o.verificationMethod ?? null,
        notes: o.notes ?? null,
        hasScreenshot: Boolean(o.hasScreenshot),
        orderMode: o.orderMode ?? (o.tableId ? "dine_in" : "takeaway"),
        hotelStaySessionId: o.hotelStaySessionId ?? null,
        hotelRoomId: o.hotelRoomId ?? null,
        hotelFloorId: o.hotelFloorId ?? null,
        roomNumber: o.roomNumber ?? null,
        floorName: o.floorName ?? null,
        stayStatus: stayInfo?.status ?? null,
        stayGuestName: stayInfo?.guestName ?? null,
        paidAt: o.paidAt?.toISOString() ?? null,
        verifiedAt: o.verifiedAt?.toISOString() ?? null,
        createdAt: o.createdAt.toISOString(),
        updatedAt: o.updatedAt.toISOString(),
        items: (itemsByOrder.get(o.id) ?? []).map((it) => ({
          id: it.id,
          name: it.name,
          quantity: it.quantity,
          unitPrice: it.unitPrice,
          isVeg: it.isVeg,
          notes: it.notes ?? null,
        })),
        sessionBill: bill
          ? {
              id: bill.id,
              billNumber: bill.billNumber,
              status: bill.status,
              subtotal: bill.subtotal,
              tax: bill.tax,
              total: bill.total,
              verifiedAt: bill.verifiedAt?.toISOString() ?? null,
            }
          : null,
      };
    }),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    queryDigits,
    summary: {
      totalOrders: aggStats?.total ?? 0,
      paidOrders: aggStats?.paidOrders ?? 0,
      unpaidOrders: aggStats?.unpaidOrders ?? 0,
      totalRevenue: Number((aggStats?.totalRevenue ?? 0).toFixed(2)),
    },
  });
};

const getOwnerOrderScreenshot: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  const orderId = parseInt(String(req.params.orderId), 10);
  if (isNaN(orderId) || orderId <= 0) {
    res.status(400).json({ error: "Invalid order ID" });
    return;
  }

  const [order] = await db
    .select({
      id: orders.id,
      paymentScreenshotUrl: orders.paymentScreenshotUrl,
    })
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId)))
    .limit(1);

  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return;
  }

  const normalizedUrl = normalizeStoredScreenshotUrl(order.paymentScreenshotUrl);
  if (!normalizedUrl) {
    res.status(404).json({ error: "No screenshot available for this order" });
    return;
  }

  res.json({ orderId: order.id, screenshotUrl: normalizedUrl });
};

// ─── Routes ───────────────────────────────────────────────────────────────────

router.get("/owner/restaurant/summary", requireOwner, getRestaurantSummary);
router.patch("/owner/tables/seating-mode", requireOwner, updateSeatingMode);
router.get("/owner/profile", requireOwner, requireProfilePinUnlock, getOwnerProfile);
router.put("/owner/profile", requireOwner, requireProfilePinUnlock, updateOwnerProfile);
router.get("/owner/restaurant", requireOwner, retiredRestaurantEndpoint);
router.put("/owner/restaurant", requireOwner, retiredRestaurantEndpoint);
router.put("/owner/account", requireOwner, updateAccount);

router.get("/owner/categories", requireOwner, listCategories);
router.post("/owner/categories", requireOwner, createCategory);
router.put("/owner/categories/:categoryId", requireOwner, updateCategory);
router.delete("/owner/categories/:categoryId", requireOwner, deleteCategory);

router.get("/owner/menu-items", requireOwner, listMenuItems);
router.post("/owner/menu-items", requireOwner, createMenuItem);
router.put("/owner/menu-items/:itemId", requireOwner, updateMenuItem);
router.delete("/owner/menu-items/:itemId", requireOwner, deleteMenuItem);

router.get("/owner/tables", requireOwner, listTables);
router.post("/owner/tables", requireOwner, createTable);
router.patch("/owner/tables/areas/rename", requireOwner, renameTableArea);
router.patch("/owner/tables/:tableId", requireOwner, updateTable);
router.delete("/owner/tables/:tableId", requireOwner, deleteTable);
router.post("/owner/tables/:tableId/qr", requireOwner, regenerateQr);

router.get("/owner/orders/stream", requireOwner, streamOrders);
router.get("/owner/orders/search-by-phone", requireOwner, searchOrdersByPhone);
router.get("/owner/orders", requireOwner, listOrders);
router.get("/owner/orders/:orderId/screenshot", requireOwner, getOwnerOrderScreenshot);
router.get("/owner/orders/:orderId", requireOwner, getOwnerOrder);
router.put("/owner/orders/:orderId", requireOwner, updateOrder);
router.patch("/owner/orders/:orderId", requireOwner, updateOrder);
router.post("/owner/orders/:orderId/verify-upi", requireOwner, verifyUpiPayment);
router.post("/owner/orders/:orderId/reject-upi", requireOwner, rejectUpiPayment);
router.get("/owner/orders/:orderId/whatsapp", requireOwner, getWhatsappBill);
router.get("/owner/orders/:orderId/bill", requireOwner, getBill);
router.get("/bills/:token/image", serveBillImageRaw); // raw PNG (og:image src)
router.get("/bills/:token", serveBillPage);           // OG HTML page
router.get("/b/:shortId", serveBillShort);            // short URL in WhatsApp messages
// Only session-based billing is supported.

router.get("/owner/stats", requireOwner, getStats);
router.get("/owner/sessions", requireOwner, listSessions);
router.post("/owner/sessions/:sessionId/bill", requireOwner, generateBill);
router.get("/owner/sessions/:sessionId/bill", requireOwner, getSessionBill);
router.post("/owner/sessions/:sessionId/bill/send", requireOwner, sendSessionBill);
router.get("/owner/sessions/:sessionId/bill/screenshot", requireOwner, getSessionBillScreenshot);
router.patch("/owner/sessions/:sessionId/bill/approve", requireOwner, approveSessionBill);
router.patch("/owner/sessions/:sessionId/bill/reject", requireOwner, rejectSessionBill);
router.patch("/owner/sessions/:sessionId/bill/mark-paid", requireOwner, markSessionBillPaid);
router.get("/owner/customers/analytics", requireOwner, getCustomerAnalytics);

router.get("/owner/history", requireOwner, getHistory);
router.get("/owner/history/revenue", requireOwner, getHistoryRevenue);
router.get("/owner/history/:sessionId", requireOwner, getHistorySession);
router.get("/owner/history/:sessionId/bill/screenshot", requireOwner, getHistoryScreenshot);
router.post("/owner/history/:sessionId/bill/resend", requireOwner, resendHistoryBill);

// ─── Image Upload ─────────────────────────────────────────────────────────────

const ALLOWED_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];
const ALLOWED_IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp"];
const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB — checked by multer before sharp

/** Max dimension (px) — images wider/taller are resized down, preserving aspect ratio */
const MAX_IMAGE_DIMENSION = 1200;

/** WebP quality (0–100). Targets roughly 100–300 KB for food photos */
const WEBP_QUALITY = 80;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_SIZE_BYTES },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_IMAGE_MIME_TYPES.includes(file.mimetype)) {
      cb(new Error("Only JPG, PNG, and WEBP images are allowed"));
      return;
    }
    const ext = extname(file.originalname).toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.includes(ext)) {
      cb(new Error("Only JPG, PNG, and WEBP images are allowed"));
      return;
    }
    cb(null, true);
  },
});

const uploadImage: RequestHandler = async (req, res) => {
  if (!req.file) {
    res.status(400).json({ error: "No image file provided" });
    return;
  }
  if (req.file.size === 0) {
    res.status(400).json({ error: "The uploaded file is empty or corrupted" });
    return;
  }
  try {
    // Resize to max 1200 px (width or height) and convert to WebP
    const processed = await sharp(req.file.buffer)
      .resize(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, {
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer();

    const id = randomUUID();
    await db.insert(imageBlobs).values({
      id,
      data: processed.toString("base64"),
      contentType: "image/webp",
    });

    req.log.info(
      { id, originalBytes: req.file.size, processedBytes: processed.length },
      "Image uploaded and compressed",
    );

    res.json({ imageUrl: `/api/images/${id}` });
  } catch (err) {
    req.log.error({ err }, "Image upload — processing or DB write failed");
    res.status(500).json({ error: "Upload failed. Please try again." });
  }
};

router.post(
  "/owner/upload-image",
  requireOwner,
  (req, res, next) => {
    upload.single("image")(req, res, (err) => {
      if (!err) { next(); return; }
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          res.status(400).json({ error: `Image must be smaller than 5 MB` });
        } else {
          res.status(400).json({ error: `Upload error: ${err.message}` });
        }
      } else {
        res.status(400).json({ error: (err as Error).message ?? "Invalid image file" });
      }
    });
  },
  uploadImage,
);

// ── Owner Staff Management (Phase 2) ─────────────────────────────────────────

const listStaff: RequestHandler = async (req, res) => {
  const user = req.user!;
  const staffList = await db
    .select({
      id: restaurantStaff.id,
      restaurantId: restaurantStaff.restaurantId,
      name: restaurantStaff.name,
      phone: restaurantStaff.phone,
      role: restaurantStaff.role,
      tokenVersion: restaurantStaff.tokenVersion,
      isActive: restaurantStaff.isActive,
      connectionPinExpiresAt: restaurantStaff.connectionPinExpiresAt,
      createdAt: restaurantStaff.createdAt,
      updatedAt: restaurantStaff.updatedAt,
    })
    .from(restaurantStaff)
    .where(eq(restaurantStaff.restaurantId, user.restaurantId!))
    .orderBy(desc(restaurantStaff.createdAt));

  const now = new Date();
  const formatted = staffList.map((s: {
    id: number;
    restaurantId: number;
    name: string;
    phone: string | null;
    role: string;
    tokenVersion: number;
    isActive: boolean;
    connectionPinExpiresAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }) => ({
    id: s.id,
    restaurantId: s.restaurantId,
    name: s.name,
    phone: s.phone,
    role: s.role,
    isActive: s.isActive,
    hasActivePin: Boolean(s.connectionPinExpiresAt && s.connectionPinExpiresAt > now),
    pinExpiresAt: s.connectionPinExpiresAt,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  }));

  res.json({ staff: formatted });
};

const createStaff: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No restaurant found for this account" });
    return;
  }
  const { name, role, phone } = req.body as { name?: string; role?: string; phone?: string };

  if (!name || typeof name !== "string" || !name.trim()) {
    res.status(400).json({ error: "Staff member name is required" });
    return;
  }
  if (!role || (role !== "waiter" && role !== "chef")) {
    res.status(400).json({ error: "Role must be either 'waiter' or 'chef'" });
    return;
  }

  try {
    const [created] = await db
      .insert(restaurantStaff)
      .values({
        restaurantId: user.restaurantId,
        name: name.trim(),
        role,
        phone: phone?.trim() || null,
        isActive: true,
        tokenVersion: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning({
        id: restaurantStaff.id,
        restaurantId: restaurantStaff.restaurantId,
        name: restaurantStaff.name,
        phone: restaurantStaff.phone,
        role: restaurantStaff.role,
        isActive: restaurantStaff.isActive,
        createdAt: restaurantStaff.createdAt,
      });

    req.log.info({ staffId: created.id, restaurantId: user.restaurantId, role: created.role }, "[Staff] Created new staff profile");
    res.status(201).json({ staff: created });
  } catch (err: any) {
    const pgCode = err?.code || err?.cause?.code;
    const msg = String(err?.cause?.message || err?.message || "");
    if (pgCode === "23505" || msg.includes("idx_restaurant_staff_phone_unique")) {
      res.status(409).json({ error: "A staff member with this phone number already exists" });
      return;
    }
    throw err;
  }
};

const generateStaffPin: RequestHandler = async (req, res) => {
  const user = req.user!;
  const staffId = parseInt(String(req.params.staffId), 10);
  if (isNaN(staffId)) {
    res.status(400).json({ error: "Invalid staff ID" });
    return;
  }

  const [staff] = await db
    .select()
    .from(restaurantStaff)
    .where(and(eq(restaurantStaff.id, staffId), eq(restaurantStaff.restaurantId, user.restaurantId!)))
    .limit(1);

  if (!staff) {
    res.status(404).json({ error: "Staff member not found" });
    return;
  }

  // Generate random 6-digit connection PIN (100000 - 999999)
  let pin = "";
  let digest = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const rawNum = randomInt(100000, 1000000);
    pin = String(rawNum);
    digest = hashPinDigest(pin);

    const [existing] = await db
      .select({ id: restaurantStaff.id })
      .from(restaurantStaff)
      .where(
        and(
          eq(restaurantStaff.connectionPinDigest, digest),
          gt(restaurantStaff.connectionPinExpiresAt, new Date()),
        ),
      )
      .limit(1);

    if (!existing) break;
  }

  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

  await db
    .update(restaurantStaff)
    .set({
      connectionPinDigest: digest,
      connectionPinExpiresAt: expiresAt,
      connectionPinCreatedAt: new Date(),
      isActive: true, // Re-enable staff if previously disconnected
      updatedAt: new Date(),
    })
    .where(eq(restaurantStaff.id, staff.id));

  req.log.info({ staffId: staff.id, restaurantId: user.restaurantId }, "[Staff] Generated new connection PIN");

  // PIN is returned to the owner ONCE. Never logged, never stored plaintext in the DB.
  res.json({
    pin,
    expiresAt,
    staffId: staff.id,
    name: staff.name,
    role: staff.role,
  });
};

const disconnectStaff: RequestHandler = async (req, res) => {
  const user = req.user!;
  const staffId = parseInt(String(req.params.staffId), 10);
  if (isNaN(staffId)) {
    res.status(400).json({ error: "Invalid staff ID" });
    return;
  }

  const [staff] = await db
    .select()
    .from(restaurantStaff)
    .where(and(eq(restaurantStaff.id, staffId), eq(restaurantStaff.restaurantId, user.restaurantId!)))
    .limit(1);

  if (!staff) {
    res.status(404).json({ error: "Staff member not found" });
    return;
  }

  // Disconnect immediately revokes tokens (tokenVersion + 1) and disables access
  await db
    .update(restaurantStaff)
    .set({
      isActive: false,
      tokenVersion: staff.tokenVersion + 1,
      connectionPinDigest: null,
      connectionPinExpiresAt: null,
      updatedAt: new Date(),
    })
    .where(eq(restaurantStaff.id, staff.id));

  req.log.info({ staffId: staff.id, restaurantId: user.restaurantId }, "[Staff] Disconnected staff member");
  res.json({ success: true, message: "Staff member disconnected and tokens revoked" });
};

const reconnectStaff: RequestHandler = async (req, res) => {
  const user = req.user!;
  const staffId = parseInt(String(req.params.staffId), 10);
  if (isNaN(staffId)) {
    res.status(400).json({ error: "Invalid staff ID" });
    return;
  }

  const [staff] = await db
    .select()
    .from(restaurantStaff)
    .where(and(eq(restaurantStaff.id, staffId), eq(restaurantStaff.restaurantId, user.restaurantId!)))
    .limit(1);

  if (!staff) {
    res.status(404).json({ error: "Staff member not found" });
    return;
  }

  await db
    .update(restaurantStaff)
    .set({
      isActive: true,
      updatedAt: new Date(),
    })
    .where(eq(restaurantStaff.id, staff.id));

  req.log.info({ staffId: staff.id, restaurantId: user.restaurantId }, "[Staff] Re-enabled staff member");
  res.json({ success: true, message: "Staff member re-enabled. Generate a PIN to connect." });
};

/**
 * GET /owner/waiters
 * Returns active waiters only for owner floor management dropdowns.
 */
const listWaiters: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.json([]);
    return;
  }

  const waiters = await db
    .select({
      id: restaurantStaff.id,
      name: restaurantStaff.name,
      role: restaurantStaff.role,
      isActive: restaurantStaff.isActive,
    })
    .from(restaurantStaff)
    .where(
      and(
        eq(restaurantStaff.restaurantId, user.restaurantId),
        eq(restaurantStaff.role, "waiter"),
        eq(restaurantStaff.isActive, true),
      ),
    )
    .orderBy(restaurantStaff.name);

  res.json(waiters);
};

/**
 * POST /owner/sessions/:sessionId/assign-waiter
 * Sets table_sessions.assigned_waiter_id and cascades to active orders with assignment_source = 'inherited'.
 * Records to session_activity_logs.
 */
const assignSessionWaiter: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const sessionId = parseInt(String(req.params.sessionId), 10);
  if (isNaN(sessionId)) {
    res.status(400).json({ error: "Invalid session ID" });
    return;
  }

  const { waiterId } = req.body as { waiterId: number | null };

  // Validate waiter if provided
  let selectedWaiterName: string | null = null;
  if (waiterId !== null && waiterId !== undefined) {
    if (typeof waiterId !== "number") {
      res.status(400).json({ error: "waiterId must be a number or null" });
      return;
    }

    const [waiter] = await db
      .select({ id: restaurantStaff.id, name: restaurantStaff.name, role: restaurantStaff.role, isActive: restaurantStaff.isActive })
      .from(restaurantStaff)
      .where(
        and(
          eq(restaurantStaff.id, waiterId),
          eq(restaurantStaff.restaurantId, user.restaurantId),
          eq(restaurantStaff.role, "waiter"),
          eq(restaurantStaff.isActive, true),
        ),
      )
      .limit(1);

    if (!waiter) {
      res.status(400).json({ error: "Selected staff member is not an active waiter in this restaurant" });
      return;
    }
    selectedWaiterName = waiter.name;
  }

  const targetWaiterId = (waiterId === undefined || waiterId === null) ? null : waiterId;

  // Run assignment transaction
  const result = await db.transaction(async (tx) => {
    // Step 1: Lock table_sessions row first
    const [session] = await tx
      .select()
      .from(tableSessions)
      .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.restaurantId, user.restaurantId!)))
      .limit(1)
      .for("update");

    if (!session) {
      return null;
    }

    const previousWaiterId = session.assignedWaiterId;

    // Step 2: Update session primary waiter
    await tx
      .update(tableSessions)
      .set({
        assignedWaiterId: targetWaiterId,
        updatedAt: new Date(),
      })
      .where(eq(tableSessions.id, session.id));

    // Step 3: Atomic single-statement conditional SQL update on active inherited orders
    // Active orders: 'ordered', 'preparing', 'ready'
    // Manual overrides and completed/cancelled orders are strictly preserved!
    const cascadedOrders = await tx
      .update(orders)
      .set({
        assignedWaiterId: targetWaiterId,
        assignmentSource: "inherited",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(orders.sessionId, session.id),
          eq(orders.restaurantId, user.restaurantId!),
          inArray(orders.status, ["ordered", "preparing", "ready"]),
          or(eq(orders.assignmentSource, "inherited"), isNull(orders.assignmentSource)),
        ),
      )
      .returning({ id: orders.id });

    // Step 4: Insert session activity log in same transaction
    await tx.insert(sessionActivityLogs).values({
      restaurantId: user.restaurantId!,
      sessionId: session.id,
      action: previousWaiterId !== null ? "session_waiter_reassigned" : "session_waiter_assigned",
      actorType: "owner",
      userActorId: user.id,
      staffActorId: null,
      metadata: {
        previousWaiterId,
        newWaiterId: targetWaiterId,
        waiterName: selectedWaiterName,
        cascadedOrdersCount: cascadedOrders.length,
      },
      createdAt: new Date(),
    });

    return {
      sessionId: session.id,
      assignedWaiterId: targetWaiterId,
      cascadedOrdersCount: cascadedOrders.length,
    };
  });

  if (!result) {
    res.status(404).json({ error: "Session not found" });
    return;
  }

  req.log.info(
    { sessionId, targetWaiterId, cascadedCount: result.cascadedOrdersCount, restaurantId: user.restaurantId },
    "[WaiterAssignment] Session waiter assigned",
  );
  res.json({ success: true, ...result });
};

/**
 * POST /owner/orders/:orderId/assign-waiter
 * Manual override for an individual order.
 * Sets orders.assigned_waiter_id and assignment_source = 'manual_override'.
 * Preserves completed/cancelled orders.
 * Records to order_activity_logs.
 * Uses consistent session-first locking protocol (table_sessions -> orders).
 */
const assignOrderWaiter: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const orderId = parseInt(String(req.params.orderId), 10);
  if (isNaN(orderId)) {
    res.status(400).json({ error: "Invalid order ID" });
    return;
  }

  const { waiterId } = req.body as { waiterId: number };
  if (!waiterId || typeof waiterId !== "number") {
    res.status(400).json({ error: "A valid numeric waiterId is required" });
    return;
  }

  const [waiter] = await db
    .select({ id: restaurantStaff.id, name: restaurantStaff.name, role: restaurantStaff.role, isActive: restaurantStaff.isActive })
    .from(restaurantStaff)
    .where(
      and(
        eq(restaurantStaff.id, waiterId),
        eq(restaurantStaff.restaurantId, user.restaurantId),
        eq(restaurantStaff.role, "waiter"),
        eq(restaurantStaff.isActive, true),
      ),
    )
    .limit(1);

  if (!waiter) {
    res.status(400).json({ error: "Selected staff member is not an active waiter in this restaurant" });
    return;
  }

  const result = await db.transaction(async (tx) => {
    // Consistent lock hierarchy: Session -> Order -> Mutation/Log
    // Step 1: Pre-lookup order to determine its session ID
    const [orderLookup] = await tx
      .select({ id: orders.id, sessionId: orders.sessionId })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .limit(1);

    if (!orderLookup) {
      return { status: 404, error: "Order not found", data: null };
    }

    // Step 2: If order belongs to a session, lock the parent session row first
    if (orderLookup.sessionId) {
      await tx
        .select({ id: tableSessions.id })
        .from(tableSessions)
        .where(and(eq(tableSessions.id, orderLookup.sessionId), eq(tableSessions.restaurantId, user.restaurantId!)))
        .limit(1)
        .for("update");
    }

    // Step 3: Lock the target order row second
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .limit(1)
      .for("update");

    if (!order) {
      return { status: 404, error: "Order not found", data: null };
    }

    if (order.status === "completed" || order.status === "cancelled") {
      return { status: 400, error: `Cannot reassign ${order.status} orders`, data: null };
    }

    const previousWaiterId = order.assignedWaiterId;
    const previousSource = order.assignmentSource;

    await tx
      .update(orders)
      .set({
        assignedWaiterId: waiter.id,
        assignmentSource: "manual_override",
        updatedAt: new Date(),
      })
      .where(eq(orders.id, order.id));

    await tx.insert(orderActivityLogs).values({
      restaurantId: user.restaurantId!,
      sessionId: order.sessionId ?? null,
      orderId: order.id,
      action: "order_waiter_override",
      previousStatus: order.status,
      newStatus: order.status,
      actorType: "owner",
      userActorId: user.id,
      staffActorId: null,
      metadata: {
        previousWaiterId,
        newWaiterId: waiter.id,
        waiterName: waiter.name,
        previousSource,
      },
      createdAt: new Date(),
    });

    return {
      status: 200,
      error: null,
      data: {
        success: true,
        orderId: order.id,
        assignedWaiterId: waiter.id,
        assignedWaiterName: waiter.name,
        assignmentSource: "manual_override",
      },
    };
  });

  if (result.error) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  req.log.info({ orderId, waiterId: waiter.id, restaurantId: user.restaurantId }, "[WaiterAssignment] Order waiter manually overridden");
  res.json(result.data);
};

/**
 * POST /owner/orders/:orderId/revert-waiter
 * Reverts an overridden order back to session inherited waiter.
 * If session waiter is inactive or session unassigned, assignedWaiterId becomes null.
 * Sets assignment_source = 'inherited'.
 * Records to order_activity_logs.
 * Uses consistent session-first locking protocol (table_sessions -> orders).
 */
const revertOrderWaiter: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const orderId = parseInt(String(req.params.orderId), 10);
  if (isNaN(orderId)) {
    res.status(400).json({ error: "Invalid order ID" });
    return;
  }

  const result = await db.transaction(async (tx) => {
    // Consistent lock hierarchy: Session -> Order -> Mutation/Log
    // Step 1: Pre-lookup order to determine its session ID
    const [orderLookup] = await tx
      .select({ id: orders.id, sessionId: orders.sessionId })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .limit(1);

    if (!orderLookup) {
      return { status: 404, error: "Order not found", data: null };
    }

    let sessionAssignedWaiterId: number | null = null;

    // Step 2: If order belongs to a session, lock the parent session row first
    if (orderLookup.sessionId) {
      const [session] = await tx
        .select({ id: tableSessions.id, assignedWaiterId: tableSessions.assignedWaiterId })
        .from(tableSessions)
        .where(and(eq(tableSessions.id, orderLookup.sessionId), eq(tableSessions.restaurantId, user.restaurantId!)))
        .limit(1)
        .for("update");

      if (session) {
        sessionAssignedWaiterId = session.assignedWaiterId;
      }
    }

    // Step 3: Lock the target order row second
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, user.restaurantId!)))
      .limit(1)
      .for("update");

    if (!order) {
      return { status: 404, error: "Order not found", data: null };
    }

    if (order.status === "completed" || order.status === "cancelled") {
      return { status: 400, error: `Cannot reassign ${order.status} orders`, data: null };
    }

    let targetWaiterId: number | null = null;
    let targetWaiterName: string | null = null;

    if (sessionAssignedWaiterId) {
      const [activeWaiter] = await tx
        .select({ id: restaurantStaff.id, name: restaurantStaff.name })
        .from(restaurantStaff)
        .where(
          and(
            eq(restaurantStaff.id, sessionAssignedWaiterId),
            eq(restaurantStaff.restaurantId, user.restaurantId!),
            eq(restaurantStaff.role, "waiter"),
            eq(restaurantStaff.isActive, true),
          ),
        )
        .limit(1);

      if (activeWaiter) {
        targetWaiterId = activeWaiter.id;
        targetWaiterName = activeWaiter.name;
      }
    }

    const previousWaiterId = order.assignedWaiterId;

    await tx
      .update(orders)
      .set({
        assignedWaiterId: targetWaiterId,
        assignmentSource: "inherited",
        updatedAt: new Date(),
      })
      .where(eq(orders.id, order.id));

    await tx.insert(orderActivityLogs).values({
      restaurantId: user.restaurantId!,
      sessionId: order.sessionId ?? null,
      orderId: order.id,
      action: "order_waiter_reverted",
      previousStatus: order.status,
      newStatus: order.status,
      actorType: "owner",
      userActorId: user.id,
      staffActorId: null,
      metadata: {
        previousWaiterId,
        newWaiterId: targetWaiterId,
        waiterName: targetWaiterName,
        assignmentSource: "inherited",
      },
      createdAt: new Date(),
    });

    return {
      status: 200,
      error: null,
      data: {
        success: true,
        orderId: order.id,
        assignedWaiterId: targetWaiterId,
        assignedWaiterName: targetWaiterName,
        assignmentSource: "inherited",
      },
    };
  });

  if (result.error) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  req.log.info({ orderId, targetWaiterId: result.data.assignedWaiterId, restaurantId: user.restaurantId }, "[WaiterAssignment] Order waiter reverted to inherited");
  res.json(result.data);
};

/**
 * GET /api/owner/chef-mode
 * Returns the current Chef Mode status (chefDashboardEnabled) for the authenticated owner's restaurant.
 */
const getChefMode: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No restaurant found for this account" });
    return;
  }

  const [restaurant] = await db
    .select({ chefDashboardEnabled: restaurants.chefDashboardEnabled })
    .from(restaurants)
    .where(eq(restaurants.id, user.restaurantId))
    .limit(1);

  if (!restaurant) {
    res.status(404).json({ error: "Restaurant not found" });
    return;
  }

  res.json({ chefDashboardEnabled: Boolean(restaurant.chefDashboardEnabled) });
};

/**
 * PATCH /api/owner/chef-mode
 * Updates the Chef Mode status (chefDashboardEnabled) for the authenticated owner's restaurant.
 * Strictly validates boolean input.
 * Executes within a transaction locking the restaurant row with FOR UPDATE as the serialization point.
 */
const updateChefMode: RequestHandler = async (req, res) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No restaurant found for this account" });
    return;
  }

  const { chefDashboardEnabled } = req.body as { chefDashboardEnabled?: unknown };
  if (typeof chefDashboardEnabled !== "boolean") {
    res.status(400).json({ error: "chefDashboardEnabled must be a boolean (true or false)" });
    return;
  }

  const result = await db.transaction(async (tx) => {
    // Acquire row-level lock on the restaurant row as the serialization point
    const [resto] = await tx
      .select({ id: restaurants.id, chefDashboardEnabled: restaurants.chefDashboardEnabled })
      .from(restaurants)
      .where(eq(restaurants.id, user.restaurantId))
      .limit(1)
      .for("update");

    if (!resto) {
      return { status: 404, error: "Restaurant not found", data: null };
    }

    const [updated] = await tx
      .update(restaurants)
      .set({
        chefDashboardEnabled,
        updatedAt: new Date(),
      })
      .where(eq(restaurants.id, user.restaurantId))
      .returning({ chefDashboardEnabled: restaurants.chefDashboardEnabled });

    return {
      status: 200,
      error: null,
      data: { chefDashboardEnabled: Boolean(updated.chefDashboardEnabled) },
    };
  });

  if (result.error) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  req.log.info(
    { restaurantId: user.restaurantId, chefDashboardEnabled: result.data!.chefDashboardEnabled },
    "[ChefMode] Owner updated chef_dashboard_enabled setting",
  );
  res.json(result.data);
};

router.get("/owner/staff", requireOwner, listStaff);
router.post("/owner/staff", requireOwner, createStaff);
router.post("/owner/staff/:staffId/pin", requireOwner, generateStaffPin);
router.post("/owner/staff/:staffId/disconnect", requireOwner, disconnectStaff);
router.post("/owner/staff/:staffId/reconnect", requireOwner, reconnectStaff);
router.get("/owner/waiters", requireOwner, listWaiters);
router.post("/owner/sessions/:sessionId/assign-waiter", requireOwner, assignSessionWaiter);
router.post("/owner/orders/:orderId/assign-waiter", requireOwner, assignOrderWaiter);
router.post("/owner/orders/:orderId/revert-waiter", requireOwner, revertOrderWaiter);
router.get("/owner/chef-mode", requireOwner, getChefMode);
router.patch("/owner/chef-mode", requireOwner, updateChefMode);

export default router;
