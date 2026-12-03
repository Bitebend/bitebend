import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Router as WouterRouter } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { Router as AppRouter } from "../App";
import OrderHistoryPage, { resolveOrderMenuUrl } from "../pages/OrderHistoryPage";
import { formatQualifiedTableNumber } from "../pages/MenuPage";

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

describe("Stage 1 Frontend Foundation: Wouter Route Precedence & OrderHistory Navigation", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders ScannerPage on /scanner instead of shadowing it with /:restaurantId", () => {
    const { hook } = memoryLocation({ path: "/scanner", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    expect(screen.getByText("QR Scanner")).toBeTruthy();
    expect(screen.getByText("Scanner coming soon")).toBeTruthy();
  });

  it("renders HomePage on /restaurant and DiscoveryHomePage on / without shadowing", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeJsonResponse({ mode: "all", total: 0, restaurants: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { hook: restHook } = memoryLocation({ path: "/restaurant", static: true });
    const { unmount } = render(
      <WouterRouter hook={restHook}>
        <AppRouter />
      </WouterRouter>,
    );
    expect(screen.getByText("Restaurant Platform")).toBeTruthy();
    unmount();

    const { hook: homeHook } = memoryLocation({ path: "/", static: true });
    render(
      <WouterRouter hook={homeHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() =>
      expect(screen.getByText("Discover Great Food Near You")).toBeTruthy(),
    );
  });

  it("preserves /menu, /menu/:restaurantId, /menu/:restaurantId/table/:tableId, and legacy /:restaurantId routes", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      makeJsonResponse({
        restaurant: {
          id: 7,
          name: "Spice Garden",
          description: null,
          cuisineType: "Indian",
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
        categories: [],
        tables: [{ id: 12, tableNumber: "T4", area: "First Floor", isOccupied: true }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    // /menu static route
    const { hook: menuHook } = memoryLocation({ path: "/menu", static: true });
    const u1 = render(
      <WouterRouter hook={menuHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() => expect(screen.getByText("Invalid restaurant")).toBeTruthy());
    u1.unmount();

    // /menu/spice-garden
    const { hook: slugHook } = memoryLocation({ path: "/menu/spice-garden", static: true });
    const u2 = render(
      <WouterRouter hook={slugHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() => expect(screen.getByText("Spice Garden")).toBeTruthy());
    u2.unmount();

    // /menu/spice-garden/table/12
    const { hook: tableHook } = memoryLocation({ path: "/menu/spice-garden/table/12", static: true });
    const u3 = render(
      <WouterRouter hook={tableHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() => expect(screen.getByText("Spice Garden")).toBeTruthy());
    u3.unmount();

    // Legacy /:restaurantId
    const { hook: legacyHook } = memoryLocation({ path: "/spice-garden", static: true });
    render(
      <WouterRouter hook={legacyHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() => expect(screen.getByText("Spice Garden")).toBeTruthy());
  });

  it("navigates from OrderCard View Menu directly to verified restaurantSlug and avoids window.history.back() when backUrl is missing", async () => {
    window.localStorage.setItem("ts_phone", "9876543210");
    const historyBackSpy = vi.spyOn(window.history, "back").mockImplementation(() => {});

    const fetchMock = vi.fn().mockResolvedValue(
      makeJsonResponse([
        {
          id: 501,
          restaurantId: 7,
          restaurantSlug: "spice-garden",
          restaurantName: "Spice Garden",
          customerName: "Aarav",
          tableId: 12,
          tableNumber: "First Floor · T4",
          sessionId: 99,
          sessionStatus: "active",
          status: "ordered",
          paymentStatus: "unpaid",
          paymentVerificationStatus: null,
          paymentMethod: null,
          subtotal: 300,
          tax: 15,
          total: 315,
          createdAt: "2026-11-27T08:00:00.000Z",
          items: [{ id: 1, name: "Masala Dosa", quantity: 2, unitPrice: 150, isVeg: true }],
          restaurantUpiId: null,
          restaurantUpiName: null,
          restaurantPersonalUpiEnabled: false,
          restaurantHasPaymentQr: false,
          restaurantExtractedUpiId: null,
          restaurantExtractedMerchantName: null,
          restaurantSeatingLabel: "Table",
          sessionBill: null,
        },
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { hook, navigate } = memoryLocation({ path: "/my-orders", record: true });
    const navCalls: string[] = [];
    const wrappedHook = () => {
      const [loc, setLoc] = hook();
      return [
        loc,
        (to: string, opts?: any) => {
          navCalls.push(to);
          setLoc(to, opts);
        },
      ] as [string, typeof navigate];
    };

    render(
      <WouterRouter hook={wrappedHook}>
        <OrderHistoryPage />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Spice Garden")).toBeTruthy());

    // Header View Menu (no ?rid= in URL) falls back safely to "/" without window.history.back()
    const headerViewMenuBtn = screen.getByLabelText("View Menu");
    fireEvent.click(headerViewMenuBtn);
    expect(historyBackSpy).not.toHaveBeenCalled();
    expect(navCalls[0]).toBe("/");

    // Re-open /my-orders and click card-level View Menu button
    navigate("/my-orders");
    const allViewMenuButtons = screen.getAllByRole("button", { name: /view menu/i });
    expect(allViewMenuButtons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(allViewMenuButtons[1]);

    expect(historyBackSpy).not.toHaveBeenCalled();
    expect(navCalls[navCalls.length - 1]).toBe(
      "/menu/spice-garden/table/12?view=menu&mode=dine_in",
    );
  });

  it("resolveOrderMenuUrl never fabricates slugs and formatQualifiedTableNumber preserves area", () => {
    expect(
      resolveOrderMenuUrl({
        restaurantSlug: null,
        tableId: 12,
        tableNumber: "T4",
        sessionStatus: "active",
      }),
    ).toBe("/");

    expect(
      resolveOrderMenuUrl({
        restaurantSlug: "spice-garden",
        tableId: 12,
        tableNumber: "First Floor · T4",
        sessionStatus: "closed",
      }),
    ).toBe("/menu/spice-garden");

    expect(
      resolveOrderMenuUrl({
        restaurantSlug: "spice-garden",
        tableId: null,
        tableNumber: null,
        sessionStatus: "active",
      }),
    ).toBe("/menu/spice-garden?view=menu&mode=take_away");

    expect(formatQualifiedTableNumber("First Floor", "T4")).toBe("First Floor · T4");
    expect(formatQualifiedTableNumber(null, "T4")).toBe("T4");
    expect(formatQualifiedTableNumber("First Floor", "")).toBeNull();
  });
});
