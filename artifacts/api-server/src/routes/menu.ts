import { Router } from "express";
import { db } from "@workspace/db";
import { restaurants, menuCategories, menuItems, restaurantTables, orders, orderItems, notifications, tableSessions, sessionBills, restaurantStaff } from "@workspace/db";
import { eq, and, inArray, desc, ne, isNotNull } from "drizzle-orm";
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

const router = Router();

/**
 * Thrown when a dine-in table is already occupied by an active session
 * belonging to a different phone number (RULE 3). Used to unwind out of a
 * db.transaction() and map to a 409 TABLE_SESSION_CONFLICT response.
 */
class TableSessionConflictError extends Error {}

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
    .where(eq(restaurantTables.restaurantId, restaurantId))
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

  const rows = await queryCustomerOrderRows(normalizedPhone, 50);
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

  const allRows = await queryCustomerOrderRows(normalizedPhone);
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

  const { tableId, tableNumber, customerName, customerPhone, notes, items, paymentMethod } = req.body as {
    tableId?: number;
    tableNumber?: string;
    customerName: string;
    customerPhone: string;
    notes?: string;
    paymentMethod?: string;
    items: { menuItemId: number; quantity: number; notes?: string }[];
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

  // ── Offering mode enforcement ───────────────────────────────────────────────
  // seatingLabel === null means the restaurant is "Take Away Only".
  // Reject any order that tries to link to a table (which would indicate dine-in).
  if (restaurant.seatingLabel === null && (tableId || (tableNumber && tableNumber.trim()))) {
    res.status(400).json({ error: "This restaurant only accepts Take Away orders." });
    return;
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
  const dbItems = await db.select().from(menuItems).where(inArray(menuItems.id, itemIds));
  const itemMap = new Map(dbItems.map((i) => [i.id, i]));

  for (const item of items) {
    if (!itemMap.has(item.menuItemId)) {
      res.status(400).json({ error: `Menu item ${item.menuItemId} not found` });
      return;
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

  // ── RULE 4: Bill lock ─────────────────────────────────────────────────────
  // Block as soon as the restaurant generates the bill (status = 'generated').
  // Do NOT wait for the bill to be sent — ordering is locked from the moment
  // Generate Bill succeeds, regardless of delivery status.
  const [existingUnpaidBill] = await db
    .select({ id: sessionBills.id, status: sessionBills.status, billNumber: sessionBills.billNumber })
    .from(sessionBills)
    .where(
      and(
        eq(sessionBills.restaurantId, restaurantId),
        eq(sessionBills.customerPhone, normalizedPhone),
        sql`${sessionBills.status} IN ('generated', 'sent', 'awaiting_verification')`,
      ),
    )
    .limit(1);

  if (existingUnpaidBill) {
    req.log.warn(
      {
        restaurantId,
        customerPhone: normalizedPhone,
        billId: existingUnpaidBill.id,
        billNumber: existingUnpaidBill.billNumber,
        billStatus: existingUnpaidBill.status,
        rule: "RULE_4_BILL_LOCK",
      },
      "[Session] Blocking new order — bill already generated for this phone",
    );
    res.status(402).json({
      error: "Bill has already been generated for this table/session. Please request the restaurant to start a new session.",
      code: "BILL_ALREADY_GENERATED",
    });
    return;
  }

  let sessionId: number | null = null;
  let order: typeof orders.$inferSelect;
  let createdItems: (typeof orderItems.$inferSelect)[];
  const trimmedTableNumber = tableNumber?.trim() ?? null;

  try {
    const txResult = await db.transaction(async (tx) => {
      let resolvedSessionId: number;
      let rawAssignedWaiterId: number | null = null;

      if (trimmedTableNumber) {
        // ── Dine-in ────────────────────────────────────────────────────────────
        // The whole read-then-write sequence below runs inside a single DB
        // transaction, and the table is protected by a partial unique index
        // (restaurant_id, table_number) WHERE session_type='dine_in' AND
        // status='active' (migration 0025). This closes the race window where
        // two customers scanning the same table at the same instant could both
        // pass the "no active session yet" check before either INSERT lands —
        // whichever request loses the race gets a unique-violation (23505),
        // which we translate into the same TABLE_SESSION_CONFLICT response as
        // the existing application-level check (RULE 3) below.

        // RULE 3 must run BEFORE RULE 1. Table ownership is checked first with FOR UPDATE
        // so that switching to a table already owned by a DIFFERENT phone is
        // always rejected — even if the requesting phone already has its own
        // active session on a different table.
        const [tableOwnedSession] = await tx
          .select({
            id: tableSessions.id,
            customerPhone: tableSessions.customerPhone,
            assignedWaiterId: tableSessions.assignedWaiterId,
          })
          .from(tableSessions)
          .where(
            and(
              eq(tableSessions.restaurantId, restaurantId),
              eq(tableSessions.tableNumber, trimmedTableNumber),
              eq(tableSessions.sessionType, "dine_in"),
              eq(tableSessions.status, "active"),
            ),
          )
          .limit(1)
          .for("update");

        if (tableOwnedSession) {
          if (tableOwnedSession.customerPhone !== null && tableOwnedSession.customerPhone !== normalizedPhone) {
            // RULE 3: Table is occupied by a different phone — reject
            req.log.warn(
              {
                restaurantId,
                tableNumber: trimmedTableNumber,
                existingPhone: tableOwnedSession.customerPhone,
                incomingPhone: normalizedPhone,
                existingSessionId: tableOwnedSession.id,
                rule: "RULE_3_TABLE_CONFLICT",
              },
              "[Session] Dine-in: table ownership conflict — rejecting order",
            );
            throw new TableSessionConflictError();
          }

          // Session exists but phone is NULL (legacy unclaimed session — heal it).
          if (tableOwnedSession.customerPhone === null) {
            await tx
              .update(tableSessions)
              .set({ customerPhone: normalizedPhone, updatedAt: new Date() })
              .where(eq(tableSessions.id, tableOwnedSession.id));
            req.log.info(
              { sessionId: tableOwnedSession.id, restaurantId, tableNumber: trimmedTableNumber, customerPhone: normalizedPhone },
              "[Session] Dine-in: claimed legacy unclaimed session (backfill heal)",
            );
          }
          // Table already owned by this same phone — direct reuse.
          resolvedSessionId = tableOwnedSession.id;
          rawAssignedWaiterId = tableOwnedSession.assignedWaiterId;
        } else {
          // Requested table is free (no active session on it). Now check RULE 1 with FOR UPDATE:
          // does this phone already own an ACTIVE dine-in session elsewhere in
          // this restaurant? If so reuse it rather than fragmenting the phone's
          // orders across two open sessions.
          const [phoneOwnedSession] = await tx
            .select({
              id: tableSessions.id,
              tableNumber: tableSessions.tableNumber,
              assignedWaiterId: tableSessions.assignedWaiterId,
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
            // RULE 1: Reuse existing active session owned by this phone
            req.log.info(
              {
                sessionId: phoneOwnedSession.id,
                restaurantId,
                requestedTable: trimmedTableNumber,
                sessionTable: phoneOwnedSession.tableNumber,
                customerPhone: normalizedPhone,
                rule: "RULE_1_PHONE_SESSION_REUSE",
              },
              "[Session] Dine-in: reused phone-owned active session",
            );
            resolvedSessionId = phoneOwnedSession.id;
            rawAssignedWaiterId = phoneOwnedSession.assignedWaiterId;
          } else {
            // No session for this table and no session for this phone — create new.
            // RULE 2: Always persist customerPhone on the new session.
            const [newSession] = await tx
              .insert(tableSessions)
              .values({
                restaurantId,
                tableNumber: trimmedTableNumber,
                sessionType: "dine_in",
                customerPhone: normalizedPhone,
                status: "active",
                updatedAt: new Date(),
              })
              .returning({ id: tableSessions.id });
            req.log.info(
              {
                sessionId: newSession.id,
                restaurantId,
                tableNumber: trimmedTableNumber,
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
        // Reuse any ACTIVE session for this phone with FOR UPDATE.
        // RULE 5: Only 'active' sessions are reused — billed sessions are never reused.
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

      // Active Staff Check under transaction:
      // If the session has an assigned waiter, verify that waiter is still active and has role 'waiter'.
      // If active, order inherits assignedWaiterId. If inactive or unassigned, assignedWaiterId is null.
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
          tableId: tableId ?? null,
          tableNumber: tableNumber ?? null,
          sessionId: resolvedSessionId,
          assignedWaiterId: effectiveWaiterId,
          assignmentSource: "inherited",
          customerName,
          customerPhone: normalizedPhone,
          notes: notes ?? null,
          subtotal,
          tax,
          total,
          status: "ordered",
          paymentStatus: initialPaymentStatus,
          paymentMethod: paymentMethod ?? null,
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

      return {
        sessionId: resolvedSessionId,
        order: newOrder,
        createdItems: newCreatedItems,
      };
    });

    sessionId = txResult.sessionId;
    order = txResult.order;
    createdItems = txResult.createdItems;
  } catch (err) {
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

  // Mark table as occupied if tableId provided
  if (tableId) {
    await db.update(restaurantTables).set({ isOccupied: true }).where(eq(restaurantTables.id, tableId));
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

  emitOrderEvent(restaurantId, {
    id: order.id,
    customerName: order.customerName,
    tableNumber: order.tableNumber,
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
  const parsedTableId = /^\d+$/.test(rawTableId) ? parseInt(rawTableId, 10) : null;

  // ── RULE 4 (read-only): Bill lock — phone has an unpaid bill ──────────────
  if (rawPhone) {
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
        .where(
          and(
            eq(sessionBills.restaurantId, restaurantId),
            eq(sessionBills.customerPhone, normalizedPhone),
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

router.get("/menu/customer/orders/segmented", getCustomerOrdersSegmented);
router.get("/menu/customer/orders", getCustomerOrders);
router.get("/menu/:restaurantId", getPublicMenu);
router.get("/menu/:restaurantId/session-status", getSessionStatus);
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
