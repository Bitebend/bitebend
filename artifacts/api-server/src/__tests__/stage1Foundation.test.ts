import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import type { PGlite as PGliteType } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";
import * as schema from "../../../../lib/db/src/schema";

const { memClient, memPool } = await vi.hoisted(async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const client: PGliteType = new PGlite();
  const poolAdapter = {
    async query(textOrConfig: any, paramsOrCallback?: any, callback?: any): Promise<any> {
      const text = typeof textOrConfig === "string" ? textOrConfig : textOrConfig?.text;
      const params = Array.isArray(paramsOrCallback) ? paramsOrCallback : textOrConfig?.values || [];
      const cb = typeof paramsOrCallback === "function" ? paramsOrCallback : callback;
      try {
        const res = await client.query(text, params);
        const result = { rows: res.rows, rowCount: res.rows.length, command: "", fields: res.fields || [] };
        if (cb) cb(null, result);
        return result;
      } catch (err) {
        if (cb) {
          cb(err);
          return { rows: [], rowCount: 0, command: "", fields: [] };
        }
        throw err;
      }
    },
    on: () => {},
    connect: async () => ({
      query: (...args: any[]) => poolAdapter.query(args[0], args[1], args[2]),
      release: () => {},
    }),
    end: async () => {},
  };
  return { memClient: client, memPool: poolAdapter };
});

vi.mock("@workspace/db", async () => {
  const realSchema = await import("../../../../lib/db/src/schema");
  const { drizzle: dPglite } = await import("drizzle-orm/pglite");
  const dbInst = dPglite(memClient, { schema: realSchema });
  return {
    ...realSchema,
    db: dbInst,
    pool: memPool,
    pgliteInstance: memClient,
    ensureDbReady: async () => {},
  };
});

vi.mock("@workspace/db/schema", async () => {
  return await import("../../../../lib/db/src/schema");
});

import app from "../app";
import { generateToken } from "../lib/token";

async function reqJson(
  baseUrl: string,
  method: string,
  reqPath: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status: res.status, body: parsed };
}

describe("Stage 1 Backend Foundation: Occupancy, Session Lifecycle, Orders & Session Status", () => {
  let server: http.Server;
  let baseUrl = "";
  let db: ReturnType<typeof drizzle<typeof schema>>;

  let restaurantId = 0;
  const restaurantSlug = "stage1-bistro";
  let ownerToken = "";
  let menuItemId = 0;

  let tableFirstFloorT4Id = 0;
  let tableRooftopT4Id = 0;
  let tableStandaloneT9Id = 0;

  beforeAll(async () => {
    await memClient.waitReady;
    await memClient.exec(`
      CREATE TABLE IF NOT EXISTS "sessions" (
        "sid" varchar NOT NULL COLLATE "default",
        "sess" json NOT NULL,
        "expire" timestamp(6) NOT NULL,
        CONSTRAINT "session_pkey" PRIMARY KEY ("sid")
      );
      CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "sessions" ("expire");
    `);

    const migrationsDir = path.resolve(__dirname, "../../../../lib/db/drizzle");
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const sqlContent = fs.readFileSync(path.join(migrationsDir, file), "utf-8");
      const statements = sqlContent.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);
      for (const stmt of statements) {
        try {
          await memClient.exec(stmt);
        } catch {
          // Ignore idempotent migration re-runs
        }
      }
    }

    db = drizzle(memClient, { schema });

    const [rest] = await db
      .insert(schema.restaurants)
      .values({
        name: "Stage 1 Bistro",
        slug: restaurantSlug,
        cuisineType: "Indian",
        address: "42 Park Lane",
        city: "Bengaluru",
        phone: "9988776655",
        email: "stage1@test.local",
        approvalStatus: "approved",
        isActive: true,
        customerLimit: 100,
        seatingLabel: "Table",
        chefDashboardEnabled: false,
      })
      .returning();
    restaurantId = rest.id;

    const [owner] = await db
      .insert(schema.users)
      .values({
        name: "Stage1 Owner",
        email: "owner@stage1.local",
        passwordHash: "hash",
        role: "owner",
        restaurantId,
      })
      .returning();
    ownerToken = generateToken({ userId: owner.id, role: "owner" });

    const [cat] = await db
      .insert(schema.menuCategories)
      .values({ restaurantId, name: "Starters", displayOrder: 1, isActive: true })
      .returning();

    const [item] = await db
      .insert(schema.menuItems)
      .values({
        restaurantId,
        categoryId: cat.id,
        name: "Masala Dosa",
        price: 150,
        isVeg: true,
        isAvailable: true,
        displayOrder: 1,
      })
      .returning();
    menuItemId = item.id;

    const [t1] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId, tableNumber: "T4", area: "First Floor", isOccupied: false })
      .returning();
    tableFirstFloorT4Id = t1.id;

    const [t2] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId, tableNumber: "T4", area: "Rooftop", isOccupied: false })
      .returning();
    tableRooftopT4Id = t2.id;

    const [t3] = await db
      .insert(schema.restaurantTables)
      .values({ restaurantId, tableNumber: "T9", area: null, isOccupied: false })
      .returning();
    tableStandaloneT9Id = t3.id;

    await new Promise<void>((resolve) => {
      server = http.createServer(app);
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("derives live isOccupied from open dine-in table_sessions, preserves occupancy on completed order, and frees only on session close", async () => {
    // 1. Initially all tables are free
    const initialMenu = await reqJson(baseUrl, "GET", `/api/menu/${restaurantSlug}`);
    expect(initialMenu.status).toBe(200);
    expect(initialMenu.body.tables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: tableFirstFloorT4Id, tableNumber: "T4", area: "First Floor", isOccupied: false }),
        expect.objectContaining({ id: tableRooftopT4Id, tableNumber: "T4", area: "Rooftop", isOccupied: false }),
        expect.objectContaining({ id: tableStandaloneT9Id, tableNumber: "T9", area: null, isOccupied: false }),
      ]),
    );

    // 2. Customer A places dine-in order at First Floor · T4
    const placeRes = await reqJson(baseUrl, "POST", `/api/menu/${restaurantSlug}/orders`, {
      tableId: tableFirstFloorT4Id,
      tableNumber: "First Floor · T4",
      customerName: "Aarav",
      customerPhone: "9876543210",
      items: [{ menuItemId, quantity: 2 }],
    });
    expect(placeRes.status).toBe(201);
    const orderId = placeRes.body.id;
    const sessionId = placeRes.body.sessionId;
    expect(sessionId).toBeTruthy();

    // Verify GET /api/menu/:slug shows ONLY First Floor · T4 as occupied, without leaking PII
    const occupiedMenu = await reqJson(baseUrl, "GET", `/api/menu/${restaurantSlug}`);
    expect(occupiedMenu.status).toBe(200);
    const ffT4 = occupiedMenu.body.tables.find((t: any) => t.id === tableFirstFloorT4Id);
    const rtT4 = occupiedMenu.body.tables.find((t: any) => t.id === tableRooftopT4Id);
    const t9 = occupiedMenu.body.tables.find((t: any) => t.id === tableStandaloneT9Id);
    expect(ffT4.isOccupied).toBe(true);
    expect(rtT4.isOccupied).toBe(false);
    expect(t9.isOccupied).toBe(false);
    expect(JSON.stringify(occupiedMenu.body.tables)).not.toContain("9876543210");

    // 3. Area-qualified /session-status returns table_occupied for another phone (both via tableNumber and tableId)
    const ssByArea = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/${restaurantSlug}/session-status?phone=9123456789&tableNumber=${encodeURIComponent("First Floor · T4")}`,
    );
    expect(ssByArea.status).toBe(200);
    expect(ssByArea.body).toEqual({ locked: true, lockType: "table_occupied" });

    const ssByTableId = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/${restaurantSlug}/session-status?phone=9123456789&tableId=${tableFirstFloorT4Id}`,
    );
    expect(ssByTableId.status).toBe(200);
    expect(ssByTableId.body).toEqual({ locked: true, lockType: "table_occupied" });

    // Same phone is NOT table_occupied
    const ssSamePhone = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/${restaurantSlug}/session-status?phone=9876543210&tableNumber=${encodeURIComponent("First Floor · T4")}&tableId=${tableFirstFloorT4Id}`,
    );
    expect(ssSamePhone.status).toBe(200);
    expect(ssSamePhone.body.locked).toBe(false);

    // Rooftop · T4 is free for another phone
    const ssOtherArea = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/${restaurantSlug}/session-status?phone=9123456789&tableNumber=${encodeURIComponent("Rooftop · T4")}&tableId=${tableRooftopT4Id}`,
    );
    expect(ssOtherArea.status).toBe(200);
    expect(ssOtherArea.body.locked).toBe(false);

    // 4. Owner completes the order (ordered -> preparing -> ready -> completed)
    for (const nextStatus of ["preparing", "ready", "completed"] as const) {
      const upd = await reqJson(
        baseUrl,
        "PATCH",
        `/api/owner/orders/${orderId}`,
        { status: nextStatus },
        { Authorization: `Bearer ${ownerToken}` },
      );
      expect(upd.status).toBe(200);
    }

    // CRITICAL FIX: table MUST remain occupied both in DB and in GET /api/menu/:slug!
    const [dbTableAfterComplete] = await db
      .select()
      .from(schema.restaurantTables)
      .where(eq(schema.restaurantTables.id, tableFirstFloorT4Id));
    expect(dbTableAfterComplete.isOccupied).toBe(true);

    const menuAfterComplete = await reqJson(baseUrl, "GET", `/api/menu/${restaurantSlug}`);
    expect(menuAfterComplete.body.tables.find((t: any) => t.id === tableFirstFloorT4Id).isOccupied).toBe(true);

    // 5. Owner generates bill -> session transitions to awaiting_payment; table stays occupied!
    const genBill = await reqJson(
      baseUrl,
      "POST",
      `/api/owner/sessions/${sessionId}/bill`,
      {},
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(genBill.status).toBe(201);

    const menuAwaitingPay = await reqJson(baseUrl, "GET", `/api/menu/${restaurantSlug}`);
    expect(menuAwaitingPay.body.tables.find((t: any) => t.id === tableFirstFloorT4Id).isOccupied).toBe(true);

    // Another customer checking First Floor · T4 during awaiting_payment still sees table_occupied
    const ssWhileAwaitingPay = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/${restaurantSlug}/session-status?phone=9123456789&tableNumber=${encodeURIComponent("First Floor · T4")}`,
    );
    expect(ssWhileAwaitingPay.body).toEqual({ locked: true, lockType: "table_occupied" });

    // Customer A sees bill_locked
    const ssCustomerA = await reqJson(
      baseUrl,
      "GET",
      `/api/menu/${restaurantSlug}/session-status?phone=9876543210&tableNumber=${encodeURIComponent("First Floor · T4")}`,
    );
    expect(ssCustomerA.body.locked).toBe(true);
    expect(ssCustomerA.body.lockType).toBe("bill_locked");

    // 6. Owner marks bill paid -> session closes AND table is released!
    const markPaid = await reqJson(
      baseUrl,
      "PATCH",
      `/api/owner/sessions/${sessionId}/bill/mark-paid`,
      {},
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(markPaid.status).toBe(200);

    const [dbTableAfterPaid] = await db
      .select()
      .from(schema.restaurantTables)
      .where(eq(schema.restaurantTables.id, tableFirstFloorT4Id));
    expect(dbTableAfterPaid.isOccupied).toBe(false);

    const menuAfterPaid = await reqJson(baseUrl, "GET", `/api/menu/${restaurantSlug}`);
    expect(menuAfterPaid.body.tables.find((t: any) => t.id === tableFirstFloorT4Id).isOccupied).toBe(false);
  });

  it("includes restaurantSlug, sessionStatus, and tableId in GET /api/menu/customer/orders while preserving backward-compatible fields and null-session legacy orders", async () => {
    // Insert a legacy non-session order on T9
    const [legacyOrder] = await db
      .insert(schema.orders)
      .values({
        restaurantId,
        tableId: tableStandaloneT9Id,
        tableNumber: "T9",
        sessionId: null,
        customerName: "Meera",
        customerPhone: "919876501234",
        subtotal: 150,
        tax: 0,
        total: 150,
        status: "ready",
        paymentStatus: "paid",
      })
      .returning();

    await db
      .update(schema.restaurantTables)
      .set({ isOccupied: true })
      .where(eq(schema.restaurantTables.id, tableStandaloneT9Id));

    // Completing legacy order (sessionId === null) safely releases T9 when no open session holds it
    const completeLegacy = await reqJson(
      baseUrl,
      "PATCH",
      `/api/owner/orders/${legacyOrder.id}`,
      { status: "completed" },
      { Authorization: `Bearer ${ownerToken}` },
    );
    expect(completeLegacy.status).toBe(200);
    const [t9After] = await db
      .select()
      .from(schema.restaurantTables)
      .where(eq(schema.restaurantTables.id, tableStandaloneT9Id));
    expect(t9After.isOccupied).toBe(false);

    // Fetch customer orders for Customer A (9876543210) -> has closed session from previous test
    const custARes = await reqJson(baseUrl, "GET", `/api/menu/customer/orders?phone=9876543210`);
    expect(custARes.status).toBe(200);
    expect(custARes.body.length).toBeGreaterThanOrEqual(1);
    const firstOrder = custARes.body[0];
    expect(firstOrder.restaurantSlug).toBe(restaurantSlug);
    expect(firstOrder.restaurantName).toBe("Stage 1 Bistro");
    expect(firstOrder.sessionStatus).toBe("closed");
    expect(firstOrder.tableId).toBe(tableFirstFloorT4Id);
    expect(Array.isArray(firstOrder.items)).toBe(true);
    expect(firstOrder.sessionBill).toBeTruthy();

    // Fetch customer orders for Legacy customer (9876501234) -> sessionStatus is null
    const legacyCustRes = await reqJson(baseUrl, "GET", `/api/menu/customer/orders?phone=9876501234`);
    expect(legacyCustRes.status).toBe(200);
    expect(legacyCustRes.body).toHaveLength(1);
    expect(legacyCustRes.body[0].restaurantSlug).toBe(restaurantSlug);
    expect(legacyCustRes.body[0].sessionId).toBeNull();
    expect(legacyCustRes.body[0].sessionStatus).toBeNull();
    expect(legacyCustRes.body[0].tableId).toBe(tableStandaloneT9Id);
  });
});
