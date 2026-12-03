import { useEffect, useState } from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Router as WouterRouter } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { Router as AppRouter } from "../App";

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

const ELIGIBLE_RESTAURANT = {
  id: 7,
  name: "Spice Garden",
  description: "Authentic South Indian",
  cuisineType: "south_indian",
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
  orderingEligible: true,
  eligibilityReason: null,
  unavailableMessage: null,
};

const BASE_CATEGORIES = [
  {
    id: 10,
    name: "Starters",
    displayOrder: 1,
    items: [
      {
        id: 101,
        name: "Masala Dosa",
        description: "Crispy dosa with masala",
        price: 150,
        imageUrl: null,
        isVeg: true,
        isAvailable: true,
        categoryId: 10,
      },
    ],
  },
];

describe("Stage 3 Frontend: Sidebar, Discovery Home, Cart Discard Guard & Segmented Orders", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("1. Discovery Home renders on / and navigates to menu on card action, while QR routes bypass discovery", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/restaurants/discover")) {
        return makeJsonResponse({
          mode: "all",
          total: 1,
          restaurants: [
            {
              id: 7,
              name: "Spice Garden",
              slug: "spice-garden",
              description: "Authentic South Indian",
              cuisineType: "South Indian",
              logoUrl: null,
              city: "Pune",
              locality: "Koregaon Park",
              address: "1 Main Rd",
              latitude: null,
              longitude: null,
              distanceKm: null,
              matchType: "all",
            },
          ],
        });
      }
      if (url.includes("/api/menu/spice-garden/session-status")) {
        return makeJsonResponse({ locked: false });
      }
      if (url.includes("/api/menu/spice-garden")) {
        return makeJsonResponse({
          restaurant: ELIGIBLE_RESTAURANT,
          categories: BASE_CATEGORIES,
          tables: [{ id: 12, tableNumber: "T4", area: "First Floor", isOccupied: false }],
        });
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook, history } = memoryLocation({ path: "/", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Discover Great Food Near You")).toBeTruthy());
    await waitFor(() => expect(screen.getByText("Spice Garden")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "View menu for Spice Garden" }));
    expect(history[history.length - 1]).toBe("/menu/spice-garden");
    await waitFor(() => expect(screen.getByText("Dine In")).toBeTruthy());
    expect(screen.queryByText("Discover Great Food Near You")).toBeNull();
  });

  it("2. Ineligible restaurant shows unavailable screen and blocks new ordering while letting user browse or view orders", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/restaurants/discover")) {
        return makeJsonResponse({ mode: "all", total: 0, restaurants: [] });
      }
      if (url.includes("/api/menu/paused-bistro")) {
        return makeJsonResponse({
          restaurant: {
            ...ELIGIBLE_RESTAURANT,
            id: 99,
            name: "Paused Bistro",
            orderingEligible: false,
            eligibilityReason: "zero_limit",
            unavailableMessage: "This restaurant is not currently accepting online orders.",
          },
          categories: [],
          tables: [],
        });
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook, history } = memoryLocation({ path: "/menu/paused-bistro", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Paused Bistro")).toBeTruthy());
    expect(screen.getByText("This restaurant is not currently accepting online orders.")).toBeTruthy();
    expect(screen.queryByText("ADD")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Browse Restaurants/i }));
    expect(history[history.length - 1]).toBe("/");
  });

  it("3. Sidebar drawer navigates cleanly when cart is empty and guards navigation with discard confirmation modal when cart is non-empty (no cart persistence)", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/menu/spice-garden/session-status")) {
        return makeJsonResponse({ locked: false });
      }
      if (url.includes("/api/menu/spice-garden")) {
        return makeJsonResponse({
          restaurant: ELIGIBLE_RESTAURANT,
          categories: BASE_CATEGORIES,
          tables: [],
        });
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
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const confirmSpy = vi.spyOn(window, "confirm").mockImplementation(() => true);
    const { hook, history } = memoryLocation({
      path: "/menu/spice-garden",
      record: true,
    });

    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Take Away")).toBeTruthy());
    fireEvent.click(screen.getByText("Take Away"));
    fireEvent.click(screen.getByRole("button", { name: /View Menu/i }));
    await waitFor(() => expect(screen.getByText("Masala Dosa")).toBeTruthy());

    // Add item to cart and confirm cart is NOT persisted to localStorage
    fireEvent.click(screen.getByRole("button", { name: "ADD" }));
    await waitFor(() => expect(screen.getByText(/View Cart/i)).toBeTruthy());
    const lsKeys = Object.keys(window.localStorage);
    expect(lsKeys.some((k) => k.toLowerCase().includes("cart"))).toBe(false);

    // Open sidebar and attempt to navigate -> confirmation modal must appear
    fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
    expect(screen.getByRole("navigation", { name: "Customer Navigation Drawer" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Current Orders/i }));

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText("Discard current cart?")).toBeTruthy();

    // Cancel -> stays on MenuPage with cart intact
    fireEvent.click(screen.getByRole("button", { name: "Stay on Menu" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(history[history.length - 1]).toContain("/menu/spice-garden");
    expect(screen.getByText(/View Cart/i)).toBeTruthy();

    // Open sidebar again -> confirm Discard & Leave -> navigates to /current-orders
    fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
    fireEvent.click(screen.getByRole("button", { name: /Current Orders/i }));
    fireEvent.click(screen.getByRole("button", { name: /Discard & Leave/i }));

    await waitFor(() => expect(history[history.length - 1]).toBe("/current-orders"));
    expect(screen.queryByRole("dialog")).toBeNull();

    // With empty cart on CurrentOrders, sidebar navigates directly without modal
    fireEvent.click(screen.getByRole("button", { name: "Open navigation menu" }));
    fireEvent.click(screen.getByRole("button", { name: /Scan QR/i }));
    await waitFor(() => expect(history[history.length - 1]).toBe("/scanner"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("4. Renders Current Orders, Recent Orders (max 10), Order History with Cancelled/Pay Failed/Rejected banners/pagination, and clears context on settled View Menu", async () => {
    window.localStorage.setItem("ts_phone", "9876543210");
    window.sessionStorage.setItem(
      "bb_order_ctx_paused-bistro",
      JSON.stringify({
        orderType: "dine_in",
        selectedArea: null,
        manualTableNumber: "T1",
        selectedTableId: 1,
        sourceUrlTableId: null,
        lastView: "menu",
      }),
    );

    const rejectedCurrentOrder = {
      id: 701,
      restaurantId: 7,
      restaurantSlug: "spice-garden",
      restaurantName: "Spice Garden",
      customerName: "Riya",
      tableId: 12,
      tableNumber: "T4",
      sessionId: 88,
      sessionStatus: "awaiting_payment",
      status: "completed",
      paymentStatus: "awaiting_verification",
      paymentVerificationStatus: "rejected",
      paymentMethod: "upi",
      subtotal: 180,
      tax: 0,
      total: 180,
      createdAt: "2026-11-28T10:00:00.000Z",
      classification: "current" as const,
      completedAt: null,
      items: [{ id: 1, name: "Masala Dosa", quantity: 1, unitPrice: 180, isVeg: true }],
      restaurantUpiId: null,
      restaurantUpiName: null,
      restaurantPersonalUpiEnabled: false,
      restaurantHasPaymentQr: false,
      restaurantExtractedUpiId: null,
      restaurantExtractedMerchantName: null,
      restaurantSeatingLabel: "Table",
      sessionBill: {
        id: 50,
        billNumber: "BILL-701",
        subtotal: 180,
        tax: 0,
        total: 180,
        status: "sent",
        generatedAt: "2026-11-28T10:05:00.000Z",
        sentAt: "2026-11-28T10:06:00.000Z",
        verifiedAt: "2026-11-28T10:07:00.000Z",
        allItems: [{ name: "Masala Dosa", quantity: 1, unitPrice: 180, isVeg: true }],
      },
    };

    const settledPausedOrder = {
      id: 650,
      restaurantId: 99,
      restaurantSlug: "paused-bistro",
      restaurantName: "Paused Bistro",
      customerName: "Riya",
      tableId: null,
      tableNumber: null,
      sessionId: 75,
      sessionStatus: "closed",
      status: "completed",
      paymentStatus: "paid",
      paymentVerificationStatus: "verified",
      paymentMethod: "upi",
      subtotal: 220,
      tax: 0,
      total: 220,
      createdAt: "2026-11-27T09:00:00.000Z",
      classification: "completed" as const,
      completedAt: "2026-11-29T12:00:00.000Z",
      items: [{ id: 2, name: "Idli Vada", quantity: 2, unitPrice: 110, isVeg: true }],
      restaurantUpiId: null,
      restaurantUpiName: null,
      restaurantPersonalUpiEnabled: false,
      restaurantHasPaymentQr: false,
      restaurantExtractedUpiId: null,
      restaurantExtractedMerchantName: null,
      restaurantSeatingLabel: "Table",
      sessionBill: null,
    };

    const cancelledOrder = {
      ...settledPausedOrder,
      id: 610,
      restaurantName: "Cancelled Cafe",
      restaurantSlug: "cancelled-cafe",
      status: "cancelled",
      paymentStatus: "paid",
      classification: "cancelled_or_failed" as const,
      completedAt: null,
    };

    const failedOrder = {
      ...settledPausedOrder,
      id: 611,
      restaurantName: "Failed Diner",
      restaurantSlug: "failed-diner",
      status: "payment_failed",
      paymentStatus: "unpaid",
      classification: "cancelled_or_failed" as const,
      completedAt: null,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/menu/customer/orders/segmented")) {
        const page = new URL(url, "http://localhost").searchParams.get("page") ?? "1";
        return makeJsonResponse({
          currentOrders: [rejectedCurrentOrder],
          recentOrders: [settledPausedOrder],
          historyOrders: page === "2" ? [failedOrder] : [cancelledOrder, settledPausedOrder],
          counts: { current: 1, recent: 1, historyTotal: 3 },
          pagination: {
            page: Number(page),
            limit: 20,
            total: 3,
            totalPages: 2,
            hasMore: page === "1",
          },
        });
      }
      if (url.includes("/api/menu/paused-bistro")) {
        return makeJsonResponse({
          restaurant: {
            ...ELIGIBLE_RESTAURANT,
            id: 99,
            name: "Paused Bistro",
            orderingEligible: false,
            unavailableMessage: "Paused right now.",
          },
          categories: [],
          tables: [],
        });
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook, history } = memoryLocation({ path: "/current-orders", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    // Current Orders shows rejectedCurrentOrder with Payment Rejected badge & expanded alert
    await waitFor(() => expect(screen.getByText("Spice Garden")).toBeTruthy());
    expect(screen.getByText("Payment Rejected")).toBeTruthy();
    fireEvent.click(screen.getByText("Spice Garden"));
    await waitFor(() =>
      expect(screen.getByText(/Payment proof could not be verified/i)).toBeTruthy(),
    );

    // Switch to History tab -> shows Cancelled badge & pagination
    fireEvent.click(screen.getByRole("tab", { name: /History/i }));
    await waitFor(() => expect(screen.getByText("Cancelled Cafe")).toBeTruthy());
    expect(screen.getByText("Cancelled")).toBeTruthy();

    // Next page -> shows Pay Failed
    fireEvent.click(screen.getByRole("button", { name: /Next/i }));
    await waitFor(() => expect(screen.getByText("Failed Diner")).toBeTruthy());
    expect(screen.getByText("Pay Failed")).toBeTruthy();

    // Switch to Recent (10) -> shows settled order from now-ineligible restaurant, NOT Cancelled/Pay Failed
    fireEvent.click(screen.getByRole("tab", { name: /Recent \(10\)/i }));
    await waitFor(() => expect(screen.getByText("Paused Bistro")).toBeTruthy());
    expect(screen.queryByText("Cancelled Cafe")).toBeNull();
    expect(screen.queryByText("Failed Diner")).toBeNull();

    // Clicking View Menu on settled order clears saved context and routes to /menu/paused-bistro
    const viewMenuButtons = screen.getAllByRole("button", { name: /View Menu/i });
    fireEvent.click(viewMenuButtons[viewMenuButtons.length - 1]);
    expect(window.sessionStorage.getItem("bb_order_ctx_paused-bistro")).toBeNull();
    await waitFor(() => expect(history[history.length - 1]).toBe("/menu/paused-bistro"));
  });

  it("5. Preserves manual phone lookup and loaded results across /current-orders, /recent-orders, /order-history, and browser Back/Forward without duplicate requests", async () => {
    function createBrowserHistoryHook(initialPath: string) {
      const entries = [initialPath];
      let index = 0;
      const listeners = new Set<() => void>();
      const notify = () => listeners.forEach((fn) => fn());

      const navigate = (to: string, opts?: { replace?: boolean }) => {
        if (opts?.replace) {
          entries[index] = to;
        } else {
          entries.splice(index + 1);
          entries.push(to);
          index = entries.length - 1;
        }
        notify();
      };

      const back = () => {
        if (index > 0) {
          index -= 1;
          window.dispatchEvent(new PopStateEvent("popstate"));
          notify();
        }
      };

      const forward = () => {
        if (index < entries.length - 1) {
          index += 1;
          window.dispatchEvent(new PopStateEvent("popstate"));
          notify();
        }
      };

      const useHook = () => {
        const [path, setPath] = useState(() => entries[index]);
        useEffect(() => {
          const listener = () => setPath(entries[index]);
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        }, []);
        return [path, navigate] as [string, typeof navigate];
      };

      return { hook: useHook, back, forward, currentPath: () => entries[index] };
    }

    const activeOrder = {
      id: 801,
      restaurantId: 7,
      restaurantSlug: "spice-garden",
      restaurantName: "Current Curry House",
      customerName: "Meera",
      tableId: 12,
      tableNumber: "T2",
      sessionId: 90,
      sessionStatus: "active",
      status: "preparing",
      paymentStatus: "unpaid",
      paymentVerificationStatus: null,
      paymentMethod: "upi",
      subtotal: 240,
      tax: 0,
      total: 240,
      createdAt: "2026-11-30T10:00:00.000Z",
      classification: "current" as const,
      completedAt: null,
      items: [{ id: 1, name: "Paneer Tikka", quantity: 1, unitPrice: 240, isVeg: true }],
      restaurantUpiId: null,
      restaurantUpiName: null,
      restaurantPersonalUpiEnabled: false,
      restaurantHasPaymentQr: false,
      restaurantExtractedUpiId: null,
      restaurantExtractedMerchantName: null,
      restaurantSeatingLabel: "Table",
      sessionBill: null,
    };

    const recentOrder = {
      ...activeOrder,
      id: 802,
      restaurantName: "Recent Dosa Corner",
      restaurantSlug: "recent-dosa-corner",
      sessionStatus: "closed",
      status: "completed",
      paymentStatus: "paid",
      classification: "completed" as const,
      completedAt: "2026-11-29T18:00:00.000Z",
    };

    const historyCancelledOrder = {
      ...activeOrder,
      id: 803,
      restaurantName: "History Archive Bistro",
      restaurantSlug: "history-archive-bistro",
      sessionStatus: "closed",
      status: "cancelled",
      paymentStatus: "unpaid",
      classification: "cancelled_or_failed" as const,
      completedAt: null,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/menu/customer/orders/segmented")) {
        return makeJsonResponse({
          currentOrders: [activeOrder],
          recentOrders: [recentOrder],
          historyOrders: [activeOrder, recentOrder, historyCancelledOrder],
          counts: { current: 1, recent: 1, historyTotal: 3 },
          pagination: { page: 1, limit: 20, total: 3, totalPages: 1, hasMore: false },
        });
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    // Ensure no ts_phone is stored in localStorage
    expect(window.localStorage.getItem("ts_phone")).toBeNull();

    const browser = createBrowserHistoryHook("/current-orders");
    render(
      <WouterRouter hook={browser.hook}>
        <AppRouter />
      </WouterRouter>,
    );

    // 1. Enter phone on /current-orders and submit search
    const phoneInput = screen.getByPlaceholderText("10-digit number") as HTMLInputElement;
    expect(phoneInput.value).toBe("");
    fireEvent.change(phoneInput, { target: { value: "9876543210" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    await waitFor(() => expect(screen.getByText("Current Curry House")).toBeTruthy());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem("ts_phone")).toBeNull();

    // 2. Navigate to /recent-orders via section tab
    fireEvent.click(screen.getByRole("tab", { name: /Recent \(10\)/i }));
    await waitFor(() => expect(browser.currentPath()).toBe("/recent-orders"));
    expect(screen.getByRole("heading", { name: "Recent Orders" })).toBeTruthy();
    expect((screen.getByPlaceholderText("10-digit number") as HTMLInputElement).value).toBe("9876543210");
    expect(screen.getByText("Recent Dosa Corner")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. Navigate to /order-history via section tab
    fireEvent.click(screen.getByRole("tab", { name: /History/i }));
    await waitFor(() => expect(browser.currentPath()).toBe("/order-history"));
    expect(screen.getByRole("heading", { name: "Order History" })).toBeTruthy();
    expect((screen.getByPlaceholderText("10-digit number") as HTMLInputElement).value).toBe("9876543210");
    expect(screen.getByText("History Archive Bistro")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 4. Navigate back to /current-orders via Current tab -> lookup state & result intact, still 1 API call
    fireEvent.click(screen.getByRole("tab", { name: /Current/i }));
    await waitFor(() => expect(browser.currentPath()).toBe("/current-orders"));
    expect(screen.getByRole("heading", { name: "Current Orders" })).toBeTruthy();
    expect((screen.getByPlaceholderText("10-digit number") as HTMLInputElement).value).toBe("9876543210");
    expect(screen.getByText("Current Curry House")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 5. Browser Back -> returns to /order-history, then Back -> /recent-orders, then Forward -> /order-history
    browser.back();
    await waitFor(() => expect(browser.currentPath()).toBe("/order-history"));
    expect(screen.getByRole("heading", { name: "Order History" })).toBeTruthy();
    expect((screen.getByPlaceholderText("10-digit number") as HTMLInputElement).value).toBe("9876543210");
    expect(screen.getByText("History Archive Bistro")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    browser.back();
    await waitFor(() => expect(browser.currentPath()).toBe("/recent-orders"));
    expect(screen.getByRole("heading", { name: "Recent Orders" })).toBeTruthy();
    expect((screen.getByPlaceholderText("10-digit number") as HTMLInputElement).value).toBe("9876543210");
    expect(screen.getByText("Recent Dosa Corner")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    browser.forward();
    await waitFor(() => expect(browser.currentPath()).toBe("/order-history"));
    expect(screen.getByRole("heading", { name: "Order History" })).toBeTruthy();
    expect((screen.getByPlaceholderText("10-digit number") as HTMLInputElement).value).toBe("9876543210");
    expect(screen.getByText("History Archive Bistro")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 6. Explicit Search/Refresh still hits API to fetch fresh state
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("6. Fresh page load without stored ts_phone does not restore stale in-memory lookup state", async () => {
    const fetchMock = vi.fn(async () =>
      makeJsonResponse({
        currentOrders: [
          {
            id: 901,
            restaurantId: 7,
            restaurantSlug: "spice-garden",
            restaurantName: "Session Only Spice",
            customerName: "Kiran",
            tableId: null,
            tableNumber: null,
            sessionId: null,
            sessionStatus: null,
            status: "ordered",
            paymentStatus: "unpaid",
            paymentVerificationStatus: null,
            paymentMethod: "cash",
            subtotal: 120,
            tax: 0,
            total: 120,
            createdAt: "2026-11-30T11:00:00.000Z",
            classification: "current",
            completedAt: null,
            items: [{ id: 1, name: "Vada", quantity: 1, unitPrice: 120, isVeg: true }],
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
        counts: { current: 1, recent: 0, historyTotal: 1 },
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    // First session: manual lookup without localStorage
    const { hook: firstHook } = memoryLocation({ path: "/current-orders", record: true });
    const firstRender = render(
      <WouterRouter hook={firstHook}>
        <AppRouter />
      </WouterRouter>,
    );

    fireEvent.change(screen.getByPlaceholderText("10-digit number"), {
      target: { value: "9876543210" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(screen.getByText("Session Only Spice")).toBeTruthy());
    expect(window.localStorage.getItem("ts_phone")).toBeNull();
    expect(window.sessionStorage.getItem("ts_phone")).toBeNull();

    // Unmount first instance and simulate fresh page load without ts_phone
    firstRender.unmount();

    const { hook: freshHook } = memoryLocation({ path: "/current-orders", record: true });
    render(
      <WouterRouter hook={freshHook}>
        <AppRouter />
      </WouterRouter>,
    );

    const freshInput = screen.getByPlaceholderText("10-digit number") as HTMLInputElement;
    expect(freshInput.value).toBe("");
    expect(screen.queryByText("Session Only Spice")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
