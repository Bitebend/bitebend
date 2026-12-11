import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Router as WouterRouter } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { Router as AppRouter } from "../App";
import { resolveOrderMenuUrl } from "../pages/OrderHistoryPage";

function makeJsonResponse(data: unknown, ok = true, status = 200): Response {
  const jsonText = JSON.stringify(data);
  return {
    ok,
    status,
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(jsonText),
    headers: new Headers({ "content-type": "application/json" }),
  } as unknown as Response;
}

const RESTAURANT_PAYLOAD = {
  restaurant: {
    id: 7,
    name: "Spice Garden",
    description: "Authentic South Indian",
    cuisineType: "south_indian",
    businessType: "restaurant",
    logoUrl: null,
    address: "1 Main Rd",
    city: "Pune",
    phone: "9999999999",
    taxPercent: 5,
    upiId: null,
    upiName: null,
    personalUpiEnabled: false,
    hasPaymentQr: false,
    extractedUpiId: null,
    extractedMerchantName: null,
    seatingLabel: "Table",
  },
  categories: [
    {
      id: 1,
      name: "Starters",
      displayOrder: 1,
      items: [
        {
          id: 11,
          name: "Masala Dosa",
          description: "Crispy dosa",
          price: 150,
          imageUrl: null,
          isVeg: true,
          isAvailable: true,
          categoryId: 1,
        },
      ],
    },
  ],
  tables: [{ id: 2, tableNumber: "T2", area: "Rooftop", isOccupied: false }],
  hotel: null,
};

const HOTEL_PAYLOAD = {
  restaurant: {
    id: 91,
    name: "Hotel Plazo",
    description: "Luxury Boutique Stay",
    cuisineType: null,
    businessType: "hotel",
    hotelOrderHandlingMode: "combined",
    logoUrl: null,
    address: "100 MG Road",
    city: "Jaipur",
    phone: "9888877777",
    taxPercent: 5,
    upiId: null,
    upiName: null,
    personalUpiEnabled: false,
    hasPaymentQr: false,
    extractedUpiId: null,
    extractedMerchantName: null,
    seatingLabel: "Table",
  },
  categories: [
    {
      id: 20,
      name: "All Day Dining",
      displayOrder: 1,
      serviceScope: "both",
      items: [
        {
          id: 201,
          name: "Club Sandwich",
          description: "Triple decker sandwich",
          price: 320,
          imageUrl: null,
          isVeg: true,
          isAvailable: true,
          categoryId: 20,
          serviceScope: "both",
        },
      ],
    },
  ],
  tables: [{ id: 5, tableNumber: "T5", area: "Lobby", isOccupied: false }],
  hotel: {
    enabled: true,
    otpRequired: false,
    orderHandlingMode: "combined",
    floors: [{ id: 1, name: "Floor 1", floorNumber: 1 }],
    rooms: [
      { id: 101, floorId: 1, floorName: "Floor 1", roomNumber: "101", roomType: "Deluxe", isOccupied: true, isPhoneLocked: false },
    ],
    complimentaryAmenities: [],
  },
};

function stubMenuFetch(extraHandler?: (url: string) => Response | null) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (extraHandler) {
      const custom = extraHandler(url);
      if (custom) return custom;
    }
    if (url.includes("/session-status")) {
      return makeJsonResponse({ locked: false });
    }
    if (url.includes("/hotel/rooms/101/check-access")) {
      return makeJsonResponse({
        allowed: true,
        otpRequired: false,
        stay: {
          id: 55,
          roomId: 101,
          floorId: 1,
          roomNumber: "101",
          floorName: "Floor 1",
          roomPhoneLock: false,
        },
      });
    }
    if (url.includes("/api/menu/hotel-plazo")) {
      return makeJsonResponse(HOTEL_PAYLOAD);
    }
    if (url.includes("/api/menu/spice-garden")) {
      return makeJsonResponse(RESTAURANT_PAYLOAD);
    }
    if (url.includes("/api/menu/customer/orders/segmented")) {
      return makeJsonResponse({
        currentOrders: [],
        recentOrders: [],
        historyOrders: [],
        counts: { current: 0, recent: 0, historyTotal: 0 },
        pagination: { page: 1, limit: 20, total: 0, totalPages: 1, hasMore: false },
      });
    }
    return makeJsonResponse({ error: "Not found" }, false, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Option B Hotel & Restaurant QR Menu Routing", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("1. Supports restaurant root route (/:restaurantSlug) and legacy restaurant routes (/menu/:slug, /menu/:slug/table/:id, /:slug/table/:id)", async () => {
    stubMenuFetch();

    // Canonical restaurant root route /:restaurantSlug
    const { hook: rootHook } = memoryLocation({ path: "/spice-garden", static: true });
    const u1 = render(
      <WouterRouter hook={rootHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() => expect(screen.getByText("Spice Garden")).toBeTruthy());
    expect(screen.getByText("Dine In")).toBeTruthy();
    expect(screen.getByText("Take Away")).toBeTruthy();
    u1.unmount();

    // Legacy restaurant routes
    for (const legacyPath of ["/menu/spice-garden", "/spice-garden/table/2", "/menu/spice-garden/table/2"]) {
      window.sessionStorage.clear();
      const { hook } = memoryLocation({ path: legacyPath, static: true });
      const u = render(
        <WouterRouter hook={hook}>
          <AppRouter />
        </WouterRouter>,
      );
      await waitFor(() => expect(screen.getByText("Spice Garden")).toBeTruthy());
      expect(screen.getByText("Take Away")).toBeTruthy();
      u.unmount();
    }
  });

  it("2. Supports canonical hotel common QR route (/hotel/:hotelSlug) with Room Service and Table Dine-in (no Take Away)", async () => {
    stubMenuFetch();

    const { hook } = memoryLocation({ path: "/hotel/hotel-plazo", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Hotel Plazo")).toBeTruthy());
    expect(screen.getByText("Room Service")).toBeTruthy();
    expect(screen.getByText("Table Dine-in")).toBeTruthy();
    expect(screen.queryByText("Take Away")).toBeNull();

    // Verify room selection works under /hotel/:hotelSlug
    fireEvent.click(screen.getByText("Room Service"));
    await waitFor(() => expect(screen.getByText("Floor 1")).toBeTruthy());
    fireEvent.click(screen.getByText("Floor 1"));
    await waitFor(() => expect(screen.getByText("Room 101")).toBeTruthy());
    fireEvent.click(screen.getByText("Room 101"));
    fireEvent.change(screen.getByPlaceholderText("10-digit mobile number"), {
      target: { value: "9876543210" },
    });
    fireEvent.click(screen.getByRole("button", { name: /View Menu/i }));
    await waitFor(() => expect(screen.getByText("Club Sandwich")).toBeTruthy());
  });

  it("3. Supports canonical hotel table QR route (/hotel/:hotelSlug/table/:tableId)", async () => {
    stubMenuFetch();

    const { hook } = memoryLocation({ path: "/hotel/hotel-plazo/table/5", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Hotel Plazo")).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/· Lobby/)).toBeTruthy());
    expect(screen.queryByText("Take Away")).toBeNull();
    const viewMenuBtn = screen.getByRole("button", { name: /View Menu/i }) as HTMLButtonElement;
    expect(viewMenuBtn.disabled).toBe(false);

    fireEvent.click(viewMenuBtn);
    await waitFor(() => expect(screen.getByText("Club Sandwich")).toBeTruthy());
  });

  it("4. Preserves legacy hotel QR routes (/menu/:slug, /:slug, /menu/:slug/table/:id, /:slug/table/:id)", async () => {
    stubMenuFetch();

    for (const legacyHotelPath of [
      "/menu/hotel-plazo",
      "/hotel-plazo",
      "/menu/hotel-plazo/table/5",
      "/hotel-plazo/table/5",
    ]) {
      window.sessionStorage.clear();
      const { hook } = memoryLocation({ path: legacyHotelPath, static: true });
      const u = render(
        <WouterRouter hook={hook}>
          <AppRouter />
        </WouterRouter>,
      );
      await waitFor(() => expect(screen.getByText("Hotel Plazo")).toBeTruthy());
      expect(screen.getByText("Room Service")).toBeTruthy();
      expect(screen.queryByText("Take Away")).toBeNull();
      u.unmount();
    }
  });

  it("5. Prevents non-hotel properties from rendering under /hotel/:slug and redirects to canonical /:slug", async () => {
    stubMenuFetch();

    // Static router: blocks rendering Spice Garden under /hotel/spice-garden
    const { hook: staticHook } = memoryLocation({ path: "/hotel/spice-garden", static: true });
    const u1 = render(
      <WouterRouter hook={staticHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() =>
      expect(screen.getByText(/This link is reserved for hotel properties/i)).toBeTruthy(),
    );
    expect(screen.queryByText("Masala Dosa")).toBeNull();
    u1.unmount();

    // Interactive router: redirects /hotel/spice-garden cleanly to /spice-garden
    const { hook: recHook, history } = memoryLocation({ path: "/hotel/spice-garden", record: true });
    render(
      <WouterRouter hook={recHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() => expect(screen.getByText("Spice Garden")).toBeTruthy());
    expect(history[history.length - 1]).toBe("/spice-garden");
    expect(screen.getByText("Take Away")).toBeTruthy();
  });

  it("6. Preserves /hotel/:slug routing across My Orders and Order History View Menu navigation", async () => {
    // Unit checks on resolveOrderMenuUrl
    expect(
      resolveOrderMenuUrl({
        restaurantSlug: "hotel-plazo",
        restaurantBusinessType: "hotel",
        tableId: null,
        tableNumber: "Room 101",
        sessionStatus: "active",
        orderMode: "room_service",
        sessionType: "room_service",
      }),
    ).toBe("/hotel/hotel-plazo?view=menu&mode=room_service");

    expect(
      resolveOrderMenuUrl({
        restaurantSlug: "hotel-plazo",
        restaurantBusinessType: "hotel",
        tableId: 5,
        tableNumber: "Lobby · T5",
        sessionStatus: "active",
        orderMode: "dine_in",
        sessionType: "dine_in",
      }),
    ).toBe("/hotel/hotel-plazo/table/5?view=menu&mode=dine_in");

    expect(
      resolveOrderMenuUrl({
        restaurantSlug: "hotel-plazo",
        restaurantBusinessType: "hotel",
        tableId: null,
        tableNumber: null,
        sessionStatus: "closed",
      }),
    ).toBe("/hotel/hotel-plazo");

    // End-to-end navigation: Hotel Menu -> My Orders -> View Menu returns to /hotel/hotel-plazo
    window.localStorage.setItem("ts_phone", "9876543210");
    stubMenuFetch((url) => {
      if (url.includes("/api/menu/customer/orders/segmented")) {
        return makeJsonResponse({
          currentOrders: [
            {
              id: 701,
              restaurantId: 91,
              restaurantSlug: "hotel-plazo",
              restaurantBusinessType: "hotel",
              restaurantName: "Hotel Plazo",
              customerName: "Asha",
              tableId: null,
              tableNumber: "Room 101",
              sessionId: 55,
              sessionStatus: "active",
              sessionType: "room_service",
              orderMode: "room_service",
              status: "ordered",
              paymentStatus: "unpaid",
              paymentVerificationStatus: null,
              paymentMethod: null,
              subtotal: 320,
              tax: 16,
              total: 336,
              createdAt: new Date().toISOString(),
              items: [{ id: 1, name: "Club Sandwich", quantity: 1, unitPrice: 320, isVeg: true }],
              restaurantUpiId: null,
              restaurantUpiName: null,
              restaurantPersonalUpiEnabled: false,
              restaurantHasPaymentQr: false,
              restaurantExtractedUpiId: null,
              restaurantExtractedMerchantName: null,
              restaurantSeatingLabel: "Table",
              sessionBill: null,
            },
          ],
          recentOrders: [],
          historyOrders: [],
          counts: { current: 1, recent: 0, historyTotal: 0 },
          pagination: { page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false },
        });
      }
      return null;
    });

    const { hook, history } = memoryLocation({ path: "/hotel/hotel-plazo", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Room Service")).toBeTruthy());
    fireEvent.click(screen.getByText("Room Service"));
    await waitFor(() => expect(screen.getByText("Floor 1")).toBeTruthy());
    fireEvent.click(screen.getByText("Floor 1"));
    await waitFor(() => expect(screen.getByText("Room 101")).toBeTruthy());
    fireEvent.click(screen.getByText("Room 101"));
    fireEvent.click(screen.getByRole("button", { name: /View Menu/i }));
    await waitFor(() => expect(screen.getByText("Club Sandwich")).toBeTruthy());

    // Open My Orders from MenuView header
    fireEvent.click(screen.getByRole("button", { name: /My Orders/i }));
    await waitFor(() => expect(screen.getByText("Current Orders")).toBeTruthy());
    expect(history[history.length - 1]).toContain("btype=hotel");

    // Card-level View Menu button routes back to /hotel/hotel-plazo?view=menu&mode=room_service
    const viewMenuButtons = screen.getAllByRole("button", { name: /View Menu/i });
    expect(viewMenuButtons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(viewMenuButtons[1]);
    await waitFor(() =>
      expect(history[history.length - 1]).toBe("/hotel/hotel-plazo?view=menu&mode=room_service"),
    );
  });
});
