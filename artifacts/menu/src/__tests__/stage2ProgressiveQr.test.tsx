import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Router as WouterRouter } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { Router as AppRouter } from "../App";
import { parsePositiveTableId } from "../pages/MenuPage";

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

const BASE_RESTAURANT = {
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

const MIXED_TABLES = [
  { id: 1, tableNumber: "T4", area: "First Floor", isOccupied: false },
  { id: 2, tableNumber: "T4", area: "Rooftop", isOccupied: false },
  { id: 3, tableNumber: "T5", area: "First Floor", isOccupied: true },
  { id: 4, tableNumber: "T9", area: null, isOccupied: false },
];

describe("Stage 2A Progressive QR Ordering Flow", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("1 & 4. Fresh table-specific QR (/menu/:slug/table/:id and legacy /:slug/table/:id) preselects Dine-in + Area + Table and enables View Menu", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/session-status")) return makeJsonResponse({ locked: false });
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Canonical route /menu/spice-garden/table/2 (Rooftop · T4)
    const { hook } = memoryLocation({ path: "/menu/spice-garden/table/2", static: true });
    const u1 = render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Spice Garden")).toBeTruthy());
    await waitFor(() => expect(screen.getByText("Select Area")).toBeTruthy());

    const viewMenuBtn = screen.getByRole("button", { name: /view menu/i }) as HTMLButtonElement;
    expect(viewMenuBtn.disabled).toBe(false);
    expect(screen.getByText(/Your Table Number/)).toBeTruthy();
    expect(screen.getByText(/· Rooftop/)).toBeTruthy();
    u1.unmount();

    // Legacy route /spice-garden/table/4 (ungrouped T9 -> Other Tables)
    const { hook: legacyHook } = memoryLocation({ path: "/spice-garden/table/4", static: true });
    render(
      <WouterRouter hook={legacyHook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText(/· Other Tables/)).toBeTruthy());
    const legacyBtn = screen.getByRole("button", { name: /view menu/i }) as HTMLButtonElement;
    expect(legacyBtn.disabled).toBe(false);
  });

  it("2. Restaurant-specific QR (/menu/:slug and legacy /:slug) requires step-by-step selection before View Menu unlocks", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/session-status")) return makeJsonResponse({ locked: false });
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/spice-garden", static: true });
    const u1 = render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("How would you like to order?")).toBeTruthy());

    const viewMenuBtn = screen.getByRole("button", { name: /view menu/i }) as HTMLButtonElement;
    expect(viewMenuBtn.disabled).toBe(true);

    // Choose Dine In -> Area selector shown, View Menu still disabled
    fireEvent.click(screen.getByRole("button", { name: /dine in/i }));
    expect(screen.getByText("Select Area")).toBeTruthy();
    expect(viewMenuBtn.disabled).toBe(true);

    // Choose First Floor -> Table selector shown, View Menu still disabled until table clicked
    fireEvent.click(screen.getByRole("button", { name: "First Floor" }));
    expect(viewMenuBtn.disabled).toBe(true);

    // Choose T4 -> View Menu unlocks
    fireEvent.click(screen.getByRole("button", { name: "T4" }));
    expect(viewMenuBtn.disabled).toBe(false);
    u1.unmount();

    // Legacy /:slug route also starts cleanly on LandingView
    window.sessionStorage.clear();
    const { hook: legacyHook } = memoryLocation({ path: "/spice-garden", static: true });
    render(
      <WouterRouter hook={legacyHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() => expect(screen.getByText("How would you like to order?")).toBeTruthy());
  });

  it("3. URL tableId overrides stale savedContext (e.g. previous Take Away or different table in sessionStorage)", async () => {
    window.sessionStorage.setItem(
      "bb_order_ctx_spice-garden",
      JSON.stringify({
        orderType: "take_away",
        selectedArea: null,
        manualTableNumber: "",
        selectedTableId: null,
        sourceUrlTableId: null,
        lastView: "menu",
      }),
    );

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/session-status")) return makeJsonResponse({ locked: false });
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/spice-garden/table/2", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    // Must land on LandingView with Table 2 (Rooftop · T4) preselected, NOT stale take_away MenuView
    await waitFor(() => expect(screen.getByText("How would you like to order?")).toBeTruthy());
    expect(screen.getByText(/· Rooftop/)).toBeTruthy();
    const viewMenuBtn = screen.getByRole("button", { name: /view menu/i }) as HTMLButtonElement;
    expect(viewMenuBtn.disabled).toBe(false);
  });

  it("5. Switching to Take Away from Dine In / table QR clears table context and unlocks View Menu without Area/Table", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/session-status")) return makeJsonResponse({ locked: false });
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/spice-garden/table/2", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Select Area")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /take away/i }));
    expect(screen.queryByText("Select Area")).toBeNull();

    const viewMenuBtn = screen.getByRole("button", { name: /view menu/i }) as HTMLButtonElement;
    expect(viewMenuBtn.disabled).toBe(false);

    fireEvent.click(viewMenuBtn);
    await waitFor(() => expect(screen.getByText("Masala Dosa")).toBeTruthy());
    expect(screen.getByText("Take Away")).toBeTruthy();
  });

  it("6. Occupied tables remain visible, are disabled, and display exact label 'Occupied' (never '(busy)')", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/session-status")) return makeJsonResponse({ locked: false });
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/spice-garden", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("How would you like to order?")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /dine in/i }));
    fireEvent.click(screen.getByRole("button", { name: "First Floor" }));

    const occupiedBtn = screen.getByRole("button", { name: /T5/ }) as HTMLButtonElement;
    expect(occupiedBtn.disabled).toBe(true);
    expect(occupiedBtn.getAttribute("aria-disabled")).toBe("true");
    expect(occupiedBtn.textContent).toContain("Occupied");
    expect(occupiedBtn.textContent).not.toContain("(busy)");

    fireEvent.click(occupiedBtn);
    const viewMenuBtn = screen.getByRole("button", { name: /view menu/i }) as HTMLButtonElement;
    expect(viewMenuBtn.disabled).toBe(true);
  });

  it("7 & 9. Occupancy detected after initial load locks session cleanly and offers safe Choose Another Table & Switch to Take Away actions", async () => {
    let table2Occupied = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/session-status")) {
        if (table2Occupied && url.includes("tableId=2")) {
          return makeJsonResponse({ locked: true, lockType: "table_occupied" });
        }
        return makeJsonResponse({ locked: false });
      }
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES.map((t) => (t.id === 2 ? { ...t, isOccupied: table2Occupied } : t)),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/spice-garden/table/2", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /view menu/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /view menu/i }));

    await waitFor(() => expect(screen.getByText("Masala Dosa")).toBeTruthy());

    // Add item to cart, then Table 2 becomes occupied by another customer before opening Cart
    fireEvent.click(screen.getByRole("button", { name: /add/i }));
    table2Occupied = true;

    fireEvent.click(screen.getByText(/view cart/i));

    await waitFor(() => expect(screen.getByText("Table Currently Occupied")).toBeTruthy());
    expect(screen.queryByText("Your Cart")).toBeNull();
    expect(screen.getByRole("button", { name: "Choose Another Table" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch to Take Away" })).toBeTruthy();

    // Clicking Choose Another Table returns to LandingView with Table 2 disabled & Occupied
    fireEvent.click(screen.getByRole("button", { name: "Choose Another Table" }));
    await waitFor(() => expect(screen.getByText("How would you like to order?")).toBeTruthy());
    await waitFor(() => {
      const t4Rooftop = screen.getByRole("button", { name: /T4/ }) as HTMLButtonElement;
      expect(t4Rooftop.disabled).toBe(true);
      expect(t4Rooftop.textContent).toContain("Occupied");
    });

    // Can choose another available table (e.g. First Floor -> T4 id=1) and proceed
    fireEvent.click(screen.getByRole("button", { name: "First Floor" }));
    const t4FirstFloor = screen.getByRole("button", { name: "T4" }) as HTMLButtonElement;
    expect(t4FirstFloor.disabled).toBe(false);
    fireEvent.click(t4FirstFloor);
    fireEvent.click(screen.getByRole("button", { name: /view menu/i }));

    await waitFor(() => expect(screen.getByText("Masala Dosa")).toBeTruthy());
  });

  it("7b. Polling runs while on CartView and CheckoutView too and enforces bill_locked without bypass", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let sessionBillLocked = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/session-status")) {
        if (sessionBillLocked) {
          return makeJsonResponse({
            locked: true,
            lockType: "bill_locked",
            billStatus: "generated",
            billTotal: 315,
            billNumber: "BILL-101",
          });
        }
        return makeJsonResponse({ locked: false });
      }
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/spice-garden/table/1", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /view menu/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /view menu/i }));
    await waitFor(() => expect(screen.getByText("Masala Dosa")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /add/i }));
    fireEvent.click(screen.getByText(/view cart/i));
    await waitFor(() => expect(screen.getByText("Your Cart")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /proceed to checkout/i }));
    await waitFor(() => expect(screen.getByText("Checkout")).toBeTruthy());

    sessionBillLocked = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_500);
    });

    await waitFor(() => expect(screen.getByText("Bill Generated")).toBeTruthy());
    expect(screen.getByText("BILL-101")).toBeTruthy();
  });

  it("8. Occupancy changing immediately before View Menu blocks entry and marks table Occupied", async () => {
    let occupiedJustBeforeClick = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/session-status")) {
        if (occupiedJustBeforeClick) {
          return makeJsonResponse({ locked: true, lockType: "table_occupied" });
        }
        return makeJsonResponse({ locked: false });
      }
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/spice-garden", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("How would you like to order?")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /dine in/i }));
    fireEvent.click(screen.getByRole("button", { name: "First Floor" }));
    fireEvent.click(screen.getByRole("button", { name: "T4" }));

    occupiedJustBeforeClick = true;
    fireEvent.click(screen.getByRole("button", { name: /view menu/i }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/occupied/i));
    expect(screen.queryByText("Masala Dosa")).toBeNull();
    const t4Btn = screen.getByRole("button", { name: /T4/ }) as HTMLButtonElement;
    expect(t4Btn.disabled).toBe(true);
    expect(t4Btn.textContent).toContain("Occupied");
  });

  it("10. Tables without an area appear under 'Other Tables' and NEVER send 'Other Tables' as an area prefix", async () => {
    const postBodies: Array<Record<string, unknown>> = [];
    const sessionStatusUrls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/session-status")) {
        sessionStatusUrls.push(url);
        return makeJsonResponse({ locked: false });
      }
      if (url.includes("/orders") && init?.method === "POST") {
        postBodies.push(JSON.parse(String(init.body)));
        return makeJsonResponse({ id: 901, items: [{ name: "Masala Dosa", quantity: 1, unitPrice: 150, isVeg: true }] }, true, 201);
      }
      if (url.includes("/messaging-handoff")) {
        return makeJsonResponse({ ok: true });
      }
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/spice-garden", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("How would you like to order?")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /dine in/i }));
    expect(screen.getByRole("button", { name: "Other Tables" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Other Tables" }));
    fireEvent.click(screen.getByRole("button", { name: "T9" }));
    fireEvent.click(screen.getByRole("button", { name: /view menu/i }));

    await waitFor(() => expect(screen.getByText("Masala Dosa")).toBeTruthy());
    expect(sessionStatusUrls.some((u) => u.includes("Other"))).toBe(false);

    // Place order and verify payload tableNumber is "T9" (not "Other Tables · T9")
    fireEvent.click(screen.getByRole("button", { name: /add/i }));
    fireEvent.click(screen.getByText(/view cart/i));
    await waitFor(() => expect(screen.getByText("Your Cart")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /proceed to checkout/i }));

    fireEvent.change(screen.getByPlaceholderText("Rahul Sharma"), { target: { value: "Riya" } });
    fireEvent.change(screen.getByPlaceholderText("10-digit number"), { target: { value: "9876543210" } });
    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => expect(postBodies.length).toBe(1));
    expect(postBodies[0].tableId).toBe(4);
    expect(postBodies[0].tableNumber).toBe("T9");
  });

  it("11 & 15. Same-named tables in different Areas resolve via stable table IDs and complete Dine-In ordering accurately", async () => {
    const postBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/session-status")) return makeJsonResponse({ locked: false });
      if (url.includes("/orders") && init?.method === "POST") {
        postBodies.push(JSON.parse(String(init.body)));
        return makeJsonResponse({ id: 902, items: [{ name: "Masala Dosa", quantity: 1, unitPrice: 150, isVeg: true }] }, true, 201);
      }
      if (url.includes("/messaging-handoff")) return makeJsonResponse({ ok: true });
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/spice-garden", static: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("How would you like to order?")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /dine in/i }));
    fireEvent.click(screen.getByRole("button", { name: "Rooftop" }));
    fireEvent.click(screen.getByRole("button", { name: "T4" }));
    fireEvent.click(screen.getByRole("button", { name: /view menu/i }));

    await waitFor(() => expect(screen.getByText("Masala Dosa")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /add/i }));
    fireEvent.click(screen.getByText(/view cart/i));
    await waitFor(() => expect(screen.getByText("Your Cart")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /proceed to checkout/i }));

    fireEvent.change(screen.getByPlaceholderText("Rahul Sharma"), { target: { value: "Aarav" } });
    fireEvent.change(screen.getByPlaceholderText("10-digit number"), { target: { value: "9876543210" } });
    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => expect(postBodies.length).toBe(1));
    expect(postBodies[0].tableId).toBe(2);
    expect(postBodies[0].tableNumber).toBe("Rooftop · T4");
    await waitFor(() => expect(screen.getByText(/Order Placed/i)).toBeTruthy());
  });

  it("12. Refreshing during LandingView selection preserves in-progress selection without forcing MenuView prematurely", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/session-status")) return makeJsonResponse({ locked: false });
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook: h1 } = memoryLocation({ path: "/menu/spice-garden", static: true });
    const firstMount = render(
      <WouterRouter hook={h1}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("How would you like to order?")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /dine in/i }));
    fireEvent.click(screen.getByRole("button", { name: "Rooftop" }));
    fireEvent.click(screen.getByRole("button", { name: "T4" }));
    firstMount.unmount();

    // Simulate full browser reload on /menu/spice-garden
    const { hook: h2 } = memoryLocation({ path: "/menu/spice-garden", static: true });
    render(
      <WouterRouter hook={h2}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("How would you like to order?")).toBeTruthy());
    expect(screen.getByText(/· Rooftop/)).toBeTruthy();
    const viewMenuBtn = screen.getByRole("button", { name: /view menu/i }) as HTMLButtonElement;
    expect(viewMenuBtn.disabled).toBe(false);
  });

  it("13. Browser Back/Forward navigation between Table QR and Restaurant QR resets mismatched table context cleanly", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/session-status")) return makeJsonResponse({ locked: false });
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook, navigate } = memoryLocation({ path: "/menu/spice-garden/table/2", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText(/· Rooftop/)).toBeTruthy());

    // Navigate back to restaurant QR /menu/spice-garden
    act(() => {
      navigate("/menu/spice-garden");
    });

    await waitFor(() => {
      const btn = screen.getByRole("button", { name: /view menu/i }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    });
    expect(screen.queryByText(/· Rooftop/)).toBeNull();

    // Navigate forward again to /menu/spice-garden/table/2
    act(() => {
      navigate("/menu/spice-garden/table/2");
    });

    await waitFor(() => expect(screen.getByText(/· Rooftop/)).toBeTruthy());
    const btnAgain = screen.getByRole("button", { name: /view menu/i }) as HTMLButtonElement;
    expect(btnAgain.disabled).toBe(false);
  });

  it("14. Invalid or malformed QR codes show safe error states and never resolve NaN or non-existent tables", async () => {
    expect(parsePositiveTableId("abc")).toEqual({ valid: false, value: null });
    expect(parsePositiveTableId("12abc")).toEqual({ valid: false, value: null });
    expect(parsePositiveTableId("0")).toEqual({ valid: false, value: null });
    expect(parsePositiveTableId("-5")).toEqual({ valid: false, value: null });
    expect(parsePositiveTableId("12")).toEqual({ valid: true, value: 12 });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/menu/missing-rest")) {
        return makeJsonResponse({ error: "Restaurant not found" }, false, 404);
      }
      if (url.includes("/session-status")) return makeJsonResponse({ locked: false });
      return makeJsonResponse({
        restaurant: BASE_RESTAURANT,
        categories: BASE_CATEGORIES,
        tables: MIXED_TABLES,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Malformed table ID
    const { hook: malformedHook } = memoryLocation({ path: "/menu/spice-garden/table/12abc", static: true });
    const u1 = render(
      <WouterRouter hook={malformedHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Invalid table QR/i));
    expect((screen.getByRole("button", { name: /view menu/i }) as HTMLButtonElement).disabled).toBe(true);
    u1.unmount();

    // Unknown table ID
    const { hook: unknownTblHook } = memoryLocation({ path: "/menu/spice-garden/table/9999?view=menu&mode=dine_in", static: true });
    const u2 = render(
      <WouterRouter hook={unknownTblHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/invalid or no longer exists/i));
    expect(screen.queryByText("Masala Dosa")).toBeNull();
    u2.unmount();

    // Unknown restaurant 404
    const { hook: unknownRestHook } = memoryLocation({ path: "/menu/missing-rest", static: true });
    render(
      <WouterRouter hook={unknownRestHook}>
        <AppRouter />
      </WouterRouter>,
    );
    await waitFor(() => expect(screen.getByText("Menu Unavailable")).toBeTruthy());
    expect(screen.getByText("Restaurant not found")).toBeTruthy();
  });
});
