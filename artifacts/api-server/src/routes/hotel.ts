import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import {
  db,
  hotelAmenityRequests,
  hotelComplimentaryAmenities,
  hotelFloors,
  hotelRooms,
  hotelStayActivityLogs,
  hotelStayInvitations,
  hotelStaySessions,
  orders,
  restaurants,
  restaurantStaff,
  restaurantTables,
  sessionBills,
  tableSessions,
} from "@workspace/db";
import { requireOwner } from "../middlewares/auth";
import { maskPhone, normalizePhone } from "../lib/profilePinCrypto";
import { respondSecurityContention } from "../lib/securityTx";
import {
  createOrResendActivationInvite,
  invalidateStayPinOnCheckoutTx,
  notifyChatStayEventNonBlocking,
  PIN_PENDING_RESET_STATUSES,
  revokeOpenInvitesOnRoomReassignTx,
  revokePinFromDashboard,
  revokeStayInvitation,
  sendPinResetLinkFromDashboard,
} from "../lib/hotelGuestPinService";
import {
  buildStayCheckoutSummary,
  buildStayOrdersDetail,
  confirmHotelCheckoutSettlement,
  getHotelRevenueAnalytics,
  getStaySettlementSummaries,
  listStaySettlements,
  normalizeFloorNameValue,
  normalizeRoomNumberValue,
  recordHotelStayLog,
  type BusinessType,
  type ConfirmHotelCheckoutPaymentStatus,
  type HotelOrderHandlingMode,
} from "../lib/hotelService";

const router = Router();

function getCommonMenuUrl(slug: string): string {
  const cleanSlug = encodeURIComponent(slug.toLowerCase());
  const menuBase = process.env.MENU_URL?.trim().replace(/\/$/, "");
  if (menuBase) {
    return `${menuBase}/hotel/${cleanSlug}`;
  }
  if (process.env.REPLIT_DEV_DOMAIN?.trim()) {
    return `https://${process.env.REPLIT_DEV_DOMAIN.trim()}/menu/hotel/${cleanSlug}`;
  }
  return `https://menu.bitebend.in/hotel/${cleanSlug}`;
}

function getPgCode(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur && typeof cur === "object"; i++) {
    const rec = cur as { code?: unknown; cause?: unknown; originalError?: unknown };
    if (typeof rec.code === "string" && rec.code.length > 0) return rec.code;
    cur = rec.cause ?? rec.originalError;
  }
  return undefined;
}

const requireHotelBusiness: RequestHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const user = req.user;
  if (!user?.restaurantId) {
    res.status(404).json({ error: "No property found for this account" });
    return;
  }

  const [rest] = await db
    .select({ id: restaurants.id, businessType: restaurants.businessType })
    .from(restaurants)
    .where(eq(restaurants.id, user.restaurantId))
    .limit(1);

  if (!rest) {
    res.status(404).json({ error: "Property not found" });
    return;
  }

  if (rest.businessType !== "hotel") {
    res.status(403).json({
      error: "Hotel features are restricted to hotel properties.",
      code: "HOTEL_MODE_REQUIRED",
    });
    return;
  }

  next();
};

// ── GET /api/owner/hotel/overview ─────────────────────────────────────────────
router.get("/owner/hotel/overview", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found for this account" });
    return;
  }

  const [rest] = await db
    .select({
      id: restaurants.id,
      name: restaurants.name,
      slug: restaurants.slug,
      businessType: restaurants.businessType,
      hotelOrderHandlingMode: restaurants.hotelOrderHandlingMode,
    })
    .from(restaurants)
    .where(eq(restaurants.id, user.restaurantId))
    .limit(1);

  if (!rest) {
    res.status(404).json({ error: "Property not found" });
    return;
  }

  const [floorRows, roomRows, activeStayRows, checkedOutStayRows] = await Promise.all([
    db
      .select()
      .from(hotelFloors)
      .where(eq(hotelFloors.restaurantId, user.restaurantId))
      .orderBy(asc(hotelFloors.floorNumber), asc(hotelFloors.name)),
    db
      .select()
      .from(hotelRooms)
      .where(eq(hotelRooms.restaurantId, user.restaurantId))
      .orderBy(asc(hotelRooms.floorId), asc(hotelRooms.roomNumber)),
    db
      .select()
      .from(hotelStaySessions)
      .where(
        and(
          eq(hotelStaySessions.restaurantId, user.restaurantId),
          eq(hotelStaySessions.status, "active"),
        ),
      )
      .orderBy(desc(hotelStaySessions.checkedInAt)),
    db
      .select()
      .from(hotelStaySessions)
      .where(
        and(
          eq(hotelStaySessions.restaurantId, user.restaurantId),
          eq(hotelStaySessions.status, "checked_out"),
        ),
      )
      .orderBy(desc(hotelStaySessions.checkedOutAt))
      .limit(25),
  ]);

  const allStayIds = [
    ...activeStayRows.map((s) => s.id),
    ...checkedOutStayRows.map((s) => s.id),
  ];
  const summaries = await getStaySettlementSummaries(user.restaurantId, allStayIds);

  const floorById = new Map(floorRows.map((f) => [f.id, f]));
  const activeStayByRoom = new Map(activeStayRows.map((s) => [s.roomId, s]));

  const formattedRooms = roomRows.map((r) => {
    const activeStay = activeStayByRoom.get(r.id) ?? null;
    const summary = activeStay ? summaries.get(activeStay.id) ?? null : null;
    return {
      id: r.id,
      floorId: r.floorId,
      floorName: floorById.get(r.floorId)?.name ?? null,
      roomNumber: r.roomNumber,
      roomType: r.roomType ?? null,
      isActive: r.isActive,
      isOccupied: Boolean(activeStay),
      activeStay: activeStay
        ? {
            id: activeStay.id,
            guestName: activeStay.guestName ?? null,
            customerPhone: activeStay.customerPhone,
            roomPhoneLock: activeStay.roomPhoneLock,
            status: activeStay.status,
            checkedInAt: activeStay.checkedInAt.toISOString(),
            summary,
          }
        : null,
      createdAt: r.createdAt.toISOString(),
    };
  });

  const formatStay = (s: typeof activeStayRows[0]) => ({
    id: s.id,
    roomId: s.roomId,
    floorId: s.floorId,
    roomNumber: s.roomNumberSnapshot,
    floorName: s.floorNameSnapshot,
    guestName: s.guestName ?? null,
    customerPhone: s.customerPhone,
    roomPhoneLock: s.roomPhoneLock,
    status: s.status,
    notes: s.notes ?? null,
    checkedInAt: s.checkedInAt.toISOString(),
    checkedOutAt: s.checkedOutAt?.toISOString() ?? null,
    summary: summaries.get(s.id) ?? null,
  });

  res.json({
    businessType: rest.businessType,
    hotelOrderHandlingMode: rest.hotelOrderHandlingMode,
    commonQrUrl: getCommonMenuUrl(rest.slug),
    floors: floorRows.map((f) => ({
      id: f.id,
      name: f.name,
      floorNumber: f.floorNumber,
      isActive: f.isActive,
      roomCount: roomRows.filter((r) => r.floorId === f.id).length,
      createdAt: f.createdAt.toISOString(),
    })),
    rooms: formattedRooms,
    activeStays: activeStayRows.map(formatStay),
    checkedOutStays: checkedOutStayRows.map(formatStay),
  });
});

// ── PATCH /api/owner/hotel/settings ───────────────────────────────────────────
router.patch("/owner/hotel/settings", requireOwner, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found for this account" });
    return;
  }

  const { businessType, hotelOrderHandlingMode } = req.body as {
    businessType?: unknown;
    hotelOrderHandlingMode?: unknown;
  };

  const updates: Partial<{
    businessType: BusinessType;
    hotelOrderHandlingMode: HotelOrderHandlingMode;
  }> = {};

  if (businessType !== undefined) {
    if (businessType !== "restaurant" && businessType !== "hotel") {
      res.status(400).json({ error: "businessType must be 'restaurant' or 'hotel'" });
      return;
    }
    updates.businessType = businessType;
  }

  if (hotelOrderHandlingMode !== undefined) {
    if (hotelOrderHandlingMode !== "combined" && hotelOrderHandlingMode !== "separate") {
      res.status(400).json({ error: "hotelOrderHandlingMode must be 'combined' or 'separate'" });
      return;
    }
    updates.hotelOrderHandlingMode = hotelOrderHandlingMode;
  }

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "No valid hotel settings supplied" });
    return;
  }

  const outcome = await db.transaction(async (tx) => {
    // Lock parent property row first (consistent with check-in) so downgrade and
    // concurrent guest check-ins serialize cleanly on the same restaurant row.
    const [rest] = await tx
      .select({ id: restaurants.id })
      .from(restaurants)
      .where(eq(restaurants.id, user.restaurantId!))
      .limit(1)
      .for("update");

    if (!rest) {
      return { ok: false as const, status: 404, error: "Property not found" };
    }

    if (updates.businessType === "restaurant") {
      const [activeStay] = await tx
        .select({ id: hotelStaySessions.id })
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.restaurantId, user.restaurantId!),
            eq(hotelStaySessions.status, "active"),
          ),
        )
        .limit(1);
      if (activeStay) {
        return {
          ok: false as const,
          status: 409,
          code: "ACTIVE_HOTEL_STAYS_EXIST",
          error: "Please check out all active hotel stays before switching business type to restaurant.",
        };
      }
    }

    const [updated] = await tx
      .update(restaurants)
      .set(updates)
      .where(eq(restaurants.id, user.restaurantId!))
      .returning({
        businessType: restaurants.businessType,
        hotelOrderHandlingMode: restaurants.hotelOrderHandlingMode,
      });

    if (!updated) {
      return { ok: false as const, status: 404, error: "Property not found" };
    }

    return { ok: true as const, data: updated };
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({
      error: outcome.error,
      ...("code" in outcome && outcome.code ? { code: outcome.code } : {}),
    });
    return;
  }

  res.json(outcome.data);
});

// ── Floors CRUD ───────────────────────────────────────────────────────────────
router.post("/owner/hotel/floors", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }

  const name = normalizeFloorNameValue((req.body as any)?.name);
  const floorNumberRaw = (req.body as any)?.floorNumber;
  const floorNumber =
    floorNumberRaw !== undefined && floorNumberRaw !== null && Number.isInteger(Number(floorNumberRaw))
      ? Number(floorNumberRaw)
      : 0;
  const isActive = (req.body as any)?.isActive !== false;

  if (!name || name.length > 60) {
    res.status(400).json({ error: "Floor name is required (max 60 characters)." });
    return;
  }

  try {
    const [created] = await db
      .insert(hotelFloors)
      .values({
        restaurantId: user.restaurantId,
        name,
        floorNumber,
        isActive,
      })
      .returning();

    res.status(201).json(created);
  } catch (err) {
    if (getPgCode(err) === "23505") {
      res.status(409).json({ error: `Floor "${name}" already exists.`, code: "FLOOR_NAME_EXISTS" });
      return;
    }
    throw err;
  }
});

router.patch("/owner/hotel/floors/:floorId", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const floorId = parseInt(String(req.params.floorId));
  if (isNaN(floorId)) {
    res.status(400).json({ error: "Invalid floor ID" });
    return;
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if ((req.body as any)?.name !== undefined) {
    const name = normalizeFloorNameValue((req.body as any).name);
    if (!name || name.length > 60) {
      res.status(400).json({ error: "Floor name must be 1–60 characters." });
      return;
    }
    updates.name = name;
  }
  if ((req.body as any)?.floorNumber !== undefined) {
    const num = Number((req.body as any).floorNumber);
    if (!Number.isInteger(num)) {
      res.status(400).json({ error: "floorNumber must be an integer." });
      return;
    }
    updates.floorNumber = num;
  }
  if ((req.body as any)?.isActive !== undefined) {
    updates.isActive = Boolean((req.body as any).isActive);
  }

  try {
    const outcome = await db.transaction(async (tx) => {
      const [existingFloor] = await tx
        .select({ id: hotelFloors.id })
        .from(hotelFloors)
        .where(and(eq(hotelFloors.id, floorId), eq(hotelFloors.restaurantId, user.restaurantId!)))
        .limit(1)
        .for("update");

      if (!existingFloor) {
        return { ok: false as const, status: 404, error: "Floor not found" };
      }

      if (updates.isActive === false) {
        const [activeStay] = await tx
          .select({ id: hotelStaySessions.id })
          .from(hotelStaySessions)
          .innerJoin(hotelRooms, eq(hotelRooms.id, hotelStaySessions.roomId))
          .where(
            and(
              eq(hotelStaySessions.restaurantId, user.restaurantId!),
              eq(hotelStaySessions.status, "active"),
              or(eq(hotelRooms.floorId, floorId), eq(hotelStaySessions.floorId, floorId)),
            ),
          )
          .limit(1);

        if (activeStay) {
          return {
            ok: false as const,
            status: 409,
            code: "FLOOR_HAS_ACTIVE_STAYS",
            error: "Cannot deactivate a floor that has rooms with active checked-in guest stays.",
          };
        }
      }

      const [updated] = await tx
        .update(hotelFloors)
        .set(updates)
        .where(and(eq(hotelFloors.id, floorId), eq(hotelFloors.restaurantId, user.restaurantId!)))
        .returning();

      if (!updated) {
        return { ok: false as const, status: 404, error: "Floor not found" };
      }

      if (typeof updates.name === "string") {
        await tx
          .update(hotelStaySessions)
          .set({ floorNameSnapshot: updates.name, updatedAt: new Date() })
          .where(
            and(
              eq(hotelStaySessions.restaurantId, user.restaurantId!),
              eq(hotelStaySessions.floorId, floorId),
              eq(hotelStaySessions.status, "active"),
            ),
          );
      }

      return { ok: true as const, updated };
    });

    if (!outcome.ok) {
      res.status(outcome.status).json({
        error: outcome.error,
        ...("code" in outcome && outcome.code ? { code: outcome.code } : {}),
      });
      return;
    }

    res.json(outcome.updated);
  } catch (err) {
    if (getPgCode(err) === "23505") {
      res.status(409).json({ error: "A floor with this name already exists.", code: "FLOOR_NAME_EXISTS" });
      return;
    }
    throw err;
  }
});

router.delete("/owner/hotel/floors/:floorId", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const floorId = parseInt(String(req.params.floorId));
  if (isNaN(floorId)) {
    res.status(400).json({ error: "Invalid floor ID" });
    return;
  }

  const [existingRoom] = await db
    .select({ id: hotelRooms.id })
    .from(hotelRooms)
    .where(and(eq(hotelRooms.floorId, floorId), eq(hotelRooms.restaurantId, user.restaurantId)))
    .limit(1);

  if (existingRoom) {
    res.status(409).json({
      error: "Remove or move all rooms on this floor before deleting it.",
      code: "FLOOR_HAS_ROOMS",
    });
    return;
  }

  const [deleted] = await db
    .delete(hotelFloors)
    .where(and(eq(hotelFloors.id, floorId), eq(hotelFloors.restaurantId, user.restaurantId)))
    .returning();

  if (!deleted) {
    res.status(404).json({ error: "Floor not found" });
    return;
  }

  res.json({ ok: true, id: deleted.id });
});

// ── Rooms CRUD (ZERO room-specific QR URLs or tokens) ─────────────────────────
router.post("/owner/hotel/rooms", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }

  const floorId = parseInt(String((req.body as any)?.floorId));
  const roomNumber = normalizeRoomNumberValue((req.body as any)?.roomNumber);
  const roomType = typeof (req.body as any)?.roomType === "string" ? (req.body as any).roomType.trim() || null : null;
  const isActive = (req.body as any)?.isActive !== false;

  if (isNaN(floorId)) {
    res.status(400).json({ error: "Valid floorId is required." });
    return;
  }
  if (!roomNumber || roomNumber.length > 30) {
    res.status(400).json({ error: "Room number is required (max 30 characters)." });
    return;
  }

  const [floor] = await db
    .select({ id: hotelFloors.id, name: hotelFloors.name })
    .from(hotelFloors)
    .where(and(eq(hotelFloors.id, floorId), eq(hotelFloors.restaurantId, user.restaurantId)))
    .limit(1);

  if (!floor) {
    res.status(404).json({ error: "Selected floor does not belong to this hotel." });
    return;
  }

  try {
    const [created] = await db
      .insert(hotelRooms)
      .values({
        restaurantId: user.restaurantId,
        floorId,
        roomNumber,
        roomType,
        isActive,
      })
      .returning();

    res.status(201).json({
      id: created.id,
      floorId: created.floorId,
      floorName: floor.name,
      roomNumber: created.roomNumber,
      roomType: created.roomType,
      isActive: created.isActive,
      createdAt: created.createdAt.toISOString(),
    });
  } catch (err) {
    if (getPgCode(err) === "23505") {
      res.status(409).json({
        error: `Room "${roomNumber}" already exists in this hotel.`,
        code: "ROOM_NUMBER_EXISTS",
      });
      return;
    }
    throw err;
  }
});

router.patch("/owner/hotel/rooms/:roomId", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const roomId = parseInt(String(req.params.roomId));
  if (isNaN(roomId)) {
    res.status(400).json({ error: "Invalid room ID" });
    return;
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  let targetFloorName: string | null = null;

  if ((req.body as any)?.floorId !== undefined) {
    const nextFloorId = parseInt(String((req.body as any).floorId));
    if (isNaN(nextFloorId)) {
      res.status(400).json({ error: "Invalid floorId" });
      return;
    }
    const [floor] = await db
      .select({ id: hotelFloors.id, name: hotelFloors.name })
      .from(hotelFloors)
      .where(and(eq(hotelFloors.id, nextFloorId), eq(hotelFloors.restaurantId, user.restaurantId)))
      .limit(1);
    if (!floor) {
      res.status(404).json({ error: "Selected floor does not belong to this hotel." });
      return;
    }
    updates.floorId = nextFloorId;
    targetFloorName = floor.name;
  }

  if ((req.body as any)?.roomNumber !== undefined) {
    const roomNumber = normalizeRoomNumberValue((req.body as any).roomNumber);
    if (!roomNumber || roomNumber.length > 30) {
      res.status(400).json({ error: "Room number must be 1–30 characters." });
      return;
    }
    updates.roomNumber = roomNumber;
  }

  if ((req.body as any)?.roomType !== undefined) {
    updates.roomType =
      typeof (req.body as any).roomType === "string"
        ? (req.body as any).roomType.trim() || null
        : null;
  }

  if ((req.body as any)?.isActive !== undefined) {
    const nextActive = Boolean((req.body as any).isActive);
    if (!nextActive) {
      const [activeStay] = await db
        .select({ id: hotelStaySessions.id })
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.restaurantId, user.restaurantId),
            eq(hotelStaySessions.roomId, roomId),
            eq(hotelStaySessions.status, "active"),
          ),
        )
        .limit(1);
      if (activeStay) {
        res.status(409).json({
          error: "Cannot deactivate a room with an active checked-in guest stay.",
          code: "ROOM_HAS_ACTIVE_STAY",
        });
        return;
      }
    }
    updates.isActive = nextActive;
  }

  try {
    const [updated] = await db
      .update(hotelRooms)
      .set(updates)
      .where(and(eq(hotelRooms.id, roomId), eq(hotelRooms.restaurantId, user.restaurantId)))
      .returning();

    if (!updated) {
      res.status(404).json({ error: "Room not found" });
      return;
    }

    if (typeof updates.roomNumber === "string" || typeof updates.floorId === "number") {
      const stayPatch: Record<string, unknown> = { updatedAt: new Date() };
      if (typeof updates.roomNumber === "string") stayPatch.roomNumberSnapshot = updates.roomNumber;
      if (typeof updates.floorId === "number") stayPatch.floorId = updates.floorId;
      if (targetFloorName) stayPatch.floorNameSnapshot = targetFloorName;

      await db
        .update(hotelStaySessions)
        .set(stayPatch)
        .where(
          and(
            eq(hotelStaySessions.restaurantId, user.restaurantId),
            eq(hotelStaySessions.roomId, roomId),
            eq(hotelStaySessions.status, "active"),
          ),
        );
    }

    res.json(updated);
  } catch (err) {
    if (getPgCode(err) === "23505") {
      res.status(409).json({ error: "Room number already exists in this hotel.", code: "ROOM_NUMBER_EXISTS" });
      return;
    }
    throw err;
  }
});

router.delete("/owner/hotel/rooms/:roomId", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const roomId = parseInt(String(req.params.roomId));
  if (isNaN(roomId)) {
    res.status(400).json({ error: "Invalid room ID" });
    return;
  }

  const [anyStay] = await db
    .select({ id: hotelStaySessions.id, status: hotelStaySessions.status })
    .from(hotelStaySessions)
    .where(and(eq(hotelStaySessions.roomId, roomId), eq(hotelStaySessions.restaurantId, user.restaurantId)))
    .limit(1);

  if (anyStay) {
    res.status(409).json({
      error:
        anyStay.status === "active"
          ? "Cannot delete a room with an active guest stay."
          : "Cannot delete a room with stay history. Mark it inactive instead.",
      code: "ROOM_IN_USE",
    });
    return;
  }

  const [deleted] = await db
    .delete(hotelRooms)
    .where(and(eq(hotelRooms.id, roomId), eq(hotelRooms.restaurantId, user.restaurantId)))
    .returning();

  if (!deleted) {
    res.status(404).json({ error: "Room not found" });
    return;
  }

  res.json({ ok: true, id: deleted.id });
});

// ── Stays: Active Room Sessions, History, Detail, Check-in, PIN Lifecycle ──────
async function buildHotelStaysListing(params: {
  restaurantId: number;
  statusFilter: "active" | "checked_out" | "all";
  floorId?: number;
  roomId?: number;
  paymentStatus?: string;
  pinStatus?: string;
  q?: string;
  maskPrimaryPhone: boolean;
}) {
  const stayRows = await db
    .select()
    .from(hotelStaySessions)
    .where(
      and(
        eq(hotelStaySessions.restaurantId, params.restaurantId),
        params.statusFilter !== "all"
          ? eq(hotelStaySessions.status, params.statusFilter)
          : undefined,
        params.floorId && Number.isInteger(params.floorId)
          ? eq(hotelStaySessions.floorId, params.floorId)
          : undefined,
        params.roomId && Number.isInteger(params.roomId)
          ? eq(hotelStaySessions.roomId, params.roomId)
          : undefined,
      ),
    )
    .orderBy(desc(hotelStaySessions.checkedInAt), desc(hotelStaySessions.id));

  const stayIds = stayRows.map((s) => s.id);
  const [summaries, inviteRows] = await Promise.all([
    getStaySettlementSummaries(params.restaurantId, stayIds),
    stayIds.length > 0
      ? db
          .select({
            id: hotelStayInvitations.id,
            staySessionId: hotelStayInvitations.staySessionId,
            invitationType: hotelStayInvitations.invitationType,
            status: hotelStayInvitations.status,
            deliveryChannel: hotelStayInvitations.deliveryChannel,
            expiresAt: hotelStayInvitations.expiresAt,
            consumedAt: hotelStayInvitations.consumedAt,
            revokedAt: hotelStayInvitations.revokedAt,
            createdAt: hotelStayInvitations.createdAt,
          })
          .from(hotelStayInvitations)
          .where(inArray(hotelStayInvitations.staySessionId, stayIds))
          .orderBy(desc(hotelStayInvitations.createdAt), desc(hotelStayInvitations.id))
      : Promise.resolve([]),
  ]);

  const invitesByStay = new Map<
    number,
    {
      activation: (typeof inviteRows)[number] | null;
      reset: (typeof inviteRows)[number] | null;
    }
  >();

  for (const inv of inviteRows) {
    const entry = invitesByStay.get(inv.staySessionId) ?? { activation: null, reset: null };
    if (inv.invitationType === "activation" && !entry.activation) {
      entry.activation = inv;
    } else if (inv.invitationType === "reset" && !entry.reset) {
      entry.reset = inv;
    }
    invitesByStay.set(inv.staySessionId, entry);
  }

  let results = stayRows.map((s) => {
    const invEntry = invitesByStay.get(s.id);
    const mapInvite = (inv: (typeof inviteRows)[number] | null | undefined) =>
      inv
        ? {
            id: inv.id,
            status: inv.status,
            deliveryChannel: inv.deliveryChannel,
            expiresAt: inv.expiresAt.toISOString(),
            consumedAt: inv.consumedAt?.toISOString() ?? null,
            revokedAt: inv.revokedAt?.toISOString() ?? null,
            createdAt: inv.createdAt.toISOString(),
          }
        : null;

    const masked = maskPhone(s.customerPhone);
    return {
      id: s.id,
      roomId: s.roomId,
      floorId: s.floorId,
      roomNumber: s.roomNumberSnapshot,
      floorName: s.floorNameSnapshot,
      guestName: s.guestName ?? null,
      customerPhone: params.maskPrimaryPhone ? masked : s.customerPhone,
      customerPhoneMasked: masked,
      _rawPhoneSearch: s.customerPhone,
      roomPhoneLock: s.roomPhoneLock,
      status: s.status,
      pinStatus: s.pinStatus,
      pinVersion: s.pinVersion,
      messagingLinked: Boolean(s.linkedChatAccountId),
      pinSetAt: s.pinSetAt?.toISOString() ?? null,
      pinLinkedAt: s.pinLinkedAt?.toISOString() ?? null,
      pinResetRequestedAt: s.pinResetRequestedAt?.toISOString() ?? null,
      pinResetCompletedAt: s.pinResetCompletedAt?.toISOString() ?? null,
      lastPinActionAt: s.lastPinActionAt?.toISOString() ?? null,
      latestActivationInvite: mapInvite(invEntry?.activation),
      latestResetInvite: mapInvite(invEntry?.reset),
      notes: s.notes ?? null,
      checkedInAt: s.checkedInAt.toISOString(),
      checkedOutAt: s.checkedOutAt?.toISOString() ?? null,
      summary: summaries.get(s.id) ?? null,
    };
  });

  // Compute global active summary counts when viewing active sessions
  const activeOnlyForCounts =
    params.statusFilter === "active"
      ? results
      : null;

  const summaryCounts = activeOnlyForCounts
    ? {
        totalActive: activeOnlyForCounts.length,
        pinLinkedCount: activeOnlyForCounts.filter((r) => r.pinStatus === "linked").length,
        invitationPendingCount: activeOnlyForCounts.filter((r) => r.pinStatus === "invitation_pending").length,
        resetPendingCount: activeOnlyForCounts.filter((r) => PIN_PENDING_RESET_STATUSES.has(r.pinStatus)).length,
        unsettledStaysCount: activeOnlyForCounts.filter(
          (r) => (r.summary?.pendingTotal ?? 0) > 0 || (r.summary?.openFoodSessionsCount ?? 0) > 0,
        ).length,
      }
    : undefined;

  if (params.paymentStatus === "paid") {
    results = results.filter((r) => (r.summary?.paidTotal ?? 0) > 0 && (r.summary?.pendingTotal ?? 0) === 0);
  } else if (params.paymentStatus === "pending") {
    results = results.filter((r) => (r.summary?.pendingTotal ?? 0) > 0 || (r.summary?.openFoodSessionsCount ?? 0) > 0);
  }

  if (params.pinStatus && params.pinStatus !== "all") {
    if (params.pinStatus === "reset_any") {
      results = results.filter((r) => PIN_PENDING_RESET_STATUSES.has(r.pinStatus));
    } else {
      results = results.filter((r) => r.pinStatus === params.pinStatus);
    }
  }

  const trimmedQ = params.q?.trim().toLowerCase();
  if (trimmedQ) {
    const qDigits = trimmedQ.replace(/\D/g, "");
    results = results.filter((r) => {
      const roomMatch = r.roomNumber.toLowerCase().includes(trimmedQ);
      const floorMatch = r.floorName.toLowerCase().includes(trimmedQ);
      const nameMatch = (r.guestName ?? "").toLowerCase().includes(trimmedQ);
      const phoneMatch = qDigits.length >= 2 && r._rawPhoneSearch.replace(/\D/g, "").includes(qDigits);
      return roomMatch || floorMatch || nameMatch || phoneMatch;
    });
  }

  // Never serialize internal search phone copy
  const cleaned = results.map(({ _rawPhoneSearch: _unused, ...item }) => item);

  return { items: cleaned, summaryCounts };
}

router.get("/owner/hotel/stays", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.json(req.query.paginated === "true" ? { items: [], page: 1, pageSize: 20, totalCount: 0, totalPages: 1 } : []);
    return;
  }

  const { status, floorId, roomId, paymentStatus, pinStatus, q, paginated, page, pageSize } =
    req.query as Record<string, string | undefined>;

  const statusFilter: "active" | "checked_out" | "all" =
    status === "all" || status === "checked_out" ? status : "active";

  const isPaginated = paginated === "true";

  const { items, summaryCounts } = await buildHotelStaysListing({
    restaurantId: user.restaurantId,
    statusFilter,
    floorId: floorId && !isNaN(parseInt(floorId)) ? parseInt(floorId) : undefined,
    roomId: roomId && !isNaN(parseInt(roomId)) ? parseInt(roomId) : undefined,
    paymentStatus,
    pinStatus,
    q,
    maskPrimaryPhone: isPaginated,
  });

  if (!isPaginated) {
    res.json(items);
    return;
  }

  const pageNum = Math.max(1, parseInt(page ?? "1") || 1);
  const sizeNum = Math.min(100, Math.max(1, parseInt(pageSize ?? "20") || 20));
  const totalCount = items.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / sizeNum));
  const safePage = Math.min(pageNum, totalPages);
  const offset = (safePage - 1) * sizeNum;

  res.json({
    items: items.slice(offset, offset + sizeNum),
    page: safePage,
    pageSize: sizeNum,
    totalCount,
    totalPages,
    ...(summaryCounts ? { summaryCounts } : {}),
  });
});

router.get("/owner/hotel/active-sessions", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.json({ items: [], page: 1, pageSize: 20, totalCount: 0, totalPages: 1 });
    return;
  }
  const { floorId, roomId, paymentStatus, pinStatus, q, page, pageSize } =
    req.query as Record<string, string | undefined>;

  const { items, summaryCounts } = await buildHotelStaysListing({
    restaurantId: user.restaurantId,
    statusFilter: "active",
    floorId: floorId && !isNaN(parseInt(floorId)) ? parseInt(floorId) : undefined,
    roomId: roomId && !isNaN(parseInt(roomId)) ? parseInt(roomId) : undefined,
    paymentStatus,
    pinStatus,
    q,
    maskPrimaryPhone: true,
  });

  const pageNum = Math.max(1, parseInt(page ?? "1") || 1);
  const sizeNum = Math.min(100, Math.max(1, parseInt(pageSize ?? "20") || 20));
  const totalCount = items.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / sizeNum));
  const safePage = Math.min(pageNum, totalPages);
  const offset = (safePage - 1) * sizeNum;

  res.json({
    items: items.slice(offset, offset + sizeNum),
    page: safePage,
    pageSize: sizeNum,
    totalCount,
    totalPages,
    summaryCounts,
  });
});

router.get("/owner/hotel/stays/history", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.json({ items: [], page: 1, pageSize: 20, totalCount: 0, totalPages: 1 });
    return;
  }
  const { floorId, roomId, paymentStatus, pinStatus, q, page, pageSize } =
    req.query as Record<string, string | undefined>;

  const { items } = await buildHotelStaysListing({
    restaurantId: user.restaurantId,
    statusFilter: "checked_out",
    floorId: floorId && !isNaN(parseInt(floorId)) ? parseInt(floorId) : undefined,
    roomId: roomId && !isNaN(parseInt(roomId)) ? parseInt(roomId) : undefined,
    paymentStatus,
    pinStatus,
    q,
    maskPrimaryPhone: true,
  });

  const pageNum = Math.max(1, parseInt(page ?? "1") || 1);
  const sizeNum = Math.min(100, Math.max(1, parseInt(pageSize ?? "20") || 20));
  const totalCount = items.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / sizeNum));
  const safePage = Math.min(pageNum, totalPages);
  const offset = (safePage - 1) * sizeNum;

  res.json({
    items: items.slice(offset, offset + sizeNum),
    page: safePage,
    pageSize: sizeNum,
    totalCount,
    totalPages,
  });
});

router.get("/owner/hotel/stays/:stayId", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }

  const [stay] = await db
    .select()
    .from(hotelStaySessions)
    .where(and(eq(hotelStaySessions.id, stayId), eq(hotelStaySessions.restaurantId, user.restaurantId)))
    .limit(1);

  if (!stay) {
    res.status(404).json({ error: "Stay not found" });
    return;
  }

  const [summaries, detailOrders, logs, linkedSessions, invites] = await Promise.all([
    getStaySettlementSummaries(user.restaurantId, [stayId]),
    buildStayOrdersDetail(user.restaurantId, stayId),
    db
      .select()
      .from(hotelStayActivityLogs)
      .where(
        and(
          eq(hotelStayActivityLogs.restaurantId, user.restaurantId),
          eq(hotelStayActivityLogs.staySessionId, stayId),
        ),
      )
      .orderBy(desc(hotelStayActivityLogs.createdAt)),
    db
      .select()
      .from(tableSessions)
      .where(
        and(
          eq(tableSessions.restaurantId, user.restaurantId),
          eq(tableSessions.hotelStaySessionId, stayId),
        ),
      )
      .orderBy(desc(tableSessions.createdAt)),
    db
      .select({
        id: hotelStayInvitations.id,
        invitationType: hotelStayInvitations.invitationType,
        status: hotelStayInvitations.status,
        deliveryChannel: hotelStayInvitations.deliveryChannel,
        expiresAt: hotelStayInvitations.expiresAt,
        consumedAt: hotelStayInvitations.consumedAt,
        revokedAt: hotelStayInvitations.revokedAt,
        createdAt: hotelStayInvitations.createdAt,
      })
      .from(hotelStayInvitations)
      .where(eq(hotelStayInvitations.staySessionId, stayId))
      .orderBy(desc(hotelStayInvitations.createdAt)),
  ]);

  res.json({
    stay: {
      id: stay.id,
      roomId: stay.roomId,
      floorId: stay.floorId,
      roomNumber: stay.roomNumberSnapshot,
      floorName: stay.floorNameSnapshot,
      guestName: stay.guestName ?? null,
      customerPhone: stay.customerPhone,
      customerPhoneMasked: maskPhone(stay.customerPhone),
      roomPhoneLock: stay.roomPhoneLock,
      status: stay.status,
      pinStatus: stay.pinStatus,
      pinVersion: stay.pinVersion,
      messagingLinked: Boolean(stay.linkedChatAccountId),
      pinSetAt: stay.pinSetAt?.toISOString() ?? null,
      pinLinkedAt: stay.pinLinkedAt?.toISOString() ?? null,
      pinResetRequestedAt: stay.pinResetRequestedAt?.toISOString() ?? null,
      pinResetCompletedAt: stay.pinResetCompletedAt?.toISOString() ?? null,
      lastPinActionAt: stay.lastPinActionAt?.toISOString() ?? null,
      notes: stay.notes ?? null,
      checkedInAt: stay.checkedInAt.toISOString(),
      checkedOutAt: stay.checkedOutAt?.toISOString() ?? null,
    },
    invitations: invites.map((inv) => ({
      ...inv,
      expiresAt: inv.expiresAt.toISOString(),
      consumedAt: inv.consumedAt?.toISOString() ?? null,
      revokedAt: inv.revokedAt?.toISOString() ?? null,
      createdAt: inv.createdAt.toISOString(),
    })),
    summary: summaries.get(stayId) ?? null,
    orders: detailOrders,
    paidOrders: detailOrders.filter((o) => o.paymentStatus === "paid" && o.status !== "cancelled" && o.status !== "payment_failed"),
    pendingOrders: detailOrders.filter((o) => o.paymentStatus !== "paid" && o.status !== "cancelled" && o.status !== "payment_failed"),
    linkedSessions,
    logs,
  });
});

router.post("/owner/hotel/stays/check-in", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }

  const rawRoomId = (req.body as any)?.roomId;
  const rawPhone = (req.body as any)?.customerPhone;
  const guestName = typeof (req.body as any)?.guestName === "string" ? (req.body as any).guestName.trim() || null : null;
  const roomPhoneLock = (req.body as any)?.roomPhoneLock !== false;
  const notes = typeof (req.body as any)?.notes === "string" ? (req.body as any).notes.trim() || null : null;

  const roomId = parseInt(String(rawRoomId));
  if (isNaN(roomId)) {
    res.status(400).json({ error: "Valid roomId is required." });
    return;
  }

  const normalizedPhone = normalizePhone(typeof rawPhone === "string" ? rawPhone : "");
  if (!normalizedPhone) {
    res.status(400).json({ error: "Valid guest mobile number is required." });
    return;
  }

  try {
    const outcome = await db.transaction(async (tx) => {
      const [rest] = await tx
        .select({ id: restaurants.id, businessType: restaurants.businessType })
        .from(restaurants)
        .where(eq(restaurants.id, user.restaurantId!))
        .for("update");

      if (!rest || rest.businessType !== "hotel") {
        return {
          ok: false as const,
          status: 400,
          code: "NOT_A_HOTEL",
          error: "Enable Hotel business type before checking guests into rooms.",
        };
      }

      const [room] = await tx
        .select()
        .from(hotelRooms)
        .where(and(eq(hotelRooms.id, roomId), eq(hotelRooms.restaurantId, user.restaurantId!)))
        .for("update");

      if (!room) {
        return { ok: false as const, status: 404, code: "ROOM_NOT_FOUND", error: "Room not found." };
      }
      if (!room.isActive) {
        return { ok: false as const, status: 409, code: "ROOM_INACTIVE", error: "This room is marked inactive." };
      }

      const [existingStay] = await tx
        .select({ id: hotelStaySessions.id })
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.roomId, room.id),
            eq(hotelStaySessions.status, "active"),
          ),
        )
        .limit(1);

      if (existingStay) {
        return {
          ok: false as const,
          status: 409,
          code: "ROOM_ALREADY_OCCUPIED",
          error: `Room ${room.roomNumber} is already occupied by an active guest stay.`,
        };
      }

      const [floor] = await tx
        .select({ id: hotelFloors.id, name: hotelFloors.name })
        .from(hotelFloors)
        .where(eq(hotelFloors.id, room.floorId))
        .limit(1);

      const now = new Date();
      const [stay] = await tx
        .insert(hotelStaySessions)
        .values({
          restaurantId: user.restaurantId!,
          roomId: room.id,
          floorId: room.floorId,
          roomNumberSnapshot: room.roomNumber,
          floorNameSnapshot: floor?.name ?? "Floor",
          guestName,
          customerPhone: normalizedPhone,
          roomPhoneLock,
          status: "active",
          notes,
          checkedInBy: user.id,
          checkedInAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await recordHotelStayLog(tx, {
        restaurantId: user.restaurantId!,
        staySessionId: stay.id,
        roomId: room.id,
        action: "check_in",
        actorUserId: user.id,
        metadata: {
          roomNumber: room.roomNumber,
          floorName: floor?.name ?? "Floor",
          roomPhoneLock,
        },
      });

      return { ok: true as const, stay };
    });

    if (!outcome.ok) {
      res.status(outcome.status).json({ error: outcome.error, code: outcome.code });
      return;
    }

    res.status(201).json({
      id: outcome.stay.id,
      roomId: outcome.stay.roomId,
      floorId: outcome.stay.floorId,
      roomNumber: outcome.stay.roomNumberSnapshot,
      floorName: outcome.stay.floorNameSnapshot,
      guestName: outcome.stay.guestName ?? null,
      customerPhone: outcome.stay.customerPhone,
      customerPhoneMasked: maskPhone(outcome.stay.customerPhone),
      roomPhoneLock: outcome.stay.roomPhoneLock,
      status: outcome.stay.status,
      pinStatus: outcome.stay.pinStatus,
      messagingLinked: false,
      checkedInAt: outcome.stay.checkedInAt.toISOString(),
    });
  } catch (err) {
    if (getPgCode(err) === "23505") {
      res.status(409).json({
        error: "Room is already occupied by an active guest stay.",
        code: "ROOM_ALREADY_OCCUPIED",
      });
      return;
    }
    throw err;
  }
});

router.patch("/owner/hotel/stays/:stayId/lock", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }

  const roomPhoneLock = Boolean((req.body as any)?.roomPhoneLock);
  const now = new Date();

  const [updated] = await db.transaction(async (tx) => {
    const [stay] = await tx
      .select()
      .from(hotelStaySessions)
      .where(
        and(
          eq(hotelStaySessions.id, stayId),
          eq(hotelStaySessions.restaurantId, user.restaurantId!),
        ),
      )
      .for("update");

    if (!stay) return [null];
    if (stay.status !== "active") {
      throw Object.assign(new Error("Cannot change lock on a checked-out stay"), { status: 409, code: "STAY_CHECKED_OUT" });
    }

    const [row] = await tx
      .update(hotelStaySessions)
      .set({ roomPhoneLock, updatedAt: now })
      .where(eq(hotelStaySessions.id, stay.id))
      .returning();

    await recordHotelStayLog(tx, {
      restaurantId: user.restaurantId!,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: roomPhoneLock ? "room_phone_locked" : "room_phone_unlocked",
      actorUserId: user.id,
      metadata: { roomPhoneLock },
    });

    return [row];
  }).catch((err) => {
    if ((err as { status?: number }).status === 409) {
      res.status(409).json({ error: (err as Error).message, code: "STAY_CHECKED_OUT" });
      return [undefined];
    }
    throw err;
  });

  if (updated === undefined) return;
  if (!updated) {
    res.status(404).json({ error: "Stay not found" });
    return;
  }

  res.json({
    id: updated.id,
    roomPhoneLock: updated.roomPhoneLock,
    status: updated.status,
  });
});

router.patch("/owner/hotel/stays/:stayId/reassign-room", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  const targetRoomId = parseInt(String((req.body as any)?.targetRoomId));
  if (isNaN(stayId) || isNaN(targetRoomId)) {
    res.status(400).json({ error: "Valid stayId and targetRoomId are required." });
    return;
  }

  try {
    const outcome = await db.transaction(async (tx) => {
      const [stay] = await tx
        .select()
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.id, stayId),
            eq(hotelStaySessions.restaurantId, user.restaurantId!),
          ),
        )
        .for("update");

      if (!stay) return { ok: false as const, status: 404, code: "STAY_NOT_FOUND", error: "Stay not found." };
      if (stay.status !== "active") {
        return { ok: false as const, status: 409, code: "STAY_CHECKED_OUT", error: "Only active stays can be reassigned." };
      }
      if (stay.roomId === targetRoomId) {
        return { ok: true as const, stay };
      }

      // Deterministic lock order on room rows to prevent deadlocks
      const lockRoomIds = [stay.roomId, targetRoomId].sort((a, b) => a - b);
      const lockedRooms = await tx
        .select()
        .from(hotelRooms)
        .where(
          and(
            eq(hotelRooms.restaurantId, user.restaurantId!),
            inArray(hotelRooms.id, lockRoomIds),
          ),
        )
        .orderBy(asc(hotelRooms.id))
        .for("update");

      const targetRoom = lockedRooms.find((r) => r.id === targetRoomId);
      if (!targetRoom) {
        return { ok: false as const, status: 404, code: "TARGET_ROOM_NOT_FOUND", error: "Target room not found." };
      }
      if (!targetRoom.isActive) {
        return { ok: false as const, status: 409, code: "TARGET_ROOM_INACTIVE", error: "Target room is inactive." };
      }

      const [occupyingStay] = await tx
        .select({ id: hotelStaySessions.id })
        .from(hotelStaySessions)
        .where(
          and(
            eq(hotelStaySessions.roomId, targetRoomId),
            eq(hotelStaySessions.status, "active"),
          ),
        )
        .limit(1);

      if (occupyingStay) {
        return {
          ok: false as const,
          status: 409,
          code: "TARGET_ROOM_OCCUPIED",
          error: `Room ${targetRoom.roomNumber} is currently occupied.`,
        };
      }

      const [targetFloor] = await tx
        .select({ id: hotelFloors.id, name: hotelFloors.name })
        .from(hotelFloors)
        .where(eq(hotelFloors.id, targetRoom.floorId))
        .limit(1);

      const newFloorName = targetFloor?.name ?? "Floor";
      const now = new Date();
      const previousRoomNumber = stay.roomNumberSnapshot;

      const [updatedStay] = await tx
        .update(hotelStaySessions)
        .set({
          roomId: targetRoom.id,
          floorId: targetRoom.floorId,
          roomNumberSnapshot: targetRoom.roomNumber,
          floorNameSnapshot: newFloorName,
          updatedAt: now,
        })
        .where(eq(hotelStaySessions.id, stay.id))
        .returning();

      // Update open room_service food sessions & stay-linked orders cleanly
      await tx
        .update(tableSessions)
        .set({
          hotelRoomId: targetRoom.id,
          hotelFloorId: targetRoom.floorId,
          roomNumber: targetRoom.roomNumber,
          floorName: newFloorName,
          tableNumber: sql`CASE WHEN ${tableSessions.sessionType} = 'room_service' THEN ${`Room ${targetRoom.roomNumber}`} ELSE ${tableSessions.tableNumber} END`,
          updatedAt: now,
        })
        .where(
          and(
            eq(tableSessions.restaurantId, user.restaurantId!),
            eq(tableSessions.hotelStaySessionId, stay.id),
            ne(tableSessions.status, "closed"),
          ),
        );

      await tx
        .update(orders)
        .set({
          hotelRoomId: targetRoom.id,
          hotelFloorId: targetRoom.floorId,
          roomNumber: targetRoom.roomNumber,
          floorName: newFloorName,
          updatedAt: now,
        })
        .where(
          and(
            eq(orders.restaurantId, user.restaurantId!),
            eq(orders.hotelStaySessionId, stay.id),
          ),
        );

      await tx
        .update(hotelAmenityRequests)
        .set({
          roomId: targetRoom.id,
          floorId: targetRoom.floorId,
          roomNumberSnapshot: targetRoom.roomNumber,
          floorNameSnapshot: newFloorName,
        })
        .where(
          and(
            eq(hotelAmenityRequests.restaurantId, user.restaurantId!),
            eq(hotelAmenityRequests.hotelStaySessionId, stay.id),
            inArray(hotelAmenityRequests.status, ["pending", "processing"]),
          ),
        );

      await revokeOpenInvitesOnRoomReassignTx(tx, {
        staySessionId: stay.id,
        actorUserId: user.id,
      });

      const [restMeta] = await tx
        .select({ name: restaurants.name, slug: restaurants.slug })
        .from(restaurants)
        .where(eq(restaurants.id, user.restaurantId!))
        .limit(1);

      await recordHotelStayLog(tx, {
        restaurantId: user.restaurantId!,
        staySessionId: stay.id,
        roomId: targetRoom.id,
        action: "room_reassigned",
        actorUserId: user.id,
        metadata: {
          fromRoomId: stay.roomId,
          fromRoomNumber: previousRoomNumber,
          toRoomId: targetRoom.id,
          toRoomNumber: targetRoom.roomNumber,
          toFloorName: newFloorName,
        },
      });

      return {
        ok: true as const,
        stay: updatedStay,
        hotelName: restMeta?.name ?? "Hotel",
        hotelSlug: restMeta?.slug ?? null,
      };
    });

    if (!outcome.ok) {
      res.status(outcome.status).json({ error: outcome.error, code: outcome.code });
      return;
    }

    if ("hotelName" in outcome && outcome.stay.linkedChatAccountId) {
      void notifyChatStayEventNonBlocking({
        restaurantId: user.restaurantId!,
        staySessionId: outcome.stay.id,
        guestAccountId: outcome.stay.linkedChatAccountId,
        hotelName: outcome.hotelName ?? "Hotel",
        hotelSlug: outcome.hotelSlug ?? null,
        roomId: outcome.stay.roomId,
        roomNumber: outcome.stay.roomNumberSnapshot,
        floorName: outcome.stay.floorNameSnapshot,
        pinStatus: outcome.stay.pinStatus,
        pinVersion: outcome.stay.pinVersion,
        stayStatus: outcome.stay.status,
        eventKind: "room_reassigned",
        messageText: `Your stay has been moved to Room ${outcome.stay.roomNumberSnapshot}. Your Room PIN remains active.`,
      });
    }

    res.json({
      id: outcome.stay.id,
      roomId: outcome.stay.roomId,
      floorId: outcome.stay.floorId,
      roomNumber: outcome.stay.roomNumberSnapshot,
      floorName: outcome.stay.floorNameSnapshot,
      status: outcome.stay.status,
    });
  } catch (err) {
    if (getPgCode(err) === "23505") {
      res.status(409).json({ error: "Target room is already occupied.", code: "TARGET_ROOM_OCCUPIED" });
      return;
    }
    throw err;
  }
});

router.post("/owner/hotel/stays/:stayId/settle-combined", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }

  res.status(410).json({
    error: "Legacy combined stay settlement has been retired. Use /owner/hotel/stays/:stayId/checkout-summary and /owner/hotel/stays/:stayId/checkout/confirm.",
    code: "LEGACY_SETTLEMENT_RETIRED",
  });
});

router.get("/owner/hotel/stays/:stayId/checkout-summary", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }

  const summary = await buildStayCheckoutSummary({
    restaurantId: user.restaurantId,
    stayId,
  });

  if (!summary) {
    res.status(404).json({ error: "Hotel stay session not found." });
    return;
  }

  res.json(summary);
});

router.get("/owner/hotel/stays/:stayId/settlements", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }

  const [stay] = await db
    .select({ id: hotelStaySessions.id })
    .from(hotelStaySessions)
    .where(and(eq(hotelStaySessions.id, stayId), eq(hotelStaySessions.restaurantId, user.restaurantId)))
    .limit(1);

  if (!stay) {
    res.status(404).json({ error: "Hotel stay session not found." });
    return;
  }

  const settlements = await listStaySettlements({
    restaurantId: user.restaurantId,
    stayId,
  });

  res.json({ stayId, settlements });
});

router.post("/owner/hotel/stays/:stayId/checkout/confirm", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }

  const body = (req.body ?? {}) as {
    idempotencyKey?: unknown;
    paymentMethod?: unknown;
    paymentStatus?: unknown;
    expectedTotal?: unknown;
    paymentReference?: unknown;
    notes?: unknown;
  };

  if (typeof body.idempotencyKey !== "string") {
    res.status(400).json({
      error: "idempotencyKey string is required.",
      code: "IDEMPOTENCY_KEY_REQUIRED",
    });
    return;
  }

  if (typeof body.paymentStatus !== "string" || !body.paymentStatus.trim()) {
    res.status(400).json({
      error: "paymentStatus is required (paid, pending, awaiting_verification, or failed).",
      code: "PAYMENT_STATUS_REQUIRED",
    });
    return;
  }

  try {
    const outcome = await confirmHotelCheckoutSettlement({
      restaurantId: user.restaurantId,
      stayId,
      actorUserId: user.id,
      idempotencyKey: body.idempotencyKey,
      paymentMethod: typeof body.paymentMethod === "string" ? body.paymentMethod : null,
      paymentStatus: body.paymentStatus.trim() as ConfirmHotelCheckoutPaymentStatus,
      expectedTotal:
        body.expectedTotal !== undefined && body.expectedTotal !== null
          ? Number(body.expectedTotal)
          : null,
      paymentReference: typeof body.paymentReference === "string" ? body.paymentReference : null,
      notes: typeof body.notes === "string" ? body.notes : null,
    });

    if (!outcome.ok) {
      res.status(outcome.status).json({
        error: outcome.error,
        code: outcome.code,
        ...(outcome.details ? { details: outcome.details } : {}),
      });
      return;
    }

    res.json(outcome);
  } catch (err) {
    const pgCode = getPgCode(err);
    if (pgCode === "23505") {
      res.status(409).json({
        error: "Concurrent checkout settlement conflict detected. Please refresh and retry.",
        code: "CHECKOUT_SETTLEMENT_CONFLICT",
      });
      return;
    }
    throw err;
  }
});

router.patch("/owner/hotel/stays/:stayId/checkout", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }
  const force = Boolean((req.body as any)?.force);

  const outcome = await db.transaction(async (tx) => {
    // Global Lock Order Step 1: hotel_stay_sessions
    const [stay] = await tx
      .select()
      .from(hotelStaySessions)
      .where(
        and(
          eq(hotelStaySessions.id, stayId),
          eq(hotelStaySessions.restaurantId, user.restaurantId!),
        ),
      )
      .for("update");

    if (!stay) {
      return { ok: false as const, status: 404, code: "STAY_NOT_FOUND", error: "Stay not found." };
    }
    if (stay.status === "checked_out") {
      return {
        ok: true as const,
        alreadyCheckedOut: true,
        stay,
      };
    }

    // Global Lock Order Step 2-4: table_sessions -> session_bills -> orders (ORDER BY id ASC)
    const stayFoodSessions = await tx
      .select()
      .from(tableSessions)
      .where(
        and(
          eq(tableSessions.restaurantId, user.restaurantId!),
          eq(tableSessions.hotelStaySessionId, stay.id),
        ),
      )
      .orderBy(asc(tableSessions.id))
      .for("update");

    const allSessionIds = stayFoodSessions.map((s) => s.id);
    if (allSessionIds.length > 0) {
      await tx
        .select({ id: sessionBills.id })
        .from(sessionBills)
        .where(
          and(
            eq(sessionBills.restaurantId, user.restaurantId!),
            inArray(sessionBills.sessionId, allSessionIds),
            ne(sessionBills.status, "cancelled" as const),
          ),
        )
        .orderBy(asc(sessionBills.id))
        .for("update");

      await tx
        .select({ id: orders.id })
        .from(orders)
        .where(
          and(
            eq(orders.restaurantId, user.restaurantId!),
            inArray(orders.sessionId, allSessionIds),
          ),
        )
        .orderBy(asc(orders.id))
        .for("update");
    }

    const summaryMap = await getStaySettlementSummaries(user.restaurantId!, [stayId], tx);
    const summary = summaryMap.get(stayId);

    if (!force && summary && !summary.canCheckoutCleanly) {
      return {
        ok: false as const,
        status: 409,
        code: "UNSETTLED_STAY_OBLIGATIONS",
        error: `This stay has ${summary.unsettledOrdersCount} unsettled order(s) totaling ₹${Math.round(summary.pendingTotal)} or ${summary.openFoodSessionsCount} open food session(s). Settle payments or confirm forced checkout.`,
        summary,
      };
    }

    const now = new Date();
    const [updatedStay] = await tx
      .update(hotelStaySessions)
      .set({
        status: "checked_out",
        roomPhoneLock: false,
        checkedOutBy: user.id,
        checkedOutAt: now,
        updatedAt: now,
      })
      .where(eq(hotelStaySessions.id, stay.id))
      .returning();

    const nonClosedSessionIds = stayFoodSessions
      .filter((s) => s.status !== "closed")
      .map((s) => s.id);

    if (force && nonClosedSessionIds.length > 0) {
      await tx
        .update(tableSessions)
        .set({ status: "closed", updatedAt: now })
        .where(inArray(tableSessions.id, nonClosedSessionIds));

      await tx
        .update(sessionBills)
        .set({ status: "cancelled", updatedAt: now })
        .where(
          and(
            inArray(sessionBills.sessionId, nonClosedSessionIds),
            inArray(sessionBills.status, ["generated", "sent", "awaiting_verification"]),
          ),
        );

      const linkedOrders = await tx
        .select({ tableId: orders.tableId })
        .from(orders)
        .where(inArray(orders.sessionId, nonClosedSessionIds));
      const tableIds = [
        ...new Set(linkedOrders.map((o) => o.tableId).filter((id): id is number => id !== null)),
      ];
      if (tableIds.length > 0) {
        const stillOpenTableRows = await tx
          .select({ tableId: orders.tableId })
          .from(tableSessions)
          .innerJoin(orders, eq(orders.sessionId, tableSessions.id))
          .where(
            and(
              eq(tableSessions.restaurantId, user.restaurantId!),
              eq(tableSessions.sessionType, "dine_in"),
              inArray(tableSessions.status, ["active", "awaiting_payment", "awaiting_verification"]),
              inArray(orders.tableId, tableIds),
            ),
          );
        const stillHeld = new Set(
          stillOpenTableRows.map((r) => r.tableId).filter((id): id is number => id !== null),
        );
        const toRelease = tableIds.filter((tid) => !stillHeld.has(tid));
        if (toRelease.length > 0) {
          await tx
            .update(restaurantTables)
            .set({ isOccupied: false })
            .where(
              and(
                eq(restaurantTables.restaurantId, user.restaurantId!),
                inArray(restaurantTables.id, toRelease),
              ),
            );
        }
      }
    } else if (!force && nonClosedSessionIds.length > 0) {
      // Close any remaining paid or empty-cancelled food sessions cleanly on clean checkout
      await tx
        .update(tableSessions)
        .set({ status: "closed", updatedAt: now })
        .where(inArray(tableSessions.id, nonClosedSessionIds));
    }

    const invalidatedPinInfo = await invalidateStayPinOnCheckoutTx(tx, {
      restaurantId: user.restaurantId!,
      staySessionId: stay.id,
      actorUserId: user.id,
    });

    const [restMeta] = await tx
      .select({ name: restaurants.name, slug: restaurants.slug })
      .from(restaurants)
      .where(eq(restaurants.id, user.restaurantId!))
      .limit(1);

    await recordHotelStayLog(tx, {
      restaurantId: user.restaurantId!,
      staySessionId: stay.id,
      roomId: stay.roomId,
      action: force ? "forced_check_out" : "check_out",
      actorUserId: user.id,
      metadata: {
        roomNumber: stay.roomNumberSnapshot,
        pendingTotalAtCheckout: summary?.pendingTotal ?? 0,
        pinInvalidatedOnCheckout: Boolean(invalidatedPinInfo),
      },
    });

    return {
      ok: true as const,
      alreadyCheckedOut: false,
      stay: updatedStay,
      invalidatedPinInfo,
      hotelName: restMeta?.name ?? "Hotel",
      hotelSlug: restMeta?.slug ?? null,
    };
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({
      error: outcome.error,
      code: outcome.code,
      ...(outcome.summary ? { summary: outcome.summary } : {}),
    });
    return;
  }

  if (!outcome.alreadyCheckedOut && outcome.invalidatedPinInfo?.linkedChatAccountId) {
    void notifyChatStayEventNonBlocking({
      restaurantId: user.restaurantId!,
      staySessionId: outcome.stay.id,
      guestAccountId: outcome.invalidatedPinInfo.linkedChatAccountId,
      hotelName: outcome.hotelName,
      hotelSlug: outcome.hotelSlug,
      roomId: outcome.stay.roomId,
      roomNumber: outcome.stay.roomNumberSnapshot,
      floorName: outcome.stay.floorNameSnapshot,
      pinStatus: "expired",
      pinVersion: outcome.invalidatedPinInfo.pinVersion,
      stayStatus: "checked_out",
      eventKind: "checked_out",
      messageText: `You have checked out from Room ${outcome.stay.roomNumberSnapshot}. Your Room PIN has been automatically expired and revoked.`,
    });
  }

  res.json({
    ok: true,
    id: outcome.stay.id,
    status: outcome.stay.status,
    pinStatus: "expired",
    checkedOutAt: outcome.stay.checkedOutAt?.toISOString() ?? null,
    alreadyCheckedOut: outcome.alreadyCheckedOut,
  });
});

// ── Hotel Guest PIN Dashboard Actions ─────────────────────────────────────────
router.post("/owner/hotel/stays/:stayId/pin/activation-invite", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }
  try {
    const result = await createOrResendActivationInvite({
      restaurantId: user.restaurantId,
      stayId,
      actorUserId: user.id,
      req,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.json(result);
  } catch (err) {
    if (respondSecurityContention(res, err)) return;
    throw err;
  }
});

router.post("/owner/hotel/stays/:stayId/pin/revoke-invite", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }
  try {
    const result = await revokeStayInvitation({
      restaurantId: user.restaurantId,
      stayId,
      invitationType: "activation",
      actorUserId: user.id,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.json(result);
  } catch (err) {
    if (respondSecurityContention(res, err)) return;
    throw err;
  }
});

router.post("/owner/hotel/stays/:stayId/pin/send-reset-link", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const forbiddenOverrideAccountId =
    body["chatAccountId"] ?? body["linkedChatAccountId"] ?? body["accountId"] ?? body["targetAccountId"];

  try {
    const result = await sendPinResetLinkFromDashboard({
      restaurantId: user.restaurantId,
      stayId,
      actorUserId: user.id,
      forbiddenOverrideAccountId,
      req,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.json(result);
  } catch (err) {
    if (respondSecurityContention(res, err)) return;
    throw err;
  }
});

router.post("/owner/hotel/stays/:stayId/pin/revoke-reset-link", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }
  try {
    const result = await revokeStayInvitation({
      restaurantId: user.restaurantId,
      stayId,
      invitationType: "reset",
      actorUserId: user.id,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.json(result);
  } catch (err) {
    if (respondSecurityContention(res, err)) return;
    throw err;
  }
});

router.post("/owner/hotel/stays/:stayId/pin/revoke", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }
  try {
    const result = await revokePinFromDashboard({
      restaurantId: user.restaurantId,
      stayId,
      actorUserId: user.id,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.json({
      ok: true,
      stayId: result.stay.id,
      pinStatus: result.stay.pinStatus,
      pinVersion: result.stay.pinVersion,
    });
  } catch (err) {
    if (respondSecurityContention(res, err)) return;
    throw err;
  }
});

router.get("/owner/hotel/stays/:stayId/pin/status", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const stayId = parseInt(String(req.params.stayId));
  if (isNaN(stayId)) {
    res.status(400).json({ error: "Invalid stay ID" });
    return;
  }

  const [stay] = await db
    .select({
      id: hotelStaySessions.id,
      roomNumber: hotelStaySessions.roomNumberSnapshot,
      floorName: hotelStaySessions.floorNameSnapshot,
      status: hotelStaySessions.status,
      pinStatus: hotelStaySessions.pinStatus,
      pinVersion: hotelStaySessions.pinVersion,
      linkedChatAccountId: hotelStaySessions.linkedChatAccountId,
      pinSetAt: hotelStaySessions.pinSetAt,
      pinLinkedAt: hotelStaySessions.pinLinkedAt,
      pinResetRequestedAt: hotelStaySessions.pinResetRequestedAt,
      pinResetCompletedAt: hotelStaySessions.pinResetCompletedAt,
      lastPinActionAt: hotelStaySessions.lastPinActionAt,
      customerPhone: hotelStaySessions.customerPhone,
      guestName: hotelStaySessions.guestName,
    })
    .from(hotelStaySessions)
    .where(and(eq(hotelStaySessions.id, stayId), eq(hotelStaySessions.restaurantId, user.restaurantId)))
    .limit(1);

  if (!stay) {
    res.status(404).json({ error: "Stay not found" });
    return;
  }

  const invites = await db
    .select({
      id: hotelStayInvitations.id,
      invitationType: hotelStayInvitations.invitationType,
      status: hotelStayInvitations.status,
      deliveryChannel: hotelStayInvitations.deliveryChannel,
      expiresAt: hotelStayInvitations.expiresAt,
      consumedAt: hotelStayInvitations.consumedAt,
      revokedAt: hotelStayInvitations.revokedAt,
      createdAt: hotelStayInvitations.createdAt,
    })
    .from(hotelStayInvitations)
    .where(eq(hotelStayInvitations.staySessionId, stay.id))
    .orderBy(desc(hotelStayInvitations.createdAt))
    .limit(10);

  res.json({
    stayId: stay.id,
    roomNumber: stay.roomNumber,
    floorName: stay.floorName,
    guestName: stay.guestName ?? null,
    customerPhoneMasked: maskPhone(stay.customerPhone),
    status: stay.status,
    pinStatus: stay.pinStatus,
    pinVersion: stay.pinVersion,
    messagingLinked: Boolean(stay.linkedChatAccountId),
    pinSetAt: stay.pinSetAt?.toISOString() ?? null,
    pinLinkedAt: stay.pinLinkedAt?.toISOString() ?? null,
    pinResetRequestedAt: stay.pinResetRequestedAt?.toISOString() ?? null,
    pinResetCompletedAt: stay.pinResetCompletedAt?.toISOString() ?? null,
    lastPinActionAt: stay.lastPinActionAt?.toISOString() ?? null,
    invitations: invites.map((inv) => ({
      ...inv,
      expiresAt: inv.expiresAt.toISOString(),
      consumedAt: inv.consumedAt?.toISOString() ?? null,
      revokedAt: inv.revokedAt?.toISOString() ?? null,
      createdAt: inv.createdAt.toISOString(),
    })),
  });
});

// ── Hotel Analytics (Room Service + Table Dine-in + Combined, zero double count) ─
router.get("/owner/hotel/analytics", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }

  const dateRange = typeof req.query.dateRange === "string" ? req.query.dateRange : "30days";
  const fromParam = typeof req.query.from === "string" ? req.query.from : undefined;
  const toParam = typeof req.query.to === "string" ? req.query.to : undefined;

  const analytics = await getHotelRevenueAnalytics({
    restaurantId: user.restaurantId,
    dateRange,
    fromParam,
    toParam,
  });

  res.json(analytics);
});

// ── Complimentary Hotel Amenities CRUD & Request Queue (strictly non-billable) ─
function sanitizeAmenityImageUrl(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 500) return undefined;
  if (/^\/api\/images\/[0-9a-f-]+$/i.test(trimmed) || /^https?:\/\/.+/i.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

const VALID_AMENITY_REQUEST_STATUSES = ["pending", "processing", "delivered", "cancelled"] as const;
type AmenityRequestStatus = (typeof VALID_AMENITY_REQUEST_STATUSES)[number];

router.get("/owner/hotel/amenities", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }

  const rows = await db
    .select()
    .from(hotelComplimentaryAmenities)
    .where(eq(hotelComplimentaryAmenities.restaurantId, user.restaurantId))
    .orderBy(
      asc(hotelComplimentaryAmenities.displayOrder),
      asc(hotelComplimentaryAmenities.name),
      asc(hotelComplimentaryAmenities.id),
    );

  res.json(
    rows.map((r) => ({
      id: r.id,
      restaurantId: r.restaurantId,
      name: r.name,
      description: r.description ?? null,
      imageUrl: r.imageUrl ?? null,
      maxQuantity: r.maxQuantity,
      isActive: r.isActive,
      displayOrder: r.displayOrder,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    })),
  );
});

router.post("/owner/hotel/amenities", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }

  const body = req.body as {
    name?: unknown;
    description?: unknown;
    imageUrl?: unknown;
    maxQuantity?: unknown;
    isActive?: unknown;
    displayOrder?: unknown;
  };

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 80) {
    res.status(400).json({ error: "Amenity name is required (1–80 characters)." });
    return;
  }

  const description =
    body.description === undefined || body.description === null
      ? null
      : typeof body.description === "string"
        ? body.description.trim().slice(0, 300) || null
        : null;

  const imageUrl = sanitizeAmenityImageUrl(body.imageUrl);
  if (body.imageUrl !== undefined && body.imageUrl !== null && imageUrl === undefined) {
    res.status(400).json({ error: "Invalid amenity imageUrl." });
    return;
  }

  const maxQuantity = body.maxQuantity === undefined ? 2 : Number(body.maxQuantity);
  if (!Number.isInteger(maxQuantity) || maxQuantity < 1 || maxQuantity > 20) {
    res.status(400).json({ error: "maxQuantity must be an integer between 1 and 20." });
    return;
  }

  if (body.isActive !== undefined && typeof body.isActive !== "boolean") {
    res.status(400).json({ error: "isActive must be a boolean." });
    return;
  }
  const isActive = body.isActive === undefined ? true : body.isActive;

  const displayOrder = body.displayOrder === undefined ? 0 : Number(body.displayOrder);
  if (!Number.isInteger(displayOrder)) {
    res.status(400).json({ error: "displayOrder must be an integer." });
    return;
  }

  const [created] = await db
    .insert(hotelComplimentaryAmenities)
    .values({
      restaurantId: user.restaurantId,
      name,
      description,
      imageUrl: imageUrl ?? null,
      maxQuantity,
      isActive,
      displayOrder,
    })
    .returning();

  res.status(201).json({
    id: created.id,
    restaurantId: created.restaurantId,
    name: created.name,
    description: created.description ?? null,
    imageUrl: created.imageUrl ?? null,
    maxQuantity: created.maxQuantity,
    isActive: created.isActive,
    displayOrder: created.displayOrder,
    createdAt: created.createdAt.toISOString(),
    updatedAt: created.updatedAt.toISOString(),
  });
});

router.patch("/owner/hotel/amenities/:amenityId", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const amenityId = parseInt(String(req.params.amenityId));
  if (isNaN(amenityId)) {
    res.status(400).json({ error: "Invalid amenity ID" });
    return;
  }

  const body = req.body as {
    name?: unknown;
    description?: unknown;
    imageUrl?: unknown;
    maxQuantity?: unknown;
    isActive?: unknown;
    displayOrder?: unknown;
  };

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 80) {
      res.status(400).json({ error: "Amenity name must be 1–80 characters." });
      return;
    }
    updates.name = name;
  }
  if (body.description !== undefined) {
    updates.description =
      typeof body.description === "string" ? body.description.trim().slice(0, 300) || null : null;
  }
  if (body.imageUrl !== undefined) {
    const img = sanitizeAmenityImageUrl(body.imageUrl);
    if (img === undefined) {
      res.status(400).json({ error: "Invalid amenity imageUrl." });
      return;
    }
    updates.imageUrl = img;
  }
  if (body.maxQuantity !== undefined) {
    const mq = Number(body.maxQuantity);
    if (!Number.isInteger(mq) || mq < 1 || mq > 20) {
      res.status(400).json({ error: "maxQuantity must be an integer between 1 and 20." });
      return;
    }
    updates.maxQuantity = mq;
  }
  if (body.isActive !== undefined) {
    if (typeof body.isActive !== "boolean") {
      res.status(400).json({ error: "isActive must be a boolean." });
      return;
    }
    updates.isActive = body.isActive;
  }
  if (body.displayOrder !== undefined) {
    const ord = Number(body.displayOrder);
    if (!Number.isInteger(ord)) {
      res.status(400).json({ error: "displayOrder must be an integer." });
      return;
    }
    updates.displayOrder = ord;
  }

  const [updated] = await db
    .update(hotelComplimentaryAmenities)
    .set(updates)
    .where(
      and(
        eq(hotelComplimentaryAmenities.id, amenityId),
        eq(hotelComplimentaryAmenities.restaurantId, user.restaurantId),
      ),
    )
    .returning();

  if (!updated) {
    res.status(404).json({ error: "Complimentary amenity not found." });
    return;
  }

  res.json({
    id: updated.id,
    restaurantId: updated.restaurantId,
    name: updated.name,
    description: updated.description ?? null,
    imageUrl: updated.imageUrl ?? null,
    maxQuantity: updated.maxQuantity,
    isActive: updated.isActive,
    displayOrder: updated.displayOrder,
    createdAt: updated.createdAt.toISOString(),
    updatedAt: updated.updatedAt.toISOString(),
  });
});

router.delete("/owner/hotel/amenities/:amenityId", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const amenityId = parseInt(String(req.params.amenityId));
  if (isNaN(amenityId)) {
    res.status(400).json({ error: "Invalid amenity ID" });
    return;
  }

  const [existingReq] = await db
    .select({ id: hotelAmenityRequests.id })
    .from(hotelAmenityRequests)
    .where(
      and(
        eq(hotelAmenityRequests.restaurantId, user.restaurantId),
        eq(hotelAmenityRequests.amenityId, amenityId),
      ),
    )
    .limit(1);

  if (existingReq) {
    res.status(409).json({
      error: "This amenity has existing guest request history. Deactivate it instead of deleting.",
      code: "AMENITY_HAS_REQUESTS",
    });
    return;
  }

  const [deleted] = await db
    .delete(hotelComplimentaryAmenities)
    .where(
      and(
        eq(hotelComplimentaryAmenities.id, amenityId),
        eq(hotelComplimentaryAmenities.restaurantId, user.restaurantId),
      ),
    )
    .returning();

  if (!deleted) {
    res.status(404).json({ error: "Complimentary amenity not found." });
    return;
  }

  res.json({ ok: true, id: deleted.id });
});

router.get("/owner/hotel/amenity-requests", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }

  const statusParam = typeof req.query.status === "string" ? req.query.status : "all";
  const parsedStayId = typeof req.query.staySessionId === "string" ? parseInt(req.query.staySessionId) : NaN;
  const parsedRoomId = typeof req.query.roomId === "string" ? parseInt(req.query.roomId) : NaN;

  const rows = await db
    .select({
      id: hotelAmenityRequests.id,
      restaurantId: hotelAmenityRequests.restaurantId,
      hotelStaySessionId: hotelAmenityRequests.hotelStaySessionId,
      roomId: hotelAmenityRequests.roomId,
      floorId: hotelAmenityRequests.floorId,
      roomNumber: hotelAmenityRequests.roomNumberSnapshot,
      floorName: hotelAmenityRequests.floorNameSnapshot,
      customerName: hotelAmenityRequests.customerName,
      customerPhone: hotelAmenityRequests.customerPhone,
      amenityId: hotelAmenityRequests.amenityId,
      amenityName: hotelAmenityRequests.amenityNameSnapshot,
      quantity: hotelAmenityRequests.quantity,
      status: hotelAmenityRequests.status,
      notes: hotelAmenityRequests.notes,
      handledByStaffId: hotelAmenityRequests.handledByStaffId,
      handledByStaffName: restaurantStaff.name,
      handledByUserId: hotelAmenityRequests.handledByUserId,
      requestedAt: hotelAmenityRequests.requestedAt,
      updatedAt: hotelAmenityRequests.updatedAt,
    })
    .from(hotelAmenityRequests)
    .leftJoin(restaurantStaff, eq(restaurantStaff.id, hotelAmenityRequests.handledByStaffId))
    .where(
      and(
        eq(hotelAmenityRequests.restaurantId, user.restaurantId),
        statusParam !== "all" && (VALID_AMENITY_REQUEST_STATUSES as readonly string[]).includes(statusParam)
          ? eq(hotelAmenityRequests.status, statusParam as AmenityRequestStatus)
          : undefined,
        !isNaN(parsedStayId) ? eq(hotelAmenityRequests.hotelStaySessionId, parsedStayId) : undefined,
        !isNaN(parsedRoomId) ? eq(hotelAmenityRequests.roomId, parsedRoomId) : undefined,
      ),
    )
    .orderBy(desc(hotelAmenityRequests.requestedAt), desc(hotelAmenityRequests.id));

  res.json(
    rows.map((r) => ({
      ...r,
      handledByStaffName: r.handledByStaffName ?? null,
      notes: r.notes ?? null,
      requestedAt: r.requestedAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    })),
  );
});

router.patch("/owner/hotel/amenity-requests/:requestId/status", requireOwner, requireHotelBusiness, async (req: Request, res: Response) => {
  const user = req.user!;
  if (!user.restaurantId) {
    res.status(404).json({ error: "No property found" });
    return;
  }
  const requestId = parseInt(String(req.params.requestId));
  if (isNaN(requestId)) {
    res.status(400).json({ error: "Invalid request ID" });
    return;
  }

  const nextStatus = (req.body as { status?: unknown })?.status;
  if (typeof nextStatus !== "string" || !(VALID_AMENITY_REQUEST_STATUSES as readonly string[]).includes(nextStatus)) {
    res.status(400).json({ error: "status must be pending, processing, delivered, or cancelled." });
    return;
  }

  const outcome = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(hotelAmenityRequests)
      .where(
        and(
          eq(hotelAmenityRequests.id, requestId),
          eq(hotelAmenityRequests.restaurantId, user.restaurantId!),
        ),
      )
      .limit(1)
      .for("update");

    if (!existing) {
      return { ok: false as const, status: 404, error: "Amenity request not found." };
    }
    if (existing.status === nextStatus) {
      return { ok: true as const, row: existing };
    }
    if (existing.status === "delivered" || existing.status === "cancelled") {
      return {
        ok: false as const,
        status: 409,
        code: "AMENITY_REQUEST_FINALIZED",
        error: `Cannot change status once request is ${existing.status}.`,
      };
    }

    const [updated] = await tx
      .update(hotelAmenityRequests)
      .set({
        status: nextStatus as AmenityRequestStatus,
        handledByUserId: user.id,
        updatedAt: new Date(),
      })
      .where(eq(hotelAmenityRequests.id, requestId))
      .returning();

    return { ok: true as const, row: updated };
  });

  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) });
    return;
  }

  res.json({
    id: outcome.row.id,
    status: outcome.row.status,
    handledByUserId: outcome.row.handledByUserId,
    updatedAt: outcome.row.updatedAt.toISOString(),
  });
});

export default router;
