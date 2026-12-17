import { Router } from "express";
import { db } from "@workspace/db";
import {
  restaurants,
  menuCategories,
  menuItems,
  restaurantTables,
  orders,
  orderItems,
  notifications,
  tableSessions,
  sessionBills,
  restaurantStaff,
  hotelFloors,
  hotelRooms,
  hotelStaySessions,
  hotelComplimentaryAmenities,
  hotelAmenityRequests,
} from "@workspace/db";
import { eq, and, inArray, desc, ne, isNotNull, isNull, asc } from "drizzle-orm";
import { sql } from "drizzle-orm";

const OPEN_DINE_IN_SESSION_STATUSES = [
  "active",
  "awaiting_payment",
  "awaiting_verification",
] as const;

function parseNormalizedAreaTableKey(raw: string): { key: string; hasArea: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const middleDotIdx = trimmed.lastIndexOf("·");
  if (middleDotIdx !== -1) {
    const area = trimmed.slice(0, middleDotIdx).trim().toLowerCase();
    const table = trimmed.slice(middleDotIdx + 1).trim().toLowerCase();
    if (area && table) {
      return { key: `${area}::${table}`, hasArea: true };
    }
    const fallback = (area || table).toLowerCase();
    return fallback ? { key: fallback, hasArea: false } : null;
  }

  const dotIdx = trimmed.lastIndexOf(".");
  if (dotIdx !== -1) {
    const area = trimmed.slice(0, dotIdx).trim().toLowerCase();
    const table = trimmed.slice(dotIdx + 1).trim().toLowerCase();
    if (area && table) {
      return { key: `${area}::${table}`, hasArea: true };
    }
    const fallback = (area || table).toLowerCase();
    return fallback ? { key: fallback, hasArea: false } : null;
  }

  return { key: trimmed.toLowerCase(), hasArea: false };
}
import type { RequestHandler } from "express";
import Razorpay from "razorpay";
import { normalizeRestaurantParam, isNumericRestaurantParam } from "@workspace/url-utils";
import { emitOrderEvent } from "../lib/orderEvents";
import { extractPaymentData, matchPayment, isOcrConfigured } from "../services/ocr";
import { evaluateRestaurantEligibility } from "../lib/restaurantEligibility";
import {
  classifyCustomerOrder,
  getOrderCompletionTimestamp,
} from "../lib/customerOrderClassification";
import {
  confirmCustomerPhoneOtpChallenge,
  createCustomerPhoneOtpChallenge,
  extractVerifiedCustomerPhone,
  extractVerifiedCustomerPhoneClaims,
  getStaySettlementSummaries,
  isHotelPhoneOtpEnabled,
  resolveOrCreateHotelOrderSession,
  setVerifiedCustomerPhoneCookie,
  signCustomerPhoneProofToken,
  type OrderMode,
} from "../lib/hotelService";
import { maskPhone } from "../lib/profilePinCrypto";
import { respondSecurityContention } from "../lib/securityTx";
import {
  clearHotelStayPinProofCookie,
  extractHotelStayPinProof,
  setHotelStayPinProofCookie,
} from "../lib/hotelGuestPinCrypto";
import {
  PIN_PENDING_RESET_STATUSES,
  requestForgotPinReset,
  requiresPinAuthorizationForStay,
  verifyMenuStayPin,
} from "../lib/hotelGuestPinService";

const router = Router();

/**
 * Thrown when a dine-in table is already occupied by an active session
 * belonging to a different phone number (RULE 3). Used to unwind out of a
 * db.transaction() and map to a 409 TABLE_SESSION_CONFLICT response.
 */
class TableSessionConflictError extends Error {}

class HotelOrderValidationError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** True if `err` is a Postgres unique-constraint violation (SQLSTATE 23505). */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === "23505";
}

/**
 * Feature flag: ENABLE_CUSTOMER_RAZORPAY
 * When false (default): Razorpay customer checkout is disabled.
 * When true: legacy per-restaurant Razorpay checkout is available.
 * Set ENABLE_CUSTOMER_RAZORPAY=true in env to re-enable for rollback.
 */
const isCustomerRazorpayEnabled = () => process.env["ENABLE_CUSTOMER_RAZORPAY"] === "true";

/**
 * Feature flag: ENABLE_PAYMENT_OCR
 * When false (default): screenshot is stored and marked awaiting_verification;
 *   restaurant staff verify manually via the dashboard.
 * When true: Google Vision OCR + OpenAI extraction pipeline runs automatically.
 * Set ENABLE_PAYMENT_OCR=true to re-enable AI verification in future.
 */
const isPaymentOcrEnabled = () => process.env["ENABLE_PAYMENT_OCR"] === "true";

/**
 * Resolve a restaurant by either numeric ID (backward-compat) or slug.
 * Numeric IDs keep all existing QR codes working indefinitely.
 * Slug-based URLs are used for all new QR codes and shared links.
 *
 * All param normalisation (URL-decode, trim, lowercase) is performed by the
 * shared @workspace/url-utils utility so frontend and backend stay in sync.
 */
async function resolveRestaurantByParam(
  req: import("express").Request,
  raw: string,
  options: { includeInactive?: boolean } = {},
) {
  const param = normalizeRestaurantParam(raw);
  if (!param) return null;
  const includeInactive = options.includeInactive ?? false;

  if (isNumericRestaurantParam(param)) {
    const idNum = parseInt(param, 10);
    const [r] = await db
      .select()
      .from(restaurants)
      .where(
        includeInactive
          ? eq(restaurants.id, idNum)
          : and(eq(restaurants.id, idNum), eq(restaurants.isActive, true)),
      )
      .limit(1);
    if (!r) {
      req.log.warn({ param, raw }, "Restaurant lookup — numeric ID not found");
    }
    return r ?? null;
  }

  // Slug lookup — lower(slug) = already-lowercased param
  const [r] = await db
    .select()
    .from(restaurants)
    .where(
      includeInactive
        ? sql`lower(${restaurants.slug}) = ${param}`
        : and(sql`lower(${restaurants.slug}) = ${param}`, eq(restaurants.isActive, true)),
    )
    .limit(1);
  if (!r) {
    req.log.warn({ param, raw, ua: req.headers["user-agent"] }, "Restaurant lookup — slug not found");
  }
  return r ?? null;
}

// GET /menu/:restaurantId — public menu for customers (accepts numeric ID or slug)
const getPublicMenu: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId), {
    includeInactive: true,
  });

  if (!restaurant) {
    res.status(404).json({ error: "Restaurant not found" });
    return;
  }

  const eligibility = evaluateRestaurantEligibility(restaurant, new Date());
  const restaurantId = restaurant.id;

  const {
    razorpayKeyId: _rzpKeyId,
    razorpayKeySecret: _secret,
    razorpayWebhookSecret: _rzpWebhookSecret,
    qrImageData: _qrImg,
    qrDecodedPayload: _qrPayload,
    qrExtractedUpiId: _rawUpi,
    qrMerchantName: _rawMerchant,
    ...safeRestaurant
  } = restaurant;
  const hasPaymentQr = restaurant.paymentQrEnabled && !!restaurant.qrExtractedUpiId;

  if (!eligibility.eligible) {
    res.json({
      restaurant: {
        ...safeRestaurant,
        hasPaymentQr,
        extractedUpiId: hasPaymentQr ? (restaurant.qrExtractedUpiId ?? null) : null,
        extractedMerchantName: restaurant.qrMerchantName ?? null,
        orderingEligible: false,
        eligibilityReason: eligibility.reason,
        unavailableMessage: eligibility.message,
      },
      categories: [],
      tables: [],
    });
    return;
  }

  const categories = await db
    .select()
    .from(menuCategories)
    .where(and(eq(menuCategories.restaurantId, restaurantId), eq(menuCategories.isActive, true)))
    .orderBy(menuCategories.displayOrder, menuCategories.name);

  const items = await db
    .select()
    .from(menuItems)
    .where(and(eq(menuItems.restaurantId, restaurantId), eq(menuItems.isAvailable, true)))
    .orderBy(menuItems.displayOrder, menuItems.name);

  const rawTables = await db
    .select({
      id: restaurantTables.id,
      tableNumber: restaurantTables.tableNumber,
      area: restaurantTables.area,
    })
    .from(restaurantTables)
    .where(and(eq(restaurantTables.restaurantId, restaurantId), eq(restaurantTables.isActive, true)))
    .orderBy(restaurantTables.area, restaurantTables.tableNumber);

  // Derive authoritative live table occupancy from open dine-in table_sessions
  // ('active', 'awaiting_payment', 'awaiting_verification') rather than relying
  // solely on restaurant_tables.is_occupied or individual orders.status.
  const openSessions = rawTables.length > 0
    ? await db
        .select({
          id: tableSessions.id,
          tableNumber: tableSessions.tableNumber,
        })
        .from(tableSessions)
        .where(
          and(
            eq(tableSessions.restaurantId, restaurantId),
            eq(tableSessions.sessionType, "dine_in"),
            inArray(tableSessions.status, [...OPEN_DINE_IN_SESSION_STATUSES]),
          ),
        )
    : [];

  const occupiedTableIds = new Set<number>();
  const occupiedQualifiedKeys = new Set<string>();
  const occupiedBareKeys = new Set<string>();

  if (openSessions.length > 0) {
    const openSessionIds = openSessions.map((s) => s.id);
    const sessionOrderTables = await db
      .select({
        sessionId: orders.sessionId,
        tableId: orders.tableId,
      })
      .from(orders)
      .where(
        and(
          inArray(orders.sessionId, openSessionIds),
          isNotNull(orders.tableId),
          ne(orders.status, "cancelled"),
        ),
      );

    const sessionsWithOrderTableId = new Set<number>();
    for (const row of sessionOrderTables) {
      if (row.tableId !== null) {
        occupiedTableIds.add(row.tableId);
      }
      if (row.sessionId !== null) {
        sessionsWithOrderTableId.add(row.sessionId);
      }
    }

    for (const sess of openSessions) {
      if (!sess.tableNumber) continue;
      const parsed = parseNormalizedAreaTableKey(sess.tableNumber);
      if (!parsed) continue;
      if (parsed.hasArea) {
        occupiedQualifiedKeys.add(parsed.key);
      } else if (!sessionsWithOrderTableId.has(sess.id)) {
        occupiedBareKeys.add(parsed.key);
      }
    }
  }

  const tableNumberCounts = new Map<string, number>();
  for (const t of rawTables) {
    const k = t.tableNumber.trim().toLowerCase();
    tableNumberCounts.set(k, (tableNumberCounts.get(k) ?? 0) + 1);
  }

  const tables = rawTables.map((t) => {
    const trimmedTable = t.tableNumber.trim().toLowerCase();
    const trimmedArea = t.area?.trim().toLowerCase() ?? "";
    const qualifiedKey = trimmedArea ? `${trimmedArea}::${trimmedTable}` : trimmedTable;
    const matchesBareUniquely =
      occupiedBareKeys.has(trimmedTable) &&
      (!trimmedArea || tableNumberCounts.get(trimmedTable) === 1);

    const isOccupied =
      occupiedTableIds.has(t.id) ||
      (trimmedArea ? occupiedQualifiedKeys.has(qualifiedKey) : occupiedBareKeys.has(trimmedTable)) ||
      matchesBareUniquely;

    return {
      id: t.id,
      tableNumber: t.tableNumber,
      area: t.area,
      isOccupied,
    };
  });

  const categoriesWithItems = categories.map((cat) => ({
    id: cat.id,
    name: cat.name,
    displayOrder: cat.displayOrder,
    items: items.filter((item) => item.categoryId === cat.id),
  }));

  // Sanitized Hotel structural metadata (ZERO guest PII / ZERO room QR tokens)
  let hotelPayload: {
    otpRequired: boolean;
    floors: Array<{ id: number; name: string; floorNumber: number }>;
    rooms: Array<{
      id: number;
      floorId: number;
      roomNumber: string;
      roomType: string | null;
      isOccupied: boolean;
      roomPhoneLock: boolean;
      pinRequired: boolean;
      pinStatus: string;
    }>;
    complimentaryAmenities: Array<{
      id: number;
      name: string;
      description: string | null;
      imageUrl: string | null;
      maxQuantity: number;
      displayOrder: number;
    }>;
  } | null = null;

  if (restaurant.businessType === "hotel") {
    const [floorRows, roomRows, activeStayRows, amenityRows] = await Promise.all([
      db
        .select({
          id: hotelFloors.id,
          name: hotelFloors.name,
          floorNumber: hotelFloors.floorNumber,
        })
        .from(hotelFloors)
        .where(and(eq(hotelFloors.restaurantId, restaurantId), eq(hotelFloors.isActive, true)))
        .orderBy(asc(hotelFloors.floorNumber), asc(hotelFloors.name)),
      db
        .select({
          id: hotelRooms.id,
          floorId: hotelRooms.floorId,
          roomNumber: hotelRooms.roomNumber,
          roomType: hotelRooms.roomType,
        })
        .from(hotelRooms)
        .where(and(eq(hotelRooms.restaurantId, restaurantId), eq(hotelRooms.isActive, true)))
        .orderBy(asc(hotelRooms.roomNumber)),
      db
        .select({
          roomId: hotelStaySessions.roomId,
          roomPhoneLock: hotelStaySessions.roomPhoneLock,
          pinStatus: hotelStaySessions.pinStatus,
        })
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.restaurantId, restaurantId),
            eq(hotelStaySessions.status, "active"),
          ),
        ),
      db
        .select({
          id: hotelComplimentaryAmenities.id,
          name: hotelComplimentaryAmenities.name,
          description: hotelComplimentaryAmenities.description,
          imageUrl: hotelComplimentaryAmenities.imageUrl,
          maxQuantity: hotelComplimentaryAmenities.maxQuantity,
          displayOrder: hotelComplimentaryAmenities.displayOrder,
        })
        .from(hotelComplimentaryAmenities)
        .where(
          and(
            eq(hotelComplimentaryAmenities.restaurantId, restaurantId),
            eq(hotelComplimentaryAmenities.isActive, true),
          ),
        )
        .orderBy(
          asc(hotelComplimentaryAmenities.displayOrder),
          asc(hotelComplimentaryAmenities.name),
          asc(hotelComplimentaryAmenities.id),
        ),
    ]);

    const stayByRoom = new Map(activeStayRows.map((s) => [s.roomId, s]));
    const activeFloorIds = new Set(floorRows.map((f) => f.id));

    hotelPayload = {
      otpRequired: isHotelPhoneOtpEnabled(),
      floors: floorRows,
      rooms: roomRows
        .filter((r) => activeFloorIds.has(r.floorId))
        .map((r) => {
          const stay = stayByRoom.get(r.id);
          return {
            id: r.id,
            floorId: r.floorId,
            roomNumber: r.roomNumber,
            roomType: r.roomType ?? null,
            isOccupied: Boolean(stay),
            roomPhoneLock: stay ? stay.roomPhoneLock : false,
            pinRequired: stay ? requiresPinAuthorizationForStay(stay.pinStatus) : false,
            pinStatus: stay?.pinStatus ?? "not_linked",
          };
        }),
      complimentaryAmenities: amenityRows.map((a) => ({
        id: a.id,
        name: a.name,
        description: a.description ?? null,
        imageUrl: a.imageUrl ?? null,
        maxQuantity: a.maxQuantity,
        displayOrder: a.displayOrder,
      })),
    };
  }

  const verifiedProof = extractVerifiedCustomerPhone(req, restaurantId);

  if (hasPaymentQr) {
    req.log.info({ restaurantId }, "[QR PAYMENT] menu loaded with QR payment enabled");
  }
  res.json({
    restaurant: {
      ...safeRestaurant,
      hasPaymentQr,
      extractedUpiId: hasPaymentQr ? (restaurant.qrExtractedUpiId ?? null) : null,
      extractedMerchantName: restaurant.qrMerchantName ?? null,
      orderingEligible: true,
      eligibilityReason: null,
      unavailableMessage: null,
    },
    categories: categoriesWithItems,
    tables,
    hotel: hotelPayload,
    verifiedPhoneMasked: verifiedProof ? maskPhone(verifiedProof.phone) : null,
  });
};

// ─── Phone normalization ───────────────────────────────────────────────────────
// Strips all non-digits, removes leading zeros, and enforces the canonical Indian
// WhatsApp format "91XXXXXXXXXX". Returns null for any unrecognisable number.
function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "").replace(/^0+/, "");
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  if (digits.length === 11 && digits.startsWith("0")) return `91${digits.slice(1)}`;
  return null;
}

async function queryCustomerOrderRows(normalizedPhone: string, maxRows?: number) {
  const baseQuery = db
    .select({
      id: orders.id,
      restaurantId: orders.restaurantId,
      restaurantSlug: restaurants.slug,
      restaurantName: restaurants.name,
      customerName: orders.customerName,
      tableId: orders.tableId,
      tableNumber: orders.tableNumber,
      sessionId: orders.sessionId,
      sessionStatus: tableSessions.status,
      sessionType: tableSessions.sessionType,
      sessionUpdatedAt: tableSessions.updatedAt,
      status: orders.status,
      paymentStatus: orders.paymentStatus,
      paymentVerificationStatus: orders.paymentVerificationStatus,
      paymentMethod: orders.paymentMethod,
      subtotal: orders.subtotal,
      tax: orders.tax,
      total: orders.total,
      createdAt: orders.createdAt,
      updatedAt: orders.updatedAt,
      paidAt: orders.paidAt,
      verifiedAt: orders.verifiedAt,
      // Restaurant UPI fields — needed for payment QR recovery in order history
      restaurantUpiId: restaurants.upiId,
      restaurantUpiName: restaurants.upiName,
      restaurantPersonalUpiEnabled: restaurants.personalUpiEnabled,
      restaurantHasPaymentQr: restaurants.paymentQrEnabled,
      restaurantExtractedUpiId: restaurants.qrExtractedUpiId,
      restaurantExtractedMerchantName: restaurants.qrMerchantName,
      restaurantSeatingLabel: restaurants.seatingLabel,
      restaurantBusinessType: restaurants.businessType,
      restaurantHotelOrderHandlingMode: restaurants.hotelOrderHandlingMode,
      orderMode: orders.orderMode,
      hotelStaySessionId: orders.hotelStaySessionId,
      hotelRoomId: orders.hotelRoomId,
      roomNumber: orders.roomNumber,
      floorName: orders.floorName,
    })
    .from(orders)
    .innerJoin(restaurants, eq(orders.restaurantId, restaurants.id))
    .leftJoin(tableSessions, eq(orders.sessionId, tableSessions.id))
    .where(eq(orders.customerPhone, normalizedPhone))
    .orderBy(desc(orders.createdAt), desc(orders.id));

  if (typeof maxRows === "number" && maxRows > 0) {
    return baseQuery.limit(maxRows);
  }
  return baseQuery;
}

type RawCustomerOrderRow = Awaited<ReturnType<typeof queryCustomerOrderRows>>[number];

type SessionBillMeta = {
  id: number;
  sessionId: number;
  billNumber: string;
  subtotal: number;
  tax: number;
  total: number;
  status: string;
  createdAt: Date;
  sentAt: Date | null;
  verifiedAt: Date | null;
};

async function enrichCustomerOrders(
  targetRows: RawCustomerOrderRow[],
  billMetaBySession?: Map<number, SessionBillMeta>,
) {
  if (targetRows.length === 0) return [];

  const ids = [...new Set(targetRows.map((r) => r.id))];
  const allItems = await db
    .select()
    .from(orderItems)
    .where(inArray(orderItems.orderId, ids));

  const itemsByOrder = new Map<number, typeof allItems>();
  for (const item of allItems) {
    const arr = itemsByOrder.get(item.orderId) ?? [];
    arr.push(item);
    itemsByOrder.set(item.orderId, arr);
  }

  const sessionIds = [...new Set(
    targetRows.map((r) => r.sessionId).filter((id): id is number => id !== null),
  )];

  const resolvedBillMeta = new Map<number, SessionBillMeta>();
  if (sessionIds.length > 0) {
    const missingSessionIds = billMetaBySession
      ? sessionIds.filter((sid) => !billMetaBySession.has(sid))
      : sessionIds;

    if (billMetaBySession) {
      for (const sid of sessionIds) {
        const cached = billMetaBySession.get(sid);
        if (cached) resolvedBillMeta.set(sid, cached);
      }
    }

    if (missingSessionIds.length > 0) {
      const bills = await db
        .select({
          id: sessionBills.id,
          sessionId: sessionBills.sessionId,
          billNumber: sessionBills.billNumber,
          subtotal: sessionBills.subtotal,
          tax: sessionBills.tax,
          total: sessionBills.total,
          status: sessionBills.status,
          createdAt: sessionBills.createdAt,
          sentAt: sessionBills.sentAt,
          verifiedAt: sessionBills.verifiedAt,
        })
        .from(sessionBills)
        .where(
          and(
            inArray(sessionBills.sessionId, missingSessionIds),
            ne(sessionBills.status, "cancelled" as const),
          ),
        )
        .orderBy(desc(sessionBills.createdAt));

      for (const b of bills) {
        if (!resolvedBillMeta.has(b.sessionId)) {
          resolvedBillMeta.set(b.sessionId, b);
        }
      }
    }
  }

  type SessionBillPayload = {
    id: number;
    billNumber: string;
    subtotal: number;
    tax: number;
    total: number;
    status: string;
    generatedAt: string;
    sentAt: string | null;
    verifiedAt: string | null;
    allItems: Array<{ name: string; quantity: number; unitPrice: number; isVeg: boolean }>;
  };

  const sessionBillMap = new Map<number, SessionBillPayload>();

  if (resolvedBillMeta.size > 0) {
    const billedSessionIds = [...resolvedBillMeta.keys()];
    const siblingOrders = await db
      .select({ id: orders.id, sessionId: orders.sessionId })
      .from(orders)
      .where(inArray(orders.sessionId, billedSessionIds));

    const siblingOrderIds = siblingOrders.map((o) => o.id);
    const siblingItems = siblingOrderIds.length > 0
      ? await db
          .select()
          .from(orderItems)
          .where(inArray(orderItems.orderId, siblingOrderIds))
      : [];

    const siblingOrderSessionMap = new Map<number, number>();
    for (const o of siblingOrders) {
      if (o.sessionId !== null) siblingOrderSessionMap.set(o.id, o.sessionId);
    }

    const itemsBySession = new Map<number, typeof siblingItems>();
    for (const item of siblingItems) {
      const sid = siblingOrderSessionMap.get(item.orderId);
      if (sid === undefined) continue;
      const arr = itemsBySession.get(sid) ?? [];
      arr.push(item);
      itemsBySession.set(sid, arr);
    }

    for (const [sid, bill] of resolvedBillMeta.entries()) {
      const sessionItemRows = itemsBySession.get(sid) ?? [];
      sessionBillMap.set(sid, {
        id: bill.id,
        billNumber: bill.billNumber,
        subtotal: bill.subtotal,
        tax: bill.tax,
        total: bill.total,
        status: bill.status,
        generatedAt: bill.createdAt.toISOString(),
        sentAt: bill.sentAt ? bill.sentAt.toISOString() : null,
        verifiedAt: bill.verifiedAt ? bill.verifiedAt.toISOString() : null,
        allItems: sessionItemRows.map((i) => ({
          name: i.name,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          isVeg: i.isVeg ?? true,
        })),
      });
    }
  }

  return targetRows.map((r) => {
    const bill = r.sessionId !== null ? (sessionBillMap.get(r.sessionId) ?? null) : null;
    const classification = classifyCustomerOrder({
      status: r.status,
      paymentStatus: r.paymentStatus,
      sessionId: r.sessionId,
      sessionStatus: r.sessionStatus ?? null,
      sessionBillStatus: bill?.status ?? null,
    });
    const completedAt =
      classification === "completed"
        ? getOrderCompletionTimestamp({
            billVerifiedAt: bill?.verifiedAt ?? null,
            orderPaidAt: r.paidAt,
            orderVerifiedAt: r.verifiedAt,
            sessionUpdatedAt: r.sessionUpdatedAt,
            orderUpdatedAt: r.updatedAt,
            orderCreatedAt: r.createdAt,
          })
        : null;

    return {
      ...r,
      sessionStatus: r.sessionStatus ?? null,
      sessionType: r.sessionType ?? null,
      classification,
      completedAt,
      items: itemsByOrder.get(r.id) ?? [],
      sessionBill: bill,
    };
  });
}

// Protect active phone-locked hotel stay / room service orders against unauthenticated ?phone= enumeration
async function filterLockedHotelOrderRows(
  req: import("express").Request,
  normalizedPhone: string,
  rows: RawCustomerOrderRow[],
): Promise<RawCustomerOrderRow[]> {
  const hotelRows = rows.filter(
    (r) =>
      r.restaurantBusinessType === "hotel" &&
      (r.orderMode === "room_service" || r.sessionType === "room_service" || r.hotelStaySessionId !== null),
  );
  if (hotelRows.length === 0) return rows;

  const stayIds = [
    ...new Set(hotelRows.map((r) => r.hotelStaySessionId).filter((id): id is number => id !== null)),
  ];
  const lockedStaySet = new Set<number>();
  if (stayIds.length > 0) {
    const activeLockedStays = await db
      .select({ id: hotelStaySessions.id })
      .from(hotelStaySessions)
      .where(
        and(
          inArray(hotelStaySessions.id, stayIds),
          eq(hotelStaySessions.status, "active"),
          eq(hotelStaySessions.roomPhoneLock, true),
        ),
      );
    for (const s of activeLockedStays) lockedStaySet.add(s.id);
  }

  return rows.filter((r) => {
    const isRoomOrder =
      r.restaurantBusinessType === "hotel" &&
      (r.orderMode === "room_service" || r.sessionType === "room_service" || (r.hotelStaySessionId !== null && lockedStaySet.has(r.hotelStaySessionId)));
    if (!isRoomOrder) return true;
    const claims = extractVerifiedCustomerPhoneClaims(req, r.restaurantId);
    if (!claims || claims.phone !== normalizedPhone) return false;
    if (claims.mode === "otp") return true;
    return claims.orderIds.includes(r.id);
  });
}

// GET /api/menu/customer/orders — customer order history by phone number (backward-compatible array response)
const getCustomerOrders: RequestHandler = async (req, res) => {
  const phone = String(req.query.phone ?? "");
  if (!phone) {
    res.status(400).json({ error: "phone query parameter is required" });
    return;
  }
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) {
    res.status(400).json({ error: "Invalid phone number" });
    return;
  }

  const rawRows = await queryCustomerOrderRows(normalizedPhone, 50);
  const rows = await filterLockedHotelOrderRows(req, normalizedPhone, rawRows);
  if (rows.length === 0) {
    res.json([]);
    return;
  }

  const payload = await enrichCustomerOrders(rows);
  res.json(payload);
};

// GET /api/menu/customer/orders/segmented — classified Current, Recent (top 10 settled), and paginated Order History
const getCustomerOrdersSegmented: RequestHandler = async (req, res) => {
  const phone = String(req.query.phone ?? "");
  if (!phone) {
    res.status(400).json({ error: "phone query parameter is required" });
    return;
  }
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) {
    res.status(400).json({ error: "Invalid phone number" });
    return;
  }

  const rawPage = Number.parseInt(String(req.query.page ?? "1"), 10);
  const rawLimit = Number.parseInt(String(req.query.limit ?? "20"), 10);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 50) : 20;

  const rawAllRows = await queryCustomerOrderRows(normalizedPhone);
  const allRows = await filterLockedHotelOrderRows(req, normalizedPhone, rawAllRows);
  if (allRows.length === 0) {
    res.json({
      currentOrders: [],
      recentOrders: [],
      historyOrders: [],
      counts: { current: 0, recent: 0, historyTotal: 0 },
      pagination: { page, limit, total: 0, totalPages: 1, hasMore: false },
    });
    return;
  }

  const allSessionIds = [...new Set(
    allRows.map((r) => r.sessionId).filter((id): id is number => id !== null),
  )];

  const billMetaBySession = new Map<number, SessionBillMeta>();
  if (allSessionIds.length > 0) {
    const bills = await db
      .select({
        id: sessionBills.id,
        sessionId: sessionBills.sessionId,
        billNumber: sessionBills.billNumber,
        subtotal: sessionBills.subtotal,
        tax: sessionBills.tax,
        total: sessionBills.total,
        status: sessionBills.status,
        createdAt: sessionBills.createdAt,
        sentAt: sessionBills.sentAt,
        verifiedAt: sessionBills.verifiedAt,
      })
      .from(sessionBills)
      .where(
        and(
          inArray(sessionBills.sessionId, allSessionIds),
          ne(sessionBills.status, "cancelled" as const),
        ),
      )
      .orderBy(desc(sessionBills.createdAt));

    for (const bill of bills) {
      if (!billMetaBySession.has(bill.sessionId)) {
        billMetaBySession.set(bill.sessionId, bill);
      }
    }
  }

  const currentRows: RawCustomerOrderRow[] = [];
  const completedEntries: Array<{ row: RawCustomerOrderRow; completedAtMs: number }> = [];

  for (const row of allRows) {
    const billMeta = row.sessionId !== null ? billMetaBySession.get(row.sessionId) : undefined;
    const classification = classifyCustomerOrder({
      status: row.status,
      paymentStatus: row.paymentStatus,
      sessionId: row.sessionId,
      sessionStatus: row.sessionStatus ?? null,
      sessionBillStatus: billMeta?.status ?? null,
    });

    if (classification === "current") {
      currentRows.push(row);
    } else if (classification === "completed") {
      const completedIso = getOrderCompletionTimestamp({
        billVerifiedAt: billMeta?.verifiedAt ?? null,
        orderPaidAt: row.paidAt,
        orderVerifiedAt: row.verifiedAt,
        sessionUpdatedAt: row.sessionUpdatedAt,
        orderUpdatedAt: row.updatedAt,
        orderCreatedAt: row.createdAt,
      });
      completedEntries.push({ row, completedAtMs: Date.parse(completedIso) });
    }
  }

  // Decision 1: Recent Orders = strictly latest 10 eligible completed orders sorted by settlement/completion time DESC
  completedEntries.sort((a, b) => {
    const diff = b.completedAtMs - a.completedAtMs;
    if (diff !== 0) return diff;
    return b.row.id - a.row.id;
  });
  const recentRows = completedEntries.slice(0, 10).map((e) => e.row);

  // Decision 2: Full Order History retains all orders (completed, cancelled, payment_failed, and active)
  const historyTotal = allRows.length;
  const totalPages = Math.max(1, Math.ceil(historyTotal / limit));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * limit;
  const historyRowsSlice = allRows.slice(startIdx, startIdx + limit);

  // Deduplicate rows before hydrating orderItems + sessionBills
  const rowMap = new Map<number, RawCustomerOrderRow>();
  for (const r of [...currentRows, ...recentRows, ...historyRowsSlice]) {
    if (!rowMap.has(r.id)) rowMap.set(r.id, r);
  }
  const enrichedList = await enrichCustomerOrders([...rowMap.values()], billMetaBySession);
  const enrichedById = new Map(enrichedList.map((o) => [o.id, o]));

  const currentOrders = currentRows.map((r) => enrichedById.get(r.id)!);
  const recentOrders = recentRows.map((r) => enrichedById.get(r.id)!);
  const historyOrders = historyRowsSlice.map((r) => enrichedById.get(r.id)!);

  res.json({
    currentOrders,
    recentOrders,
    historyOrders,
    counts: {
      current: currentOrders.length,
      recent: recentOrders.length,
      historyTotal,
    },
    pagination: {
      page: safePage,
      limit,
      total: historyTotal,
      totalPages,
      hasMore: safePage < totalPages,
    },
  });
};

// POST /menu/:restaurantId/orders — customer places order (accepts numeric ID or slug)
const placeOrder: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId), {
    includeInactive: true,
  });
  if (!restaurant) {
    res.status(404).json({ error: "Restaurant not found" });
    return;
  }
  const restaurantId = restaurant.id;

  const {
    tableId,
    tableNumber,
    customerName,
    customerPhone,
    notes,
    items,
    paymentMethod,
    orderMode: rawOrderMode,
    orderType: rawOrderType,
    hotelRoomId: rawHotelRoomId,
    linkToHotelStay,
  } = req.body as {
    tableId?: number;
    tableNumber?: string;
    customerName: string;
    customerPhone: string;
    notes?: string;
    paymentMethod?: string;
    items: { menuItemId: number; quantity: number; notes?: string }[];
    orderMode?: string;
    orderType?: string;
    hotelRoomId?: number;
    linkToHotelStay?: boolean;
  };

  if (!customerName || !customerPhone || !items || items.length === 0) {
    res.status(400).json({ error: "customerName, customerPhone and items are required" });
    return;
  }

  // Normalize and validate phone before touching the DB — only canonical format stored
  const normalizedPhone = normalizePhone(customerPhone);
  if (!normalizedPhone) {
    res.status(400).json({ error: "Invalid customer phone number. Please enter a valid 10-digit Indian mobile number." });
    return;
  }
  req.log.info({ orderId: "new", customerPhone: normalizedPhone }, "[Order] Storing normalized phone");

  const requestedModeRaw = rawOrderMode ?? rawOrderType;
  const parsedRoomId =
    rawHotelRoomId !== undefined && rawHotelRoomId !== null && !isNaN(Number(rawHotelRoomId))
      ? Number(rawHotelRoomId)
      : null;

  let parsedTableId: number | null = null;
  if (tableId !== undefined && tableId !== null && String(tableId).trim() !== "") {
    const numTableId = Number(tableId);
    if (!Number.isInteger(numTableId) || numTableId <= 0) {
      res.status(400).json({
        error: "Invalid tableId.",
        code: "INVALID_TABLE_ID",
      });
      return;
    }
    parsedTableId = numTableId;
  }

  if (tableNumber !== undefined && tableNumber !== null && typeof tableNumber !== "string") {
    res.status(400).json({
      error: "tableNumber must be a string.",
      code: "INVALID_TABLE_NUMBER",
    });
    return;
  }
  const trimmedTableNumber = typeof tableNumber === "string" ? tableNumber.trim() : "";

  let resolvedOrderMode: OrderMode;
  if (requestedModeRaw === "room_service" || (parsedRoomId !== null && !trimmedTableNumber && parsedTableId === null)) {
    resolvedOrderMode = "room_service";
  } else if (requestedModeRaw === "dine_in" || parsedTableId !== null || Boolean(trimmedTableNumber)) {
    resolvedOrderMode = "dine_in";
  } else {
    resolvedOrderMode = "takeaway";
  }

  if (resolvedOrderMode === "room_service" && restaurant.businessType !== "hotel") {
    res.status(400).json({
      error: "Room service ordering is only available for Hotel properties.",
      code: "ROOM_SERVICE_NOT_SUPPORTED",
    });
    return;
  }

  if (resolvedOrderMode === "takeaway" && linkToHotelStay === true) {
    res.status(400).json({
      error: "Takeaway orders cannot be linked to a hotel stay. Use Dine-In or Room Service instead.",
      code: "STAY_LINK_NOT_ALLOWED_FOR_TAKEAWAY",
    });
    return;
  }

  if (resolvedOrderMode === "dine_in" && !trimmedTableNumber) {
    res.status(400).json({
      error: "tableNumber is required for dine-in orders.",
      code: "MISSING_TABLE_NUMBER",
    });
    return;
  }

  // ── Hotel OTP Proof (when enabled) & pre-tx input guard ─────────────────────
  const otpEnabled = isHotelPhoneOtpEnabled();
  const needsStayAssociation =
    resolvedOrderMode === "room_service" ||
    (resolvedOrderMode === "dine_in" && restaurant.businessType === "hotel" && linkToHotelStay === true);

  let effectiveGuestPhone = normalizedPhone;
  if (needsStayAssociation && otpEnabled) {
    const proof = extractVerifiedCustomerPhone(req, restaurantId);
    if (!proof) {
      res.status(401).json({
        error: "Phone verification via OTP is required before ordering for a hotel room.",
        code: "PHONE_VERIFICATION_REQUIRED",
      });
      return;
    }
    if (proof.phone !== normalizedPhone) {
      res.status(403).json({
        error: "Submitted phone number does not match your verified phone number.",
        code: "VERIFIED_PHONE_MISMATCH",
      });
      return;
    }
    effectiveGuestPhone = proof.phone;
  }

  if (resolvedOrderMode === "room_service" && !parsedRoomId) {
    res.status(400).json({ error: "Please select a floor and room for Room Service." });
    return;
  }

  // ── Offering mode enforcement ───────────────────────────────────────────────
  // seatingLabel === null means Take Away Only for restaurants; for hotels, Table Dine-in is
  // governed by configured active dining tables as well as seatingLabel.
  if (resolvedOrderMode === "dine_in" && restaurant.businessType !== "hotel" && restaurant.seatingLabel === null) {
    res.status(400).json({ error: "This restaurant only accepts Take Away orders." });
    return;
  }

  // ── Dine-in physical table verification (tenant-scoped) ─────────────────────
  const matchesPhysicalTable = (
    tbl: { tableNumber: string; area: string | null },
    submittedRaw: string,
  ): boolean => {
    const parsedSubmitted = parseNormalizedAreaTableKey(submittedRaw);
    if (!parsedSubmitted) return false;
    const rawTableNorm = tbl.tableNumber.trim().toLowerCase();
    const areaNorm = tbl.area?.trim().toLowerCase() ?? "";
    if (parsedSubmitted.hasArea) {
      return Boolean(areaNorm) && parsedSubmitted.key === `${areaNorm}::${rawTableNorm}`;
    }
    return parsedSubmitted.key === rawTableNorm;
  };

  if (resolvedOrderMode === "dine_in") {
    if (parsedTableId !== null) {
      const [tbl] = await db
        .select({
          id: restaurantTables.id,
          tableNumber: restaurantTables.tableNumber,
          area: restaurantTables.area,
          isActive: restaurantTables.isActive,
        })
        .from(restaurantTables)
        .where(and(eq(restaurantTables.id, parsedTableId), eq(restaurantTables.restaurantId, restaurantId)))
        .limit(1);

      if (!tbl) {
        res.status(400).json({
          error: "Invalid or unauthorized table reference for this property.",
          code: "INVALID_TABLE_REFERENCE",
        });
        return;
      }

      if (!tbl.isActive) {
        res.status(400).json({
          error: "This table is currently disabled.",
          code: "TABLE_DISABLED",
        });
        return;
      }

      if (!matchesPhysicalTable(tbl, trimmedTableNumber)) {
        res.status(400).json({
          error: "Submitted tableNumber does not match the specified table.",
          code: "INVALID_TABLE_NUMBER",
        });
        return;
      }
    } else {
      const configuredTables = await db
        .select({
          id: restaurantTables.id,
          tableNumber: restaurantTables.tableNumber,
          area: restaurantTables.area,
          isActive: restaurantTables.isActive,
        })
        .from(restaurantTables)
        .where(eq(restaurantTables.restaurantId, restaurantId));

      const activeTables = configuredTables.filter((t) => t.isActive);
      const matchedActive = activeTables.some((t) => matchesPhysicalTable(t, trimmedTableNumber));
      const matchedInactive = !matchedActive && configuredTables.some((t) => !t.isActive && matchesPhysicalTable(t, trimmedTableNumber));

      if (matchedInactive) {
        res.status(400).json({
          error: "This table is currently disabled.",
          code: "TABLE_DISABLED",
        });
        return;
      }

      if (restaurant.businessType === "hotel") {
        if (activeTables.length === 0) {
          res.status(400).json({ error: "This property does not have any active dining tables." });
          return;
        }
        if (!matchedActive) {
          res.status(400).json({
            error: "Invalid table number for this property.",
            code: "INVALID_TABLE_NUMBER",
          });
          return;
        }
      } else if (configuredTables.length > 0 && !matchedActive) {
        res.status(400).json({
          error: "Invalid table number for this property.",
          code: "INVALID_TABLE_NUMBER",
        });
        return;
      }
    }
  }

  // ── Payment method validation ───────────────────────────────────────────────
  if (paymentMethod === "upi" && !(restaurant.paymentQrEnabled && restaurant.qrExtractedUpiId) && (!restaurant.upiId || !restaurant.personalUpiEnabled)) {
    res.status(400).json({ error: "UPI payment is not configured for this restaurant." });
    return;
  }

  // ── Unified subscription / approval / active eligibility checks (Decisions 5 & 7) ─
  const now = new Date();
  const eligibility = evaluateRestaurantEligibility(restaurant, now);
  if (!eligibility.eligible) {
    if (
      eligibility.reason === "expired" &&
      restaurant.customerLimit > 0 &&
      restaurant.subscriptionStatus === "active"
    ) {
      await db.update(restaurants)
        .set({ subscriptionStatus: "exhausted" })
        .where(eq(restaurants.id, restaurantId));
      await db.insert(notifications).values({
        restaurantId,
        title: "Subscription Expired",
        message: "Your 30-day subscription period has ended. Please purchase a new plan to continue accepting orders.",
        type: "warning",
      });
    } else if (
      eligibility.reason === "exhausted" &&
      restaurant.subscriptionStatus !== "exhausted" &&
      restaurant.customerLimit > 0
    ) {
      await db.update(restaurants)
        .set({ subscriptionStatus: "exhausted" })
        .where(eq(restaurants.id, restaurantId));
    }
    res.status(403).json({
      error: eligibility.message ?? "This restaurant is not currently accepting orders.",
      code: "RESTAURANT_UNAVAILABLE",
      reason: eligibility.reason,
    });
    return;
  }
  // ─────────────────────────────────────────────────────────────────────────

  const itemIds = items.map((i) => i.menuItemId);
  const dbItems = await db
    .select()
    .from(menuItems)
    .where(and(inArray(menuItems.id, itemIds), eq(menuItems.restaurantId, restaurantId)));
  const itemMap = new Map(dbItems.map((i) => [i.id, i]));

  for (const item of items) {
    const dbItem = itemMap.get(item.menuItemId);
    if (!dbItem) {
      res.status(400).json({ error: `Menu item ${item.menuItemId} not found` });
      return;
    }
    if (!dbItem.isAvailable) {
      res.status(400).json({
        error: `"${dbItem.name}" is currently unavailable.`,
        code: "ITEM_UNAVAILABLE",
      });
      return;
    }
    if (restaurant.businessType === "hotel") {
      if (resolvedOrderMode === "room_service" && !dbItem.availableForRoomService) {
        res.status(400).json({
          error: `"${dbItem.name}" is not available for Room Service.`,
          code: "ITEM_UNAVAILABLE_FOR_SERVICE",
        });
        return;
      }
      if (resolvedOrderMode === "dine_in" && !dbItem.availableForDineIn) {
        res.status(400).json({
          error: `"${dbItem.name}" is not available for Table Dine-in.`,
          code: "ITEM_UNAVAILABLE_FOR_SERVICE",
        });
        return;
      }
    }
  }

  let subtotal = 0;
  for (const item of items) {
    const dbItem = itemMap.get(item.menuItemId)!;
    subtotal += dbItem.price * item.quantity;
  }

  const tax = Math.round((subtotal * restaurant.taxPercent) / 100);
  const total = subtotal + tax;

  // QR (upi) orders start as awaiting_verification — customer must scan and pay.
  // Cash orders start as unpaid — staff collects at table.
  const initialPaymentStatus = paymentMethod === "upi" ? "awaiting_verification" : "unpaid";

  // ── Session ownership guards + find-or-create ─────────────────────────────
  //
  // RULE 4 — Bill lock (dine-in + takeaway):
  //   If this phone already has a session bill in status 'generated', 'sent', or
  //   'awaiting_verification' in this restaurant, block any new order.
  //   Ordering is locked the moment the restaurant generates the bill — not when
  //   it is sent. This guarantees one phone = one unpaid bill at a time, which
  //   keeps WhatsApp screenshot matching unambiguous.
  //
  // RULE 1 — Phone-first session reuse (dine-in):
  //   If the phone already owns an ACTIVE dine-in session in this restaurant,
  //   reuse it regardless of which table the new order comes from.
  //
  // RULE 2 — Store phone on new dine-in sessions:
  //   customerPhone is always persisted on the session row at creation time.
  //
  // RULE 3 — Table ownership lock (dine-in):
  //   If the requested table has an active session owned by a DIFFERENT phone,
  //   reject the order entirely.
  //
  // RULE 5 — Active-only reuse:
  //   All session reuse queries require status = 'active'. Billed sessions
  //   (awaiting_payment, awaiting_verification, paid, closed) are never reused.
  //
  // RULE 6 / RULE 7 — All existing order, kitchen, and payment behaviour
  //   is fully preserved. Only the session layer changes.

  // ── RULE 4: Bill lock (walk-in orders only; stay-linked orders governed by active stay) ─
  // Ordinary non-stay orders (walk-in dine_in & takeaway) remain blocked the moment
  // an ordinary session bill is in generated/sent/awaiting_verification status.
  // Stay-linked orders (room_service or stay-linked dine_in) must NOT be blocked by
  // prior table visits or session_bills — they are gated strictly by active hotel_stay_sessions.
  const isStayLinkedOrder =
    resolvedOrderMode === "room_service" ||
    (resolvedOrderMode === "dine_in" && restaurant.businessType === "hotel" && linkToHotelStay === true);
  const shouldEnforceBillLock = !isStayLinkedOrder;

  if (shouldEnforceBillLock) {
    const [existingUnpaidBill] = await db
      .select({ id: sessionBills.id, status: sessionBills.status, billNumber: sessionBills.billNumber })
      .from(sessionBills)
      .innerJoin(tableSessions, eq(sessionBills.sessionId, tableSessions.id))
      .where(
        and(
          eq(sessionBills.restaurantId, restaurantId),
          eq(sessionBills.customerPhone, normalizedPhone),
          eq(tableSessions.sessionType, resolvedOrderMode),
          isNull(sessionBills.hotelStaySessionId),
          sql`${sessionBills.status} IN ('generated', 'sent', 'awaiting_verification')`,
        ),
      )
      .limit(1);

    if (existingUnpaidBill) {
      req.log.warn(
        {
          restaurantId,
          customerPhone: normalizedPhone,
          orderMode: resolvedOrderMode,
          billId: existingUnpaidBill.id,
          billNumber: existingUnpaidBill.billNumber,
          billStatus: existingUnpaidBill.status,
          rule: "RULE_4_BILL_LOCK",
        },
        "[Session] Blocking new order — bill already generated for this phone and session mode",
      );
      res.status(402).json({
        error: "Bill has already been generated for this table/session. Please request the restaurant to start a new session.",
        code: "BILL_ALREADY_GENERATED",
      });
      return;
    }
  }

  let sessionId: number | null = null;
  let order: typeof orders.$inferSelect;
  let createdItems: (typeof orderItems.$inferSelect)[];
  let verifiedStay: {
    id: number;
    roomId: number;
    floorId: number;
    roomNumberSnapshot: string;
    floorNameSnapshot: string;
    customerPhone: string;
    roomPhoneLock: boolean;
  } | null = null;
  const orderTableNumber = resolvedOrderMode === "dine_in" ? trimmedTableNumber : null;

  const stayPinProof = extractHotelStayPinProof(req, restaurantId);

  try {
    const txResult = await db.transaction(async (tx) => {
      let resolvedSessionId: number;
      let rawAssignedWaiterId: number | null = null;
      let txStay: {
        id: number;
        roomId: number;
        floorId: number;
        roomNumberSnapshot: string;
        floorNameSnapshot: string;
        customerPhone: string;
        roomPhoneLock: boolean;
      } | null = null;

      if (resolvedOrderMode === "room_service") {
        const [room] = await tx
          .select({
            id: hotelRooms.id,
            isActive: hotelRooms.isActive,
            floorActive: hotelFloors.isActive,
          })
          .from(hotelRooms)
          .innerJoin(hotelFloors, eq(hotelFloors.id, hotelRooms.floorId))
          .where(and(eq(hotelRooms.id, parsedRoomId!), eq(hotelRooms.restaurantId, restaurantId)))
          .limit(1);

        if (!room || !room.isActive || !room.floorActive) {
          throw new HotelOrderValidationError(
            404,
            "ROOM_NOT_FOUND",
            "Selected room was not found or is inactive.",
          );
        }

        const [activeStay] = await tx
          .select()
          .from(hotelStaySessions)
          .where(
            and(
              eq(hotelStaySessions.restaurantId, restaurantId),
              eq(hotelStaySessions.roomId, parsedRoomId!),
              eq(hotelStaySessions.status, "active"),
            ),
          )
          .limit(1)
          .for("update");

        if (!activeStay) {
          throw new HotelOrderValidationError(
            409,
            "ROOM_NOT_CHECKED_IN",
            "This room does not have an active guest check-in. Please contact the hotel desk.",
          );
        }

        if (activeStay.roomPhoneLock && activeStay.customerPhone !== effectiveGuestPhone) {
          throw new HotelOrderValidationError(
            403,
            "ROOM_LOCKED_PHONE_MISMATCH",
            "This room is locked to the checked-in guest phone number.",
          );
        }

        if (requiresPinAuthorizationForStay(activeStay.pinStatus)) {
          if (PIN_PENDING_RESET_STATUSES.has(activeStay.pinStatus)) {
            throw new HotelOrderValidationError(
              403,
              "ROOM_PIN_RESET_PENDING",
              "Your Room PIN reset request is currently pending. Please complete your reset via Bitebend Messaging before placing Room Service orders.",
            );
          }
          if (activeStay.pinStatus === "revoked") {
            throw new HotelOrderValidationError(
              403,
              "ROOM_PIN_REVOKED",
              "Your Room PIN has been revoked. Please contact hotel reception.",
            );
          }
          const proofValid =
            stayPinProof !== null &&
            stayPinProof.sid === activeStay.id &&
            stayPinProof.pv === activeStay.pinVersion;
          if (!proofValid) {
            throw new HotelOrderValidationError(
              401,
              "ROOM_PIN_REQUIRED",
              "Please enter and verify your 4-digit Room PIN before placing a Room Service order.",
            );
          }
        }

        txStay = {
          id: activeStay.id,
          roomId: activeStay.roomId,
          floorId: activeStay.floorId,
          roomNumberSnapshot: activeStay.roomNumberSnapshot,
          floorNameSnapshot: activeStay.floorNameSnapshot,
          customerPhone: activeStay.customerPhone,
          roomPhoneLock: activeStay.roomPhoneLock,
        };
      } else if (restaurant.businessType === "hotel" && linkToHotelStay === true) {
        const stayRows = await tx
          .select()
          .from(hotelStaySessions)
          .where(
            and(
              eq(hotelStaySessions.restaurantId, restaurantId),
              eq(hotelStaySessions.customerPhone, effectiveGuestPhone),
              eq(hotelStaySessions.status, "active"),
              parsedRoomId ? eq(hotelStaySessions.roomId, parsedRoomId) : undefined,
            ),
          )
          .orderBy(desc(hotelStaySessions.checkedInAt))
          .limit(1)
          .for("update");

        if (!stayRows[0]) {
          if (parsedRoomId) {
            const [lockedRoomStay] = await tx
              .select({
                customerPhone: hotelStaySessions.customerPhone,
                roomPhoneLock: hotelStaySessions.roomPhoneLock,
              })
              .from(hotelStaySessions)
              .where(
                and(
                  eq(hotelStaySessions.restaurantId, restaurantId),
                  eq(hotelStaySessions.roomId, parsedRoomId),
                  eq(hotelStaySessions.status, "active"),
                ),
              )
              .limit(1)
              .for("update");
            if (lockedRoomStay && lockedRoomStay.roomPhoneLock && lockedRoomStay.customerPhone !== effectiveGuestPhone) {
              throw new HotelOrderValidationError(
                403,
                "ROOM_LOCKED_PHONE_MISMATCH",
                "This room is locked to the checked-in guest phone number.",
              );
            }
          }
          throw new HotelOrderValidationError(
            404,
            "NO_ACTIVE_STAY",
            "No active hotel stay found for your mobile number.",
          );
        }

        const s = stayRows[0];
        if (s.roomPhoneLock && s.customerPhone !== effectiveGuestPhone) {
          throw new HotelOrderValidationError(
            403,
            "ROOM_LOCKED_PHONE_MISMATCH",
            "This room is locked to the checked-in guest phone number.",
          );
        }

        if (requiresPinAuthorizationForStay(s.pinStatus)) {
          if (PIN_PENDING_RESET_STATUSES.has(s.pinStatus)) {
            throw new HotelOrderValidationError(
              403,
              "ROOM_PIN_RESET_PENDING",
              "Your Room PIN reset request is currently pending. Please complete your reset via Bitebend Messaging before linking a Dine-in order to your stay.",
            );
          }
          if (s.pinStatus === "revoked") {
            throw new HotelOrderValidationError(
              403,
              "ROOM_PIN_REVOKED",
              "Your Room PIN has been revoked. Please contact hotel reception.",
            );
          }
          const proofValid =
            stayPinProof !== null &&
            stayPinProof.sid === s.id &&
            stayPinProof.pv === s.pinVersion;
          if (!proofValid) {
            throw new HotelOrderValidationError(
              401,
              "ROOM_PIN_REQUIRED",
              "Please verify your 4-digit Room PIN before linking a Dine-in order to your hotel stay.",
            );
          }
        }

        txStay = {
          id: s.id,
          roomId: s.roomId,
          floorId: s.floorId,
          roomNumberSnapshot: s.roomNumberSnapshot,
          floorNameSnapshot: s.floorNameSnapshot,
          customerPhone: s.customerPhone,
          roomPhoneLock: s.roomPhoneLock,
        };
      }

      if (resolvedOrderMode === "room_service" && txStay) {
        resolvedSessionId = await resolveOrCreateHotelOrderSession({
          tx,
          restaurantId,
          orderMode: "room_service",
          normalizedPhone,
          tableId: null,
          tableNumber: null,
          staySession: txStay,
        });
        const [roomSess] = await tx
          .select({ assignedWaiterId: tableSessions.assignedWaiterId })
          .from(tableSessions)
          .where(eq(tableSessions.id, resolvedSessionId))
          .limit(1);
        rawAssignedWaiterId = roomSess?.assignedWaiterId ?? null;
      } else if (resolvedOrderMode === "dine_in" && orderTableNumber) {
        // ── Dine-in ────────────────────────────────────────────────────────────
        const [tableOwnedSession] = await tx
          .select({
            id: tableSessions.id,
            customerPhone: tableSessions.customerPhone,
            assignedWaiterId: tableSessions.assignedWaiterId,
            hotelStaySessionId: tableSessions.hotelStaySessionId,
          })
          .from(tableSessions)
          .where(
            and(
              eq(tableSessions.restaurantId, restaurantId),
              eq(tableSessions.tableNumber, orderTableNumber),
              eq(tableSessions.sessionType, "dine_in"),
              eq(tableSessions.status, "active"),
            ),
          )
          .limit(1)
          .for("update");

        if (tableOwnedSession) {
          if (tableOwnedSession.customerPhone !== null && tableOwnedSession.customerPhone !== normalizedPhone) {
            req.log.warn(
              {
                restaurantId,
                tableNumber: orderTableNumber,
                existingPhone: tableOwnedSession.customerPhone,
                incomingPhone: normalizedPhone,
                existingSessionId: tableOwnedSession.id,
                rule: "RULE_3_TABLE_CONFLICT",
              },
              "[Session] Dine-in: table ownership conflict — rejecting order",
            );
            throw new TableSessionConflictError();
          }

          if (tableOwnedSession.customerPhone === null) {
            await tx
              .update(tableSessions)
              .set({ customerPhone: normalizedPhone, updatedAt: new Date() })
              .where(eq(tableSessions.id, tableOwnedSession.id));
            req.log.info(
              { sessionId: tableOwnedSession.id, restaurantId, tableNumber: orderTableNumber, customerPhone: normalizedPhone },
              "[Session] Dine-in: claimed legacy unclaimed session (backfill heal)",
            );
          }

          const expectedStayId = txStay?.id ?? null;
          if (tableOwnedSession.hotelStaySessionId !== expectedStayId) {
            throw new HotelOrderValidationError(
              409,
              "STAY_SESSION_CONFLICT",
              expectedStayId !== null
                ? tableOwnedSession.hotelStaySessionId === null
                  ? "This table already has an active walk-in dine-in session. Complete or close it before linking orders to a hotel stay."
                  : "This table already has an active session linked to a different hotel stay."
                : "This table already has an active session linked to a hotel stay. Choose 'Link to Hotel Stay' or close that session first.",
            );
          }

          resolvedSessionId = tableOwnedSession.id;
          rawAssignedWaiterId = tableOwnedSession.assignedWaiterId;
        } else {
          const [phoneOwnedSession] = await tx
            .select({
              id: tableSessions.id,
              tableNumber: tableSessions.tableNumber,
              assignedWaiterId: tableSessions.assignedWaiterId,
              hotelStaySessionId: tableSessions.hotelStaySessionId,
            })
            .from(tableSessions)
            .where(
              and(
                eq(tableSessions.restaurantId, restaurantId),
                eq(tableSessions.sessionType, "dine_in"),
                eq(tableSessions.customerPhone, normalizedPhone),
                eq(tableSessions.status, "active"),
              ),
            )
            .orderBy(desc(tableSessions.createdAt))
            .limit(1)
            .for("update");

          if (phoneOwnedSession) {
            const expectedStayId = txStay?.id ?? null;
            if (phoneOwnedSession.hotelStaySessionId !== expectedStayId) {
              throw new HotelOrderValidationError(
                409,
                "STAY_SESSION_CONFLICT",
                expectedStayId !== null
                  ? phoneOwnedSession.hotelStaySessionId === null
                    ? "You already have an active walk-in dine-in session with this phone number. Complete or bill that session before linking a dine-in order to your hotel stay."
                    : "You already have an active dine-in session linked to another hotel stay."
                  : "You already have an active stay-linked dine-in session with this phone number. Keep orders linked to your stay until billed.",
              );
            }
            req.log.info(
              {
                sessionId: phoneOwnedSession.id,
                restaurantId,
                requestedTable: orderTableNumber,
                sessionTable: phoneOwnedSession.tableNumber,
                customerPhone: normalizedPhone,
                rule: "RULE_1_PHONE_SESSION_REUSE",
              },
              "[Session] Dine-in: reused phone-owned active session",
            );
            resolvedSessionId = phoneOwnedSession.id;
            rawAssignedWaiterId = phoneOwnedSession.assignedWaiterId;
          } else {
            const [newSession] = await tx
              .insert(tableSessions)
              .values({
                restaurantId,
                tableNumber: orderTableNumber,
                sessionType: "dine_in",
                customerPhone: normalizedPhone,
                status: "active",
                ...(txStay
                  ? {
                      hotelStaySessionId: txStay.id,
                      hotelRoomId: txStay.roomId,
                      hotelFloorId: txStay.floorId,
                      roomNumber: txStay.roomNumberSnapshot,
                      floorName: txStay.floorNameSnapshot,
                    }
                  : {}),
                updatedAt: new Date(),
              })
              .returning({ id: tableSessions.id });
            req.log.info(
              {
                sessionId: newSession.id,
                restaurantId,
                tableNumber: orderTableNumber,
                customerPhone: normalizedPhone,
                rule: "RULE_2_PHONE_STORED",
              },
              "[Session] Dine-in: created new session with phone owner",
            );
            resolvedSessionId = newSession.id;
            rawAssignedWaiterId = null;
          }
        }
      } else {
        // ── Takeaway ───────────────────────────────────────────────────────────
        const [existingTakeawaySession] = await tx
          .select({ id: tableSessions.id, assignedWaiterId: tableSessions.assignedWaiterId })
          .from(tableSessions)
          .where(
            and(
              eq(tableSessions.restaurantId, restaurantId),
              eq(tableSessions.sessionType, "takeaway"),
              eq(tableSessions.customerPhone, normalizedPhone),
              eq(tableSessions.status, "active"),
            ),
          )
          .orderBy(desc(tableSessions.createdAt))
          .limit(1)
          .for("update");

        if (existingTakeawaySession) {
          resolvedSessionId = existingTakeawaySession.id;
          rawAssignedWaiterId = existingTakeawaySession.assignedWaiterId;
          req.log.info(
            { sessionId: resolvedSessionId, restaurantId, customerPhone: normalizedPhone },
            "[Session] Takeaway: attached order to existing active session",
          );
        } else {
          const [newSession] = await tx
            .insert(tableSessions)
            .values({
              restaurantId,
              tableNumber: null,
              sessionType: "takeaway",
              customerPhone: normalizedPhone,
              status: "active",
              updatedAt: new Date(),
            })
            .returning({ id: tableSessions.id });
          resolvedSessionId = newSession.id;
          rawAssignedWaiterId = null;
          req.log.info(
            { sessionId: resolvedSessionId, restaurantId, customerPhone: normalizedPhone },
            "[Session] Takeaway: created new session",
          );
        }
      }

      let effectiveWaiterId: number | null = null;
      if (rawAssignedWaiterId) {
        const [activeWaiter] = await tx
          .select({ id: restaurantStaff.id })
          .from(restaurantStaff)
          .where(
            and(
              eq(restaurantStaff.id, rawAssignedWaiterId),
              eq(restaurantStaff.restaurantId, restaurantId),
              eq(restaurantStaff.role, "waiter"),
              eq(restaurantStaff.isActive, true),
            ),
          )
          .limit(1);
        if (activeWaiter) {
          effectiveWaiterId = activeWaiter.id;
        }
      }

      const [newOrder] = await tx
        .insert(orders)
        .values({
          restaurantId,
          tableId: resolvedOrderMode === "dine_in" ? parsedTableId : null,
          tableNumber: resolvedOrderMode === "dine_in" ? orderTableNumber : null,
          sessionId: resolvedSessionId,
          assignedWaiterId: effectiveWaiterId,
          assignmentSource: "inherited",
          customerName,
          customerPhone: normalizedPhone,
          customerPhoneDigits: normalizedPhone.replace(/\D/g, ""),
          notes: notes ?? null,
          subtotal,
          tax,
          total,
          status: "ordered",
          paymentStatus: initialPaymentStatus,
          paymentMethod: paymentMethod ?? null,
          orderMode: resolvedOrderMode,
          hotelStaySessionId: txStay?.id ?? null,
          hotelRoomId: txStay?.roomId ?? null,
          hotelFloorId: txStay?.floorId ?? null,
          roomNumber: txStay?.roomNumberSnapshot ?? null,
          floorName: txStay?.floorNameSnapshot ?? null,
          updatedAt: new Date(),
        })
        .returning();

      const orderItemValues = items.map((item) => {
        const dbItem = itemMap.get(item.menuItemId)!;
        return {
          orderId: newOrder.id,
          menuItemId: item.menuItemId,
          name: dbItem.name,
          quantity: item.quantity,
          unitPrice: dbItem.price,
          isVeg: dbItem.isVeg,
          notes: item.notes ?? null,
        };
      });

      const newCreatedItems = await tx.insert(orderItems).values(orderItemValues).returning();

      // Mark table as occupied ONLY if physical dine-in tableId provided (atomic inside tx)
      if (resolvedOrderMode === "dine_in" && parsedTableId !== null) {
        await tx
          .update(restaurantTables)
          .set({ isOccupied: true })
          .where(and(eq(restaurantTables.id, parsedTableId), eq(restaurantTables.restaurantId, restaurantId)));
      }

      return {
        sessionId: resolvedSessionId,
        order: newOrder,
        createdItems: newCreatedItems,
        verifiedStay: txStay,
      };
    });

    sessionId = txResult.sessionId;
    order = txResult.order;
    createdItems = txResult.createdItems;
    verifiedStay = txResult.verifiedStay;
  } catch (err) {
    if (err instanceof HotelOrderValidationError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    if (err instanceof TableSessionConflictError || isUniqueViolation(err)) {
      if (isUniqueViolation(err)) {
        req.log.warn(
          { restaurantId, tableNumber: trimmedTableNumber, customerPhone: normalizedPhone, rule: "RULE_3_TABLE_CONFLICT_RACE" },
          "[Session] Dine-in: concurrent insert race lost — rejecting order",
        );
      }
      res.status(409).json({
        error: "This table already has an active session. Please contact restaurant staff.",
        code: "TABLE_SESSION_CONFLICT",
      });
      return;
    }
    throw err;
  }

  // ── Increment quota usage ─────────────────────────────────────────────────
  if (restaurant.customerLimit > 0) {
    const newUsed = (restaurant.customersUsed ?? 0) + 1;
    const nowExhausted = newUsed >= restaurant.customerLimit;
    await db.update(restaurants)
      .set({
        customersUsed: sql`customers_used + 1`,
        ...(nowExhausted ? { subscriptionStatus: "exhausted" } : {}),
      })
      .where(eq(restaurants.id, restaurantId));

    if (nowExhausted) {
      await db.insert(notifications).values({
        restaurantId,
        title: "Quota Exhausted",
        message: `Your customer quota of ${restaurant.customerLimit.toLocaleString()} has been fully used. Purchase a new plan to continue accepting orders.`,
        type: "warning",
      });
    }
  }
  // ─────────────────────────────────────────────────────────────────────────

  if (!otpEnabled && verifiedStay) {
    const existingClaims = extractVerifiedCustomerPhoneClaims(req, restaurantId);
    const priorOrderIds =
      existingClaims &&
      existingClaims.mode === "device" &&
      existingClaims.phone === normalizedPhone
        ? existingClaims.orderIds
        : [];
    const { token: deviceToken } = signCustomerPhoneProofToken({
      restaurantId,
      phone: normalizedPhone,
      mode: "device",
      orderIds: [...priorOrderIds, order.id],
    });
    setVerifiedCustomerPhoneCookie(req, res, deviceToken);
  }

  emitOrderEvent(restaurantId, {
    id: order.id,
    customerName: order.customerName,
    tableNumber:
      resolvedOrderMode === "room_service" && verifiedStay
        ? `Room ${verifiedStay.roomNumberSnapshot}`
        : order.tableNumber,
    total: order.total,
    itemCount: createdItems.length,
  });

  res.status(201).json({ ...order, items: createdItems });
};

// GET /menu/:restaurantId/orders/:orderId — customer checks order status
const getOrderStatus: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant) { res.status(404).json({ error: "Restaurant not found" }); return; }
  const restaurantId = restaurant.id;

  const orderId = parseInt(String(req.params.orderId));
  if (isNaN(orderId)) {
    res.status(400).json({ error: "Invalid order ID" });
    return;
  }

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
    .limit(1);

  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return;
  }

  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));

  res.json({ ...order, items });
};

// POST /menu/:restaurantId/razorpay-order — create Razorpay order (accepts numeric ID or slug)
// @deprecated — disabled by default. Set ENABLE_CUSTOMER_RAZORPAY=true to re-enable for rollback.
const createRazorpayOrder: RequestHandler = async (req, res) => {
  if (!isCustomerRazorpayEnabled()) {
    res.status(404).json({ error: "Razorpay customer checkout is not enabled on this platform." });
    return;
  }
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant) { res.status(404).json({ error: "Restaurant not found" }); return; }
  const restaurantId = restaurant.id;

  const { amount, customerName, customerPhone, orderId } = req.body as {
    amount: number;
    customerName: string;
    customerPhone: string;
    orderId?: number;
  };
  if (!amount || !customerName || !customerPhone) {
    res.status(400).json({ error: "amount, customerName and customerPhone are required" });
    return;
  }
  if (!restaurant.razorpayKeyId || !restaurant.razorpayKeySecret) {
    res.status(400).json({ error: "Razorpay not configured for this restaurant" });
    return;
  }

  const rzp = new Razorpay({ key_id: restaurant.razorpayKeyId, key_secret: restaurant.razorpayKeySecret });

  const rzpOrder = await rzp.orders.create({
    amount: Math.round(amount * 100), // paise — must be integer
    currency: "INR",
    receipt: `rcpt_${restaurantId}_${orderId ?? Date.now()}`,
    notes: { customerName, customerPhone, platformOrderId: String(orderId ?? "") },
  });

  // Link the Razorpay order ID to the platform order so the webhook can find it
  if (orderId) {
    await db
      .update(orders)
      .set({ razorpayOrderId: rzpOrder.id, paymentMethod: "razorpay", updatedAt: new Date() })
      .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)));

    req.log.info({ orderId, razorpayOrderId: rzpOrder.id }, "[Razorpay] Order linked to platform order");
  }

  res.json({
    razorpayOrderId: rzpOrder.id,
    keyId: restaurant.razorpayKeyId,
    amount: rzpOrder.amount,
    currency: rzpOrder.currency,
    restaurantName: restaurant.name,
  });
};

// PATCH /menu/:restaurantId/orders/:orderId/confirm-payment
// Customer taps "I have completed payment" — moves order from pending_payment → awaiting_confirmation
// Accepts optional { utrNumber } in body to record the UPI transaction reference
const confirmPayment: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant) { res.status(404).json({ error: "Restaurant not found" }); return; }
  const restaurantId = restaurant.id;

  const orderId = parseInt(String(req.params.orderId));
  if (isNaN(orderId)) {
    res.status(400).json({ error: "Invalid order ID" });
    return;
  }

  const { utrNumber } = req.body as { utrNumber?: string };

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
    .limit(1);

  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return;
  }

  if (order.status !== "pending_payment") {
    res.status(400).json({ error: "Order is not awaiting payment" });
    return;
  }

  const utrSuffix = utrNumber?.trim() ? ` · UTR: ${utrNumber.trim()}` : "";
  const updatedNotes = order.notes ? `${order.notes}${utrSuffix}` : utrSuffix || null;

  const [updated] = await db
    .update(orders)
    .set({ status: "awaiting_confirmation", notes: updatedNotes, updatedAt: new Date() })
    .where(eq(orders.id, orderId))
    .returning();

  res.json(updated);
};

// GET /menu/:restaurantId/payment-qr — serve the uploaded QR image (public, no auth)
const getPaymentQr: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant) { res.status(404).json({ error: "Restaurant not found" }); return; }
  if (!restaurant.qrImageData) { res.status(404).json({ error: "No payment QR configured" }); return; }
  res.json({ qrImageData: restaurant.qrImageData, qrDecodedPayload: restaurant.qrDecodedPayload ?? null });
};

// ─── POST /menu/:restaurantId/orders/:orderId/payment-proof ──────────────────
// Public endpoint: customer uploads payment screenshot for AI verification.
const submitPaymentProof: RequestHandler = async (req, res) => {
  const restaurantId = parseInt(String(req.params.restaurantId));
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
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurantId)))
    .limit(1);

  if (!order) {
    res.status(404).json({ error: "Order not found" });
    return;
  }

  if (order.paymentStatus === "paid") {
    res.json({ alreadyPaid: true, ocrConfigured: true, matched: true, confidence: 100 });
    return;
  }

  // Guard: prevent accidental screenshot replacement.
  // If screenshot already exists and forceReplace is not explicitly set, return 409.
  const { forceReplace } = req.body as { screenshotBase64?: string; mimeType?: string; forceReplace?: boolean };
  if (order.paymentScreenshotUrl && !forceReplace) {
    res.status(409).json({ alreadyHasScreenshot: true });
    return;
  }

  // ENABLE_PAYMENT_OCR=false (default): store screenshot, set awaiting_verification,
  // let restaurant staff verify manually in the dashboard.
  if (!isPaymentOcrEnabled()) {
    await db
      .update(orders)
      .set({
        paymentScreenshotUrl: screenshotBase64,
        paymentVerificationStatus: "manual_review",
        paymentStatus: "awaiting_verification",
        verificationMethod: null,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderId));
    req.log.info(
      { event: "screenshot_uploaded", orderId, restaurantId, forceReplace: !!forceReplace },
      "screenshot_uploaded: payment screenshot stored for staff verification",
    );
    res.json({ ocrConfigured: false, matched: false, confidence: 0 });
    return;
  }

  // ENABLE_PAYMENT_OCR=true path: run OCR pipeline (Google Vision + OpenAI).
  if (!isOcrConfigured()) {
    await db
      .update(orders)
      .set({
        paymentScreenshotUrl: screenshotBase64,
        paymentVerificationStatus: "manual_review",
        paymentStatus: "awaiting_verification",
        verificationMethod: null,
        updatedAt: new Date(),
      })
      .where(eq(orders.id, orderId));
    req.log.info({ orderId }, "Payment screenshot stored; OCR API keys not configured");
    res.json({ ocrConfigured: false, matched: false, confidence: 0 });
    return;
  }

  const ocrResult = await extractPaymentData(screenshotBase64, mimeType);
  const match = matchPayment(ocrResult, order.total);
  const newPaymentStatus = match.matched ? "paid" : "manual_review";
  const newVerificationStatus = match.matched ? "ai_verified" : "manual_review";
  const now = new Date();

  await db
    .update(orders)
    .set({
      paymentScreenshotUrl: screenshotBase64,
      paymentOcrData: JSON.stringify(ocrResult),
      paymentVerificationStatus: newVerificationStatus,
      paymentStatus: newPaymentStatus,
      ...(match.matched ? { verificationMethod: "ocr_ai", verifiedAt: now } : {}),
      updatedAt: now,
    })
    .where(eq(orders.id, orderId));

  req.log.info(
    { orderId, matched: match.matched, confidence: ocrResult.confidence, utr: ocrResult.utr },
    "Payment proof processed via OCR",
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

// POST /menu/:restaurantId/orders/:orderId/verify-razorpay
// @deprecated — disabled by default. Set ENABLE_CUSTOMER_RAZORPAY=true to re-enable for rollback.
const verifyRazorpayPayment: RequestHandler = async (req, res) => {
  if (!isCustomerRazorpayEnabled()) {
    res.status(404).json({ error: "Razorpay customer checkout is not enabled on this platform." });
    return;
  }
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant) { res.status(404).json({ error: "Restaurant not found" }); return; }
  if (!restaurant.razorpayKeySecret) { res.status(400).json({ error: "Razorpay not configured" }); return; }

  const orderId = parseInt(String(req.params.orderId));
  if (isNaN(orderId)) { res.status(400).json({ error: "Invalid order ID" }); return; }

  const { razorpayPaymentId, razorpayOrderId, razorpaySignature } = req.body as {
    razorpayPaymentId: string;
    razorpayOrderId: string;
    razorpaySignature: string;
  };
  if (!razorpayPaymentId || !razorpayOrderId || !razorpaySignature) {
    res.status(400).json({ error: "razorpayPaymentId, razorpayOrderId and razorpaySignature are required" });
    return;
  }

  // Verify HMAC-SHA256: body = razorpay_order_id + "|" + razorpay_payment_id
  const { createHmac } = await import("crypto");
  const body = `${razorpayOrderId}|${razorpayPaymentId}`;
  const expected = createHmac("sha256", restaurant.razorpayKeySecret)
    .update(body)
    .digest("hex");

  if (expected !== razorpaySignature) {
    req.log.warn({ orderId, razorpayOrderId }, "[Razorpay] Signature mismatch — rejecting client verification");
    res.status(400).json({ error: "Payment signature invalid" });
    return;
  }

  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.restaurantId, restaurant.id)))
    .limit(1);

  if (!order) { res.status(404).json({ error: "Order not found" }); return; }

  if (order.paymentStatus === "paid") {
    res.json({ success: true, alreadyPaid: true });
    return;
  }

  const [updated] = await db
    .update(orders)
    .set({
      paymentStatus: "paid",
      razorpayPaymentId,
      paidAt: new Date(),
      status: order.status === "pending_payment" ? "awaiting_confirmation" : order.status,
      updatedAt: new Date(),
    })
    .where(eq(orders.id, orderId))
    .returning();

  req.log.info({ orderId, razorpayPaymentId }, "[Razorpay] Client verification successful — order marked paid");

  // Emit SSE event so the dashboard updates in real time
  const { emitOrderEvent } = await import("../lib/orderEvents");
  emitOrderEvent(restaurant.id, {
    id: updated.id,
    customerName: updated.customerName,
    tableNumber: updated.tableNumber,
    total: updated.total,
    itemCount: 0, // item count not tracked on orders table directly
  });

  res.json({ success: true });
};

/**
 * GET /api/menu/:restaurantId/session-status
 *
 * Read-only mirror of the RULE_4 (bill lock) and RULE_3 (table occupation)
 * checks used by placeOrder. Lets the menu app detect a locked state before
 * the customer fills out the checkout form.
 *
 * Query params (both optional — at least one must be provided):
 *   phone       — raw phone string; normalized server-side (RULE_4 check)
 *   tableNumber — table label e.g. "T5" (RULE_3 check)
 *
 * No auth required. Read-only. No DB writes.
 */
const getSessionStatus: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(
    req,
    String(req.params["restaurantId"] ?? ""),
  );
  if (!restaurant) {
    res.status(404).json({ error: "Restaurant not found" });
    return;
  }
  const restaurantId = restaurant.id;

  const rawPhone = String(req.query["phone"] ?? "").trim();
  const rawTableNumber = String(req.query["tableNumber"] ?? "").trim();
  const rawTableId = String(req.query["tableId"] ?? "").trim();
  const rawMode = String(req.query["mode"] ?? req.query["orderMode"] ?? "").trim();
  const rawLinkToStay = String(req.query["linkToHotelStay"] ?? "").trim().toLowerCase();
  const requestedMode =
    rawMode === "room_service" || rawMode === "takeaway" || rawMode === "dine_in"
      ? rawMode
      : null;
  const isLinkToStay = rawLinkToStay === "true" || rawLinkToStay === "1";
  const parsedTableId = /^\d+$/.test(rawTableId) ? parseInt(rawTableId, 10) : null;

  // ── RULE 4 (read-only): Bill lock — walk-in phone has an unpaid bill ────────
  const isStayLinkedMode =
    requestedMode === "room_service" ||
    (requestedMode === "dine_in" && restaurant.businessType === "hotel" && isLinkToStay);
  const shouldCheckBillLock = !isStayLinkedMode;

  if (rawPhone && shouldCheckBillLock) {
    const normalizedPhone = normalizePhone(rawPhone);
    if (normalizedPhone) {
      const [bill] = await db
        .select({
          id: sessionBills.id,
          status: sessionBills.status,
          billNumber: sessionBills.billNumber,
          total: sessionBills.total,
        })
        .from(sessionBills)
        .innerJoin(tableSessions, eq(sessionBills.sessionId, tableSessions.id))
        .where(
          and(
            eq(sessionBills.restaurantId, restaurantId),
            eq(sessionBills.customerPhone, normalizedPhone),
            requestedMode ? eq(tableSessions.sessionType, requestedMode) : undefined,
            isNull(sessionBills.hotelStaySessionId),
            sql`${sessionBills.status} IN ('generated', 'sent', 'awaiting_verification')`,
          ),
        )
        .limit(1);

      if (bill) {
        res.json({
          locked: true,
          lockType: "bill_locked",
          billStatus: bill.status,
          billTotal: bill.total,
          billNumber: bill.billNumber,
          tableOwnedByThisPhone: true,
        });
        return;
      }
    }
  }

  // ── RULE 3 (read-only): Table occupation — open dine-in session, different phone ─
  if (rawTableNumber || parsedTableId !== null) {
    const normalizedPhone = rawPhone ? normalizePhone(rawPhone) : null;
    const candidateKeys = new Set<string>();

    if (rawTableNumber) {
      const parsed = parseNormalizedAreaTableKey(rawTableNumber);
      if (parsed) candidateKeys.add(parsed.key);
    }

    let resolvedTableId: number | null = parsedTableId;
    if (parsedTableId !== null) {
      const [tbl] = await db
        .select({
          id: restaurantTables.id,
          tableNumber: restaurantTables.tableNumber,
          area: restaurantTables.area,
        })
        .from(restaurantTables)
        .where(and(eq(restaurantTables.id, parsedTableId), eq(restaurantTables.restaurantId, restaurantId)))
        .limit(1);

      if (tbl) {
        resolvedTableId = tbl.id;
        const trimmedTable = tbl.tableNumber.trim().toLowerCase();
        const trimmedArea = tbl.area?.trim().toLowerCase() ?? "";
        candidateKeys.add(trimmedArea ? `${trimmedArea}::${trimmedTable}` : trimmedTable);
      }
    }

    const openSessions = await db
      .select({
        id: tableSessions.id,
        tableNumber: tableSessions.tableNumber,
        customerPhone: tableSessions.customerPhone,
      })
      .from(tableSessions)
      .where(
        and(
          eq(tableSessions.restaurantId, restaurantId),
          eq(tableSessions.sessionType, "dine_in"),
          inArray(tableSessions.status, [...OPEN_DINE_IN_SESSION_STATUSES]),
        ),
      );

    let matchedSession = openSessions.find((s) => {
      if (!s.tableNumber) return false;
      const parsed = parseNormalizedAreaTableKey(s.tableNumber);
      return parsed ? candidateKeys.has(parsed.key) : false;
    });

    if (!matchedSession && resolvedTableId !== null && openSessions.length > 0) {
      const [orderOnTable] = await db
        .select({ sessionId: orders.sessionId })
        .from(orders)
        .where(
          and(
            inArray(orders.sessionId, openSessions.map((s) => s.id)),
            eq(orders.tableId, resolvedTableId),
            ne(orders.status, "cancelled"),
          ),
        )
        .limit(1);

      if (orderOnTable?.sessionId !== null && orderOnTable?.sessionId !== undefined) {
        matchedSession = openSessions.find((s) => s.id === orderOnTable.sessionId);
      }
    }

    if (
      matchedSession &&
      matchedSession.customerPhone !== null &&
      matchedSession.customerPhone !== normalizedPhone
    ) {
      res.json({ locked: true, lockType: "table_occupied" });
      return;
    }
  }

  res.json({ locked: false });
};

// ── Customer Hotel Phone OTP Verification & Room Access Gate ──────────────────
const requestHotelPhoneOtp: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant) {
    res.status(404).json({ error: "Property not found" });
    return;
  }
  if (restaurant.businessType !== "hotel") {
    res.status(400).json({ error: "Phone OTP verification for rooms is only used for hotel properties." });
    return;
  }

  const rawPhone = String((req.body as any)?.phone ?? "");
  const rawRoomId = (req.body as any)?.roomId;
  const parsedRoomId =
    rawRoomId !== undefined && rawRoomId !== null && !isNaN(Number(rawRoomId))
      ? Number(rawRoomId)
      : null;

  const result = await createCustomerPhoneOtpChallenge({
    restaurantId: restaurant.id,
    restaurantName: restaurant.name,
    rawPhone,
    roomId: parsedRoomId,
    purpose: String((req.body as any)?.purpose ?? "hotel_verification"),
  });

  if (!result.ok) {
    res.status(result.status).json({
      error: result.error,
      code: result.code,
      ...(result.retryAfterSeconds ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
    });
    return;
  }

  res.status(201).json({
    ok: true,
    challengeId: result.challengeId,
    maskedPhone: result.maskedPhone,
    deliveryStatus: result.deliveryStatus,
    expiresAt: result.expiresAt,
  });
};

const confirmHotelPhoneOtp: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant) {
    res.status(404).json({ error: "Property not found" });
    return;
  }
  if (restaurant.businessType !== "hotel") {
    res.status(400).json({ error: "Phone OTP verification for rooms is only used for hotel properties." });
    return;
  }

  const challengeId = String((req.body as any)?.challengeId ?? "").trim();
  const otp = String((req.body as any)?.otp ?? "").trim();
  const rawRoomId = (req.body as any)?.roomId;
  const parsedRoomId =
    rawRoomId !== undefined && rawRoomId !== null && !isNaN(Number(rawRoomId))
      ? Number(rawRoomId)
      : null;

  if (!challengeId || !otp) {
    res.status(400).json({ error: "challengeId and otp are required" });
    return;
  }

  const verified = await confirmCustomerPhoneOtpChallenge({
    restaurantId: restaurant.id,
    challengeId,
    otp,
  });

  if (!verified.ok) {
    res.status(verified.status).json({ error: verified.error, code: verified.code });
    return;
  }

  const { token, expiresAt } = signCustomerPhoneProofToken({
    restaurantId: restaurant.id,
    phone: verified.normalizedPhone,
  });
  setVerifiedCustomerPhoneCookie(req, res, token);

  const [activeStay] = await db
    .select({
      id: hotelStaySessions.id,
      roomId: hotelStaySessions.roomId,
      floorId: hotelStaySessions.floorId,
      roomNumber: hotelStaySessions.roomNumberSnapshot,
      floorName: hotelStaySessions.floorNameSnapshot,
      roomPhoneLock: hotelStaySessions.roomPhoneLock,
      checkedInAt: hotelStaySessions.checkedInAt,
    })
    .from(hotelStaySessions)
    .where(
      and(
        eq(hotelStaySessions.restaurantId, restaurant.id),
        eq(hotelStaySessions.customerPhone, verified.normalizedPhone),
        eq(hotelStaySessions.status, "active"),
      ),
    )
    .orderBy(desc(hotelStaySessions.checkedInAt))
    .limit(1);

  let roomAccess: { allowed: boolean; code?: string; message?: string } | null = null;
  if (parsedRoomId !== null) {
    const [targetStay] = await db
      .select({
        id: hotelStaySessions.id,
        customerPhone: hotelStaySessions.customerPhone,
        roomPhoneLock: hotelStaySessions.roomPhoneLock,
      })
      .from(hotelStaySessions)
      .where(
        and(
          eq(hotelStaySessions.restaurantId, restaurant.id),
          eq(hotelStaySessions.roomId, parsedRoomId),
          eq(hotelStaySessions.status, "active"),
        ),
      )
      .limit(1);

    if (!targetStay) {
      roomAccess = {
        allowed: false,
        code: "ROOM_NOT_CHECKED_IN",
        message: "This room does not have an active guest check-in yet.",
      };
    } else if (targetStay.roomPhoneLock && targetStay.customerPhone !== verified.normalizedPhone) {
      roomAccess = {
        allowed: false,
        code: "ROOM_LOCKED_PHONE_MISMATCH",
        message: "This room is locked to the checked-in guest phone number.",
      };
    } else {
      roomAccess = { allowed: true };
    }
  }

  res.json({
    ok: true,
    verifiedPhone: verified.normalizedPhone,
    maskedPhone: maskPhone(verified.normalizedPhone),
    verificationToken: token,
    expiresAt: new Date(expiresAt).toISOString(),
    activeStay: activeStay
      ? {
          id: activeStay.id,
          roomId: activeStay.roomId,
          floorId: activeStay.floorId,
          roomNumber: activeStay.roomNumber,
          floorName: activeStay.floorName,
          roomPhoneLock: activeStay.roomPhoneLock,
          checkedInAt: activeStay.checkedInAt.toISOString(),
        }
      : null,
    roomAccess,
  });
};

const getVerifiedActiveStay: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant) {
    res.status(404).json({ error: "Property not found" });
    return;
  }

  const otpEnabled = isHotelPhoneOtpEnabled();
  const proof = extractVerifiedCustomerPhone(req, restaurant.id);
  if (!proof) {
    if (!otpEnabled) {
      res.json({
        otpRequired: false,
        verifiedPhone: null,
        maskedPhone: null,
        hotelOrderHandlingMode: restaurant.hotelOrderHandlingMode,
        activeStay: null,
      });
      return;
    }
    res.status(401).json({
      error: "Phone verification via OTP is required.",
      code: "PHONE_VERIFICATION_REQUIRED",
    });
    return;
  }

  const [activeStay] = await db
    .select({
      id: hotelStaySessions.id,
      roomId: hotelStaySessions.roomId,
      floorId: hotelStaySessions.floorId,
      roomNumber: hotelStaySessions.roomNumberSnapshot,
      floorName: hotelStaySessions.floorNameSnapshot,
      roomPhoneLock: hotelStaySessions.roomPhoneLock,
      checkedInAt: hotelStaySessions.checkedInAt,
    })
    .from(hotelStaySessions)
    .where(
      and(
        eq(hotelStaySessions.restaurantId, restaurant.id),
        eq(hotelStaySessions.customerPhone, proof.phone),
        eq(hotelStaySessions.status, "active"),
      ),
    )
    .orderBy(desc(hotelStaySessions.checkedInAt))
    .limit(1);

  let summary = null;
  if (activeStay) {
    const map = await getStaySettlementSummaries(restaurant.id, [activeStay.id]);
    summary = map.get(activeStay.id) ?? null;
  }

  res.json({
    otpRequired: otpEnabled,
    verifiedPhone: proof.phone,
    maskedPhone: maskPhone(proof.phone),
    hotelOrderHandlingMode: restaurant.hotelOrderHandlingMode,
    activeStay: activeStay
      ? {
          ...activeStay,
          checkedInAt: activeStay.checkedInAt.toISOString(),
          summary,
        }
      : null,
  });
};

const checkHotelRoomAccess: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant) {
    res.status(404).json({ error: "Property not found" });
    return;
  }
  if (restaurant.businessType !== "hotel") {
    res.status(400).json({ error: "Property is not configured as a hotel." });
    return;
  }

  const roomId = parseInt(String(req.params.roomId));
  if (isNaN(roomId)) {
    res.status(400).json({ error: "Invalid room ID" });
    return;
  }

  const otpEnabled = isHotelPhoneOtpEnabled();
  const otpProof = extractVerifiedCustomerPhone(req, restaurant.id);
  let phoneToCheck: string | null = otpProof?.phone ?? null;

  if (otpEnabled && !phoneToCheck) {
    res.status(401).json({
      error: "Phone verification via OTP is required before accessing room service for a room.",
      code: "PHONE_VERIFICATION_REQUIRED",
    });
    return;
  }

  if (!otpEnabled) {
    const rawBodyPhone =
      (req.body as { phone?: unknown; customerPhone?: unknown } | undefined)?.phone ??
      (req.body as { phone?: unknown; customerPhone?: unknown } | undefined)?.customerPhone ??
      "";
    const normalizedBodyPhone =
      typeof rawBodyPhone === "string" && rawBodyPhone.trim()
        ? normalizePhone(rawBodyPhone)
        : null;
    if (normalizedBodyPhone) {
      phoneToCheck = normalizedBodyPhone;
    }
    if (!phoneToCheck) {
      res.status(400).json({
        error: "Please enter a valid 10-digit mobile number.",
        code: "PHONE_REQUIRED",
      });
      return;
    }
  }

  const [room] = await db
    .select({
      id: hotelRooms.id,
      floorId: hotelRooms.floorId,
      roomNumber: hotelRooms.roomNumber,
      isActive: hotelRooms.isActive,
      floorActive: hotelFloors.isActive,
    })
    .from(hotelRooms)
    .innerJoin(hotelFloors, eq(hotelFloors.id, hotelRooms.floorId))
    .where(and(eq(hotelRooms.id, roomId), eq(hotelRooms.restaurantId, restaurant.id)))
    .limit(1);

  if (!room || !room.isActive || !room.floorActive) {
    res.status(404).json({ error: "Room not found or inactive.", code: "ROOM_NOT_FOUND" });
    return;
  }

  const [activeStay] = await db
    .select({
      id: hotelStaySessions.id,
      roomId: hotelStaySessions.roomId,
      floorId: hotelStaySessions.floorId,
      roomNumber: hotelStaySessions.roomNumberSnapshot,
      floorName: hotelStaySessions.floorNameSnapshot,
      customerPhone: hotelStaySessions.customerPhone,
      roomPhoneLock: hotelStaySessions.roomPhoneLock,
      pinStatus: hotelStaySessions.pinStatus,
      pinVersion: hotelStaySessions.pinVersion,
    })
    .from(hotelStaySessions)
    .where(
      and(
        eq(hotelStaySessions.restaurantId, restaurant.id),
        eq(hotelStaySessions.roomId, room.id),
        eq(hotelStaySessions.status, "active"),
      ),
    )
    .limit(1);

  if (!activeStay) {
    res.status(409).json({
      error: "This room does not have an active guest check-in yet. Please ask hotel staff to check in the room.",
      code: "ROOM_NOT_CHECKED_IN",
    });
    return;
  }

  if (activeStay.roomPhoneLock && activeStay.customerPhone !== phoneToCheck) {
    res.status(403).json({
      error: "This room is locked to the checked-in guest phone number.",
      code: "ROOM_LOCKED_PHONE_MISMATCH",
    });
    return;
  }

  if (requiresPinAuthorizationForStay(activeStay.pinStatus)) {
    if (PIN_PENDING_RESET_STATUSES.has(activeStay.pinStatus)) {
      res.status(403).json({
        error: "Your Room PIN reset is currently pending. Please complete it via Bitebend Messaging before ordering.",
        code: "ROOM_PIN_RESET_PENDING",
        pinRequired: true,
        pinStatus: activeStay.pinStatus,
      });
      return;
    }
    if (activeStay.pinStatus === "revoked") {
      res.status(403).json({
        error: "Your Room PIN was revoked by hotel staff. Please contact reception.",
        code: "ROOM_PIN_REVOKED",
        pinRequired: true,
        pinStatus: activeStay.pinStatus,
      });
      return;
    }
    const pinProof = extractHotelStayPinProof(req, restaurant.id);
    const proofValid =
      pinProof !== null &&
      pinProof.sid === activeStay.id &&
      pinProof.pv === activeStay.pinVersion;
    if (!proofValid) {
      res.status(401).json({
        error: "Please enter and verify your 4-digit Room PIN for this room.",
        code: "ROOM_PIN_REQUIRED",
        pinRequired: true,
        pinStatus: activeStay.pinStatus,
      });
      return;
    }
  }

  res.json({
    allowed: true,
    stay: {
      id: activeStay.id,
      roomId: activeStay.roomId,
      floorId: activeStay.floorId,
      roomNumber: activeStay.roomNumber,
      floorName: activeStay.floorName,
      roomPhoneLock: activeStay.roomPhoneLock,
      pinStatus: activeStay.pinStatus,
      pinRequired: requiresPinAuthorizationForStay(activeStay.pinStatus),
    },
  });
};

const verifyHotelStayPinRoute: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant || restaurant.businessType !== "hotel") {
    res.status(404).json({ error: "Hotel property not found" });
    return;
  }
  const body = (req.body ?? {}) as { roomId?: unknown; customerPhone?: unknown; phone?: unknown; pin?: unknown };
  const parsedRoomId =
    body.roomId !== undefined && body.roomId !== null && body.roomId !== ""
      ? parseInt(String(body.roomId))
      : null;
  const rawPhone =
    typeof body.customerPhone === "string"
      ? body.customerPhone
      : typeof body.phone === "string"
        ? body.phone
        : null;
  const pin = typeof body.pin === "string" ? body.pin.trim() : "";

  try {
    const result = await verifyMenuStayPin({
      restaurantId: restaurant.id,
      roomId: parsedRoomId && !isNaN(parsedRoomId) ? parsedRoomId : null,
      customerPhone: rawPhone,
      pin,
    });
    if (!result.ok) {
      res.status(result.status).json({
        error: result.error,
        code: result.code,
        ...("attemptsRemaining" in result ? { attemptsRemaining: result.attemptsRemaining } : {}),
        ...("retryAfterSeconds" in result ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
      });
      return;
    }
    setHotelStayPinProofCookie(req, res, result.proofToken);
    res.json({
      ok: true,
      proofToken: result.proofToken,
      expiresAt: new Date(result.expiresAt).toISOString(),
      stay: result.stay,
    });
  } catch (err) {
    if (respondSecurityContention(res, err)) return;
    throw err;
  }
};

const forgotHotelStayPinRoute: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant || restaurant.businessType !== "hotel") {
    res.status(404).json({ error: "Hotel property not found" });
    return;
  }
  const body = (req.body ?? {}) as { roomId?: unknown; customerPhone?: unknown; phone?: unknown };
  const parsedRoomId =
    body.roomId !== undefined && body.roomId !== null && body.roomId !== ""
      ? parseInt(String(body.roomId))
      : null;
  const rawPhone =
    typeof body.customerPhone === "string"
      ? body.customerPhone
      : typeof body.phone === "string"
        ? body.phone
        : null;

  try {
    const result = await requestForgotPinReset({
      restaurantId: restaurant.id,
      roomId: parsedRoomId && !isNaN(parsedRoomId) ? parsedRoomId : null,
      customerPhone: rawPhone,
    });
    clearHotelStayPinProofCookie(res);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.json(result);
  } catch (err) {
    if (respondSecurityContention(res, err)) return;
    throw err;
  }
};

// ── Complimentary Hotel Amenity Requests (strictly isolated from billing) ───────
const createHotelAmenityRequest: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId));
  if (!restaurant) {
    res.status(404).json({ error: "Property not found" });
    return;
  }
  if (restaurant.businessType !== "hotel") {
    res.status(400).json({
      error: "Complimentary room services are only available for hotel properties.",
      code: "HOTEL_MODE_REQUIRED",
    });
    return;
  }

  const eligibility = evaluateRestaurantEligibility(restaurant, new Date());
  if (!eligibility.eligible) {
    res.status(403).json({
      error: eligibility.message ?? "This property is not currently accepting requests.",
      code: "RESTAURANT_UNAVAILABLE",
      reason: eligibility.reason,
    });
    return;
  }

  const body = req.body as {
    roomId?: unknown;
    amenityId?: unknown;
    quantity?: unknown;
    customerName?: unknown;
    customerPhone?: unknown;
    phone?: unknown;
    notes?: unknown;
  };

  const roomId = Number(body.roomId);
  const amenityId = Number(body.amenityId);
  const quantity = body.quantity === undefined ? 1 : Number(body.quantity);
  if (!Number.isInteger(roomId) || roomId <= 0) {
    res.status(400).json({ error: "Please select a checked-in room.", code: "INVALID_ROOM_ID" });
    return;
  }
  if (!Number.isInteger(amenityId) || amenityId <= 0) {
    res.status(400).json({ error: "Please select a valid complimentary service.", code: "INVALID_AMENITY_ID" });
    return;
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
    res.status(400).json({ error: "Quantity must be an integer between 1 and 20.", code: "INVALID_QUANTITY" });
    return;
  }

  const rawPhone = body.customerPhone ?? body.phone ?? "";
  const normalizedPhone = typeof rawPhone === "string" && rawPhone.trim() ? normalizePhone(rawPhone) : null;
  const otpEnabled = isHotelPhoneOtpEnabled();
  const otpProof = extractVerifiedCustomerPhone(req, restaurant.id);

  let effectivePhone: string | null = otpProof?.phone ?? null;
  if (otpEnabled) {
    if (!effectivePhone) {
      res.status(401).json({
        error: "Phone verification via OTP is required before requesting room amenities.",
        code: "PHONE_VERIFICATION_REQUIRED",
      });
      return;
    }
    if (normalizedPhone && normalizedPhone !== effectivePhone) {
      res.status(403).json({
        error: "Submitted phone number does not match your verified phone number.",
        code: "VERIFIED_PHONE_MISMATCH",
      });
      return;
    }
  } else {
    if (normalizedPhone) effectivePhone = normalizedPhone;
    if (!effectivePhone) {
      res.status(400).json({
        error: "Please enter a valid 10-digit mobile number.",
        code: "PHONE_REQUIRED",
      });
      return;
    }
  }

  const rawName = typeof body.customerName === "string" ? body.customerName.trim().slice(0, 80) : "";
  const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 300) || null : null;

  const outcome = await db.transaction(async (tx) => {
    const [room] = await tx
      .select({
        id: hotelRooms.id,
        floorId: hotelRooms.floorId,
        roomNumber: hotelRooms.roomNumber,
        isActive: hotelRooms.isActive,
        floorActive: hotelFloors.isActive,
        floorName: hotelFloors.name,
      })
      .from(hotelRooms)
      .innerJoin(hotelFloors, eq(hotelFloors.id, hotelRooms.floorId))
      .where(and(eq(hotelRooms.id, roomId), eq(hotelRooms.restaurantId, restaurant.id)))
      .limit(1)
      .for("share");

    if (!room || !room.isActive || !room.floorActive) {
      return {
        ok: false as const,
        status: 404,
        code: "ROOM_NOT_FOUND",
        error: "Selected room is unavailable.",
      };
    }

    const [activeStay] = await tx
      .select()
      .from(hotelStaySessions)
      .where(
        and(
          eq(hotelStaySessions.restaurantId, restaurant.id),
          eq(hotelStaySessions.roomId, room.id),
          eq(hotelStaySessions.status, "active"),
        ),
      )
      .limit(1)
      .for("share");

    if (!activeStay) {
      return {
        ok: false as const,
        status: 409,
        code: "ROOM_NOT_CHECKED_IN",
        error: "This room does not have an active guest check-in.",
      };
    }

    if (activeStay.roomPhoneLock && activeStay.customerPhone !== effectivePhone) {
      return {
        ok: false as const,
        status: 403,
        code: "ROOM_LOCKED_PHONE_MISMATCH",
        error: "This room is locked to the checked-in guest phone number.",
      };
    }

    const [amenity] = await tx
      .select()
      .from(hotelComplimentaryAmenities)
      .where(
        and(
          eq(hotelComplimentaryAmenities.id, amenityId),
          eq(hotelComplimentaryAmenities.restaurantId, restaurant.id),
        ),
      )
      .limit(1)
      .for("share");

    if (!amenity || !amenity.isActive) {
      return {
        ok: false as const,
        status: 404,
        code: "AMENITY_UNAVAILABLE",
        error: "Selected complimentary service is currently unavailable.",
      };
    }

    if (quantity > amenity.maxQuantity) {
      return {
        ok: false as const,
        status: 400,
        code: "AMENITY_MAX_QUANTITY_EXCEEDED",
        error: `Maximum ${amenity.maxQuantity} allowed per request for ${amenity.name}.`,
      };
    }

    const resolvedName = rawName || activeStay.guestName?.trim() || "Hotel Guest";

    const [created] = await tx
      .insert(hotelAmenityRequests)
      .values({
        restaurantId: restaurant.id,
        hotelStaySessionId: activeStay.id,
        roomId: room.id,
        floorId: room.floorId,
        roomNumberSnapshot: activeStay.roomNumberSnapshot,
        floorNameSnapshot: activeStay.floorNameSnapshot,
        customerName: resolvedName,
        customerPhone: effectivePhone!,
        amenityId: amenity.id,
        amenityNameSnapshot: amenity.name,
        quantity,
        status: "pending",
        notes,
      })
      .returning();

    return { ok: true as const, created };
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error, code: outcome.code });
    return;
  }

  const r = outcome.created;
  res.status(201).json({
    id: r.id,
    restaurantId: r.restaurantId,
    hotelStaySessionId: r.hotelStaySessionId,
    roomId: r.roomId,
    roomNumber: r.roomNumberSnapshot,
    floorName: r.floorNameSnapshot,
    amenityId: r.amenityId,
    amenityName: r.amenityNameSnapshot,
    quantity: r.quantity,
    status: r.status,
    notes: r.notes ?? null,
    isComplimentary: true,
    chargeAmount: 0,
    requestedAt: r.requestedAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  });
};

const listHotelAmenityRequests: RequestHandler = async (req, res) => {
  const restaurant = await resolveRestaurantByParam(req, String(req.params.restaurantId), {
    includeInactive: true,
  });
  if (!restaurant) {
    res.status(404).json({ error: "Property not found" });
    return;
  }
  if (restaurant.businessType !== "hotel") {
    res.status(400).json({ error: "Property is not configured as a hotel." });
    return;
  }

  const roomId = Number(req.query.roomId);
  if (!Number.isInteger(roomId) || roomId <= 0) {
    res.status(400).json({ error: "Valid roomId query parameter is required." });
    return;
  }

  const rawPhone = typeof req.query.phone === "string" ? req.query.phone : "";
  const normalizedPhone = rawPhone.trim() ? normalizePhone(rawPhone) : null;
  const otpEnabled = isHotelPhoneOtpEnabled();
  const otpProof = extractVerifiedCustomerPhone(req, restaurant.id);
  const phoneToCheck = otpProof?.phone ?? (otpEnabled ? null : normalizedPhone);

  if (otpEnabled && !phoneToCheck) {
    res.status(401).json({
      error: "Phone verification via OTP is required.",
      code: "PHONE_VERIFICATION_REQUIRED",
    });
    return;
  }

  const [activeStay] = await db
    .select({
      id: hotelStaySessions.id,
      customerPhone: hotelStaySessions.customerPhone,
      roomPhoneLock: hotelStaySessions.roomPhoneLock,
    })
    .from(hotelStaySessions)
    .where(
      and(
        eq(hotelStaySessions.restaurantId, restaurant.id),
        eq(hotelStaySessions.roomId, roomId),
        eq(hotelStaySessions.status, "active"),
      ),
    )
    .limit(1);

  if (!activeStay) {
    res.status(409).json({
      error: "No active stay found for this room.",
      code: "ROOM_NOT_CHECKED_IN",
    });
    return;
  }

  if (activeStay.roomPhoneLock) {
    if (!phoneToCheck) {
      res.status(400).json({ error: "Mobile number is required for this room.", code: "PHONE_REQUIRED" });
      return;
    }
    if (activeStay.customerPhone !== phoneToCheck) {
      res.status(403).json({
        error: "This room is locked to the checked-in guest phone number.",
        code: "ROOM_LOCKED_PHONE_MISMATCH",
      });
      return;
    }
  }

  const rows = await db
    .select({
      id: hotelAmenityRequests.id,
      roomId: hotelAmenityRequests.roomId,
      roomNumber: hotelAmenityRequests.roomNumberSnapshot,
      floorName: hotelAmenityRequests.floorNameSnapshot,
      amenityId: hotelAmenityRequests.amenityId,
      amenityName: hotelAmenityRequests.amenityNameSnapshot,
      quantity: hotelAmenityRequests.quantity,
      status: hotelAmenityRequests.status,
      notes: hotelAmenityRequests.notes,
      requestedAt: hotelAmenityRequests.requestedAt,
      updatedAt: hotelAmenityRequests.updatedAt,
    })
    .from(hotelAmenityRequests)
    .where(
      and(
        eq(hotelAmenityRequests.restaurantId, restaurant.id),
        eq(hotelAmenityRequests.hotelStaySessionId, activeStay.id),
      ),
    )
    .orderBy(desc(hotelAmenityRequests.requestedAt), desc(hotelAmenityRequests.id));

  res.json({
    requests: rows.map((r) => ({
      ...r,
      notes: r.notes ?? null,
      isComplimentary: true,
      chargeAmount: 0,
      requestedAt: r.requestedAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    })),
  });
};

router.get("/menu/customer/orders/segmented", getCustomerOrdersSegmented);
router.get("/menu/customer/orders", getCustomerOrders);
router.get("/menu/:restaurantId", getPublicMenu);
router.get("/menu/:restaurantId/session-status", getSessionStatus);
router.post("/menu/:restaurantId/hotel/verify-phone/request-otp", requestHotelPhoneOtp);
router.post("/menu/:restaurantId/hotel/verify-phone/confirm", confirmHotelPhoneOtp);
router.get("/menu/:restaurantId/hotel/active-stay", getVerifiedActiveStay);
router.post("/menu/:restaurantId/hotel/rooms/:roomId/check-access", checkHotelRoomAccess);
router.post("/menu/:restaurantId/hotel/stays/verify-pin", verifyHotelStayPinRoute);
router.post("/menu/:restaurantId/hotel/stays/forgot-pin", forgotHotelStayPinRoute);
router.get("/menu/:restaurantId/hotel/amenity-requests", listHotelAmenityRequests);
router.post("/menu/:restaurantId/hotel/amenity-requests", createHotelAmenityRequest);
router.get("/menu/:restaurantId/payment-qr", getPaymentQr);
router.post("/menu/:restaurantId/razorpay-order", createRazorpayOrder);
router.post("/menu/:restaurantId/orders", placeOrder);
router.get("/menu/:restaurantId/orders/:orderId", getOrderStatus);
router.patch("/menu/:restaurantId/orders/:orderId/confirm-payment", confirmPayment);
router.post("/menu/:restaurantId/orders/:orderId/payment-proof", submitPaymentProof);
router.post("/menu/:restaurantId/orders/:orderId/verify-razorpay", verifyRazorpayPayment);

/**
 * POST /api/menu/client-error
 *
 * Lightweight telemetry endpoint for client-side React crashes captured by
 * the ErrorBoundary in the menu app. No authentication required; no DB write.
 * The payload is logged via pino so it appears in server logs alongside
 * normal request logs.
 *
 * Payload (application/json via navigator.sendBeacon):
 *   { message, stack, componentStack, url, ua, ts }
 *
 * Responds 204 — the client never waits for the response.
 */
router.post("/menu/client-error", ((req, res) => {
  const body = req.body as Record<string, unknown> | null;
  req.log.warn(
    {
      clientError: {
        message: body?.message ?? "(no message)",
        stack: typeof body?.stack === "string" ? body.stack.slice(0, 2000) : undefined,
        componentStack: typeof body?.componentStack === "string"
          ? body.componentStack.slice(0, 1000)
          : undefined,
        url: body?.url,
        ua: body?.ua,
        ts: body?.ts,
      },
    },
    "Client-side React crash reported by ErrorBoundary",
  );
  res.status(204).end();
}) as RequestHandler);

export default router;
