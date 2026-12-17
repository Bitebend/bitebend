import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Router as WouterRouter } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { Router as AppRouter } from "../App";
import { resolveOrderMenuUrl } from "../pages/OrderHistoryPage";
import {
  formatHotelRoomLabel,
  getSavedOrderContext,
  saveOrderContext,
  toTenDigitIndianPhone,
} from "../pages/menu/utils";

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

const HOTEL_RESTAURANT = {
  id: 88,
  name: "Grand Horizon Hotel",
  description: "Luxury dining & room service",
  cuisineType: "multi_cuisine",
  logoUrl: null,
  address: "25 Residency Rd",
  city: "Bengaluru",
  phone: "9988776655",
  taxPercent: 5,
  upiId: null,
  upiName: null,
  personalUpiEnabled: false,
  hasPaymentQr: false,
  extractedUpiId: null,
  extractedMerchantName: null,
  seatingLabel: "Table",
  businessType: "hotel" as const,
  hotelOrderHandlingMode: "combined" as const,
  orderingEligible: true,
  eligibilityReason: null,
  unavailableMessage: null,
};

const ORDINARY_RESTAURANT = {
  ...HOTEL_RESTAURANT,
  id: 77,
  name: "City Bistro",
  businessType: "restaurant" as const,
};

const HOTEL_MENU_DATA = {
  restaurant: HOTEL_RESTAURANT,
  categories: [
    {
      id: 1,
      name: "All Day",
      displayOrder: 1,
      items: [
        {
          id: 501,
          name: "Club Sandwich",
          description: "Toasted triple decker",
          price: 250,
          imageUrl: null,
          isVeg: true,
          isAvailable: true,
          categoryId: 1,
        },
      ],
    },
  ],
  tables: [{ id: 10, tableNumber: "T1", area: "Lobby", isOccupied: false }],
  hotel: {
    otpRequired: false,
    floors: [{ id: 1, name: "Floor 2", floorNumber: 2 }],
    rooms: [
      { id: 201, floorId: 1, roomNumber: "201", roomType: "Suite", isOccupied: true, roomPhoneLock: true },
      { id: 202, floorId: 1, roomNumber: "202", roomType: "Deluxe", isOccupied: false, roomPhoneLock: false },
    ],
  },
  verifiedPhoneMasked: null,
};

describe("Hotel Room Service Customer Frontend", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("1. Preserves room_service helpers, phone conversion, and common-QR order return URLs", () => {
    expect(toTenDigitIndianPhone("919876543210")).toBe("9876543210");
    expect(formatHotelRoomLabel("201", "Floor 2")).toBe("Room Service · Floor 2 · Room 201");

    saveOrderContext("grand-horizon", {
      orderType: "room_service",
      selectedArea: null,
      manualTableNumber: "",
      selectedTableId: null,
      selectedFloorId: 1,
      selectedRoomId: 201,
      selectedRoomNumber: "201",
      selectedFloorName: "Floor 2",
      lastView: "menu",
    });

    const saved = getSavedOrderContext("grand-horizon");
    expect(saved).toMatchObject({
      orderType: "room_service",
      selectedFloorId: 1,
      selectedRoomId: 201,
      selectedRoomNumber: "201",
      selectedFloorName: "Floor 2",
      lastView: "menu",
    });

    const returnUrl = resolveOrderMenuUrl({
      restaurantSlug: "grand-horizon",
      tableId: null,
      tableNumber: "Room 201",
      sessionStatus: "active",
      orderMode: "room_service",
      sessionType: "room_service",
    });
    expect(returnUrl).toBe("/hotel/grand-horizon?view=menu&mode=room_service");
    expect(returnUrl).not.toContain("201");
  });

  it("2. Ordinary restaurants do NOT display Room Service option", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/menu/city-bistro")) {
        return makeJsonResponse({
          restaurant: ORDINARY_RESTAURANT,
          categories: HOTEL_MENU_DATA.categories,
          tables: HOTEL_MENU_DATA.tables,
          hotel: null,
        });
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/city-bistro", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Dine In")).toBeTruthy());
    expect(screen.getByText("Take Away")).toBeTruthy();
    expect(screen.queryByText("Room Service")).toBeNull();
  });

  it("3. Hotel Room Service default non-OTP flow: Floor -> Room -> Guest Mobile Number -> Check Access -> Checkout -> Place Order", async () => {
    const otpCalls: string[] = [];
    const checkAccessBodies: Array<Record<string, unknown>> = [];
    const orderPosts: Array<{ body: any; headers: Record<string, string> }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/hotel/verify-phone/")) {
        otpCalls.push(url);
        return makeJsonResponse({ ok: false, code: "HOTEL_OTP_DISABLED" }, false, 403);
      }
      if (url.includes("/hotel/rooms/201/check-access")) {
        checkAccessBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return makeJsonResponse({
          allowed: true,
          otpRequired: false,
          stay: {
            id: 55,
            roomId: 201,
            floorId: 1,
            roomNumber: "201",
            floorName: "Floor 2",
            roomPhoneLock: true,
          },
        });
      }
      if (url.includes("/api/menu/88/orders")) {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        orderPosts.push({
          body: JSON.parse(String(init?.body ?? "{}")),
          headers: hdrs,
        });
        return makeJsonResponse({
          id: 9001,
          total: 263,
          orderMode: "room_service",
          roomNumber: "201",
          floorName: "Floor 2",
          items: [{ name: "Club Sandwich", quantity: 1, unitPrice: 250, isVeg: true }],
        }, true, 201);
      }
      if (url.includes("/api/menu/grand-horizon")) {
        return makeJsonResponse(HOTEL_MENU_DATA);
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/grand-horizon", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Room Service")).toBeTruthy());
    fireEvent.click(screen.getByText("Room Service"));

    await waitFor(() => expect(screen.getByText("Floor 2")).toBeTruthy());
    fireEvent.click(screen.getByText("Floor 2"));

    await waitFor(() => expect(screen.getByText("Room 201")).toBeTruthy());
    const vacantBtn = screen.getByRole("button", { name: /Room 202/i }) as HTMLButtonElement;
    expect(vacantBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Room 201/i }));

    // Direct phone input shown; OTP prompts and buttons must be absent
    expect(screen.getByText("Guest Mobile Number *")).toBeTruthy();
    expect(screen.queryByText(/Verify Guest Mobile \(OTP\)/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Send OTP/i })).toBeNull();

    fireEvent.change(screen.getByPlaceholderText("10-digit mobile number"), {
      target: { value: "9876543210" },
    });

    // Continue to Menu directly (calls check-access with entered phone)
    fireEvent.click(screen.getByRole("button", { name: /View Menu/i }));
    await waitFor(() => expect(screen.getByText("Club Sandwich")).toBeTruthy());
    expect(checkAccessBodies).toHaveLength(1);
    expect(checkAccessBodies[0]).toEqual({ phone: "9876543210" });
    expect(otpCalls).toHaveLength(0);
    expect(screen.getByText("Room Service · 201")).toBeTruthy();

    // Add item -> View Cart -> Checkout
    fireEvent.click(screen.getByRole("button", { name: "ADD" }));
    await waitFor(() => expect(screen.getByText(/View Cart/i)).toBeTruthy());
    fireEvent.click(screen.getByText(/View Cart/i));

    await waitFor(() => expect(screen.getByRole("button", { name: /Proceed to Checkout/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Proceed to Checkout/i }));

    // Checkout shows Room-Locked Phone (not OTP Verified) and preserves entered phone
    await waitFor(() => expect(screen.getByText("Room-Locked Phone")).toBeTruthy());
    expect(screen.queryByText("OTP Verified")).toBeNull();
    const phoneField = screen.getByPlaceholderText("10-digit number") as HTMLInputElement;
    expect(phoneField.value).toBe("9876543210");

    fireEvent.change(screen.getByPlaceholderText("Rahul Sharma"), {
      target: { value: "Rohan" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Place Order/i }));

    await waitFor(() => expect(orderPosts).toHaveLength(1));
    expect(orderPosts[0].body).toMatchObject({
      orderMode: "room_service",
      hotelRoomId: 201,
      customerName: "Rohan",
      customerPhone: "9876543210",
    });
    expect(orderPosts[0].headers["x-customer-phone-token"]).toBeUndefined();
    expect(otpCalls).toHaveLength(0);
  });

  it("4. Preserves OTP verification UI when hotel.otpRequired=true flag is enabled", async () => {
    const orderPosts: Array<{ body: any; headers: Record<string, string> }> = [];
    const HOTEL_OTP_MENU_DATA = {
      ...HOTEL_MENU_DATA,
      hotel: {
        ...HOTEL_MENU_DATA.hotel,
        otpRequired: true,
      },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/hotel/verify-phone/request-otp")) {
        return makeJsonResponse({
          ok: true,
          challengeId: "chal-uuid-1",
          maskedPhone: "******3210",
          deliveryStatus: "delivered",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }, true, 201);
      }
      if (url.includes("/hotel/verify-phone/confirm")) {
        return makeJsonResponse({
          ok: true,
          verifiedPhone: "919876543210",
          maskedPhone: "******3210",
          verificationToken: "proof-token-abc",
          activeStay: {
            id: 55,
            roomId: 201,
            floorId: 1,
            roomNumber: "201",
            floorName: "Floor 2",
            roomPhoneLock: true,
            checkedInAt: new Date().toISOString(),
          },
          roomAccess: { allowed: true },
        });
      }
      if (url.includes("/hotel/rooms/201/check-access")) {
        return makeJsonResponse({
          allowed: true,
          otpRequired: true,
          stay: {
            id: 55,
            roomId: 201,
            floorId: 1,
            roomNumber: "201",
            floorName: "Floor 2",
            roomPhoneLock: true,
          },
        });
      }
      if (url.includes("/api/menu/88/orders")) {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        orderPosts.push({
          body: JSON.parse(String(init?.body ?? "{}")),
          headers: hdrs,
        });
        return makeJsonResponse({
          id: 9002,
          total: 263,
          orderMode: "room_service",
          roomNumber: "201",
          floorName: "Floor 2",
          items: [{ name: "Club Sandwich", quantity: 1, unitPrice: 250, isVeg: true }],
        }, true, 201);
      }
      if (url.includes("/api/menu/grand-horizon")) {
        return makeJsonResponse(HOTEL_OTP_MENU_DATA);
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/grand-horizon", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Room Service")).toBeTruthy());
    fireEvent.click(screen.getByText("Room Service"));

    await waitFor(() => expect(screen.getByText("Floor 2")).toBeTruthy());
    fireEvent.click(screen.getByText("Floor 2"));

    await waitFor(() => expect(screen.getByText("Room 201")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Room 201/i }));

    // Request and confirm OTP
    fireEvent.change(screen.getByPlaceholderText("10-digit mobile number"), {
      target: { value: "9876543210" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Send OTP/i }));

    await waitFor(() => expect(screen.getByPlaceholderText("Enter OTP")).toBeTruthy());
    fireEvent.change(screen.getByPlaceholderText("Enter OTP"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Verify$/i }));

    await waitFor(() => expect(screen.getByText(/Verified Mobile/i)).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /View Menu/i }));
    await waitFor(() => expect(screen.getByText("Club Sandwich")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "ADD" }));
    await waitFor(() => expect(screen.getByText(/View Cart/i)).toBeTruthy());
    fireEvent.click(screen.getByText(/View Cart/i));

    await waitFor(() => expect(screen.getByRole("button", { name: /Proceed to Checkout/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Proceed to Checkout/i }));

    await waitFor(() => expect(screen.getByText("OTP Verified")).toBeTruthy());
    const phoneField = screen.getByPlaceholderText("10-digit number") as HTMLInputElement;
    expect(phoneField.readOnly).toBe(true);
    expect(phoneField.value).toBe("9876543210");

    fireEvent.change(screen.getByPlaceholderText("Rahul Sharma"), {
      target: { value: "Rohan" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Place Order/i }));

    await waitFor(() => expect(orderPosts).toHaveLength(1));
    expect(orderPosts[0].headers["x-customer-phone-token"]).toBe("proof-token-abc");
  });

  it("5. Hotel Dine-In in default non-OTP mode allows linking to active hotel stay via mobile number", async () => {
    const orderPosts: Array<{ body: any; headers: Record<string, string> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/session-status")) {
        return makeJsonResponse({ locked: false });
      }
      if (url.includes("/api/menu/88/orders")) {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        orderPosts.push({
          body: JSON.parse(String(init?.body ?? "{}")),
          headers: hdrs,
        });
        return makeJsonResponse({
          id: 9003,
          total: 263,
          orderMode: "dine_in",
          tableNumber: "Lobby · T1",
          items: [{ name: "Club Sandwich", quantity: 1, unitPrice: 250, isVeg: true }],
        }, true, 201);
      }
      if (url.includes("/api/menu/grand-horizon")) {
        return makeJsonResponse(HOTEL_MENU_DATA);
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/grand-horizon", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Table Dine-in")).toBeTruthy());
    expect(screen.queryByText("Take Away")).toBeNull();
    fireEvent.click(screen.getByText("Table Dine-in"));
    await waitFor(() => expect(screen.getByText("Lobby")).toBeTruthy());
    fireEvent.click(screen.getByText("Lobby"));
    await waitFor(() => expect(screen.getByText("T1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "T1" }));

    fireEvent.click(screen.getByRole("button", { name: /View Menu/i }));
    await waitFor(() => expect(screen.getByText("Club Sandwich")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "ADD" }));
    await waitFor(() => expect(screen.getByText(/View Cart/i)).toBeTruthy());
    fireEvent.click(screen.getByText(/View Cart/i));
    await waitFor(() => expect(screen.getByRole("button", { name: /Proceed to Checkout/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Proceed to Checkout/i }));

    await waitFor(() => expect(screen.getByText("Link to my hotel stay")).toBeTruthy());
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByPlaceholderText("Rahul Sharma"), {
      target: { value: "Guest Dine" },
    });
    fireEvent.change(screen.getByPlaceholderText("10-digit number"), {
      target: { value: "9876543210" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Place Order/i }));

    await waitFor(() => expect(orderPosts).toHaveLength(1));
    expect(orderPosts[0].body).toMatchObject({
      orderMode: "dine_in",
      linkToHotelStay: true,
      customerPhone: "9876543210",
    });
    expect(orderPosts[0].headers["x-customer-phone-token"]).toBeUndefined();
  });

  it("6. Passes mode parameter to /session-status and surfaces 409 STAY_SESSION_CONFLICT clearly", async () => {
    const sessionStatusUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/session-status")) {
        sessionStatusUrls.push(url);
        return makeJsonResponse({ locked: false });
      }
      if (url.includes("/api/menu/88/orders")) {
        return makeJsonResponse(
          {
            error: "Table T1 already has an active session linked to another hotel stay.",
            code: "STAY_SESSION_CONFLICT",
          },
          false,
          409,
        );
      }
      if (url.includes("/api/menu/grand-horizon")) {
        return makeJsonResponse(HOTEL_MENU_DATA);
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/grand-horizon", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText("Table Dine-in")).toBeTruthy());
    expect(screen.queryByText("Take Away")).toBeNull();
    fireEvent.click(screen.getByText("Table Dine-in"));
    await waitFor(() => expect(screen.getByText("Lobby")).toBeTruthy());
    fireEvent.click(screen.getByText("Lobby"));
    await waitFor(() => expect(screen.getByText("T1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "T1" }));

    fireEvent.click(screen.getByRole("button", { name: /View Menu/i }));
    await waitFor(() => expect(screen.getByText("Club Sandwich")).toBeTruthy());

    expect(sessionStatusUrls.some((u) => u.includes("mode=dine_in"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "ADD" }));
    await waitFor(() => expect(screen.getByText(/View Cart/i)).toBeTruthy());
    fireEvent.click(screen.getByText(/View Cart/i));
    await waitFor(() => expect(screen.getByRole("button", { name: /Proceed to Checkout/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Proceed to Checkout/i }));

    fireEvent.change(screen.getByPlaceholderText("Rahul Sharma"), {
      target: { value: "Guest Conflict" },
    });
    fireEvent.change(screen.getByPlaceholderText("10-digit number"), {
      target: { value: "9876543210" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Place Order/i }));

    await waitFor(() =>
      expect(
        screen.getByText(/Table T1 already has an active session linked to another hotel stay/i),
      ).toBeTruthy(),
    );
  });

  it("7. Allows PIN-free access to complimentary amenities and request history across linked & reset_pending rooms without bypassing food PIN gate", async () => {
    const checkAccessCalls: string[] = [];
    const verifyPinCalls: string[] = [];
    const amenityPosts: Array<Record<string, unknown>> = [];

    const HOTEL_PIN_AMENITY_DATA = {
      ...HOTEL_MENU_DATA,
      hotel: {
        otpRequired: false,
        floors: [{ id: 1, name: "Floor 2", floorNumber: 2 }],
        rooms: [
          {
            id: 201,
            floorId: 1,
            roomNumber: "201",
            roomType: "Suite",
            isOccupied: true,
            roomPhoneLock: true,
            pinRequired: true,
            pinStatus: "linked",
          },
          {
            id: 203,
            floorId: 1,
            roomNumber: "203",
            roomType: "Deluxe",
            isOccupied: true,
            roomPhoneLock: true,
            pinRequired: true,
            pinStatus: "reset_link_sent",
          },
        ],
        complimentaryAmenities: [
          {
            id: 11,
            name: "Extra Water Bottles",
            description: "2 packaged bottles",
            imageUrl: null,
            maxQuantity: 3,
            displayOrder: 1,
          },
          {
            id: 12,
            name: "Fresh Towels",
            description: "Bath towels",
            imageUrl: null,
            maxQuantity: 2,
            displayOrder: 2,
          },
        ],
      },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/check-access")) {
        checkAccessCalls.push(url);
        return makeJsonResponse(
          { allowed: false, code: "ROOM_PIN_REQUIRED", error: "Enter Room PIN", pinRequired: true },
          false,
          403,
        );
      }
      if (url.includes("/verify-pin")) {
        verifyPinCalls.push(url);
        return makeJsonResponse({ ok: false }, false, 401);
      }
      if (url.includes("/hotel/amenity-requests") && (!init?.method || init.method === "GET")) {
        return makeJsonResponse({
          requests: [
            {
              id: 700,
              roomId: 201,
              roomNumber: "201",
              floorName: "Floor 2",
              amenityId: 12,
              amenityName: "Fresh Towels",
              quantity: 1,
              status: "delivered",
              notes: null,
              isComplimentary: true,
              chargeAmount: 0,
              requestedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          ],
        });
      }
      if (url.includes("/hotel/amenity-requests") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}"));
        amenityPosts.push(body);
        return makeJsonResponse(
          {
            id: 701,
            roomId: body.roomId,
            roomNumber: "201",
            floorName: "Floor 2",
            amenityId: body.amenityId,
            amenityName: "Extra Water Bottles",
            quantity: body.quantity,
            status: "pending",
            notes: null,
            isComplimentary: true,
            chargeAmount: 0,
            requestedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          true,
          201,
        );
      }
      if (url.includes("/api/menu/grand-horizon")) {
        return makeJsonResponse(HOTEL_PIN_AMENITY_DATA);
      }
      return makeJsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/grand-horizon", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText(/Complimentary Amenities \(₹0\)/i)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Complimentary Amenities \(₹0\)/i }));

    await waitFor(() => expect(screen.getByText(/Complimentary Amenities · No PIN Required/i)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /^Room 201/i }));
    fireEvent.change(screen.getByPlaceholderText("10-digit mobile number"), {
      target: { value: "9876543210" },
    });

    await waitFor(() => expect(screen.getByText("Delivered")).toBeTruthy());
    const waterCard = screen.getByTestId("amenity-card-11");
    fireEvent.click(within(waterCard).getByRole("button", { name: /Request Service/i }));

    await waitFor(() => expect(amenityPosts).toHaveLength(1));
    await waitFor(() => expect(screen.getByText("Pending")).toBeTruthy());
    expect(checkAccessCalls).toHaveLength(0);
    expect(verifyPinCalls).toHaveLength(0);

    // Switching to Food Ordering MUST still gate Room 201 with Room PIN
    fireEvent.click(screen.getByRole("button", { name: /Order Food/i }));
    await waitFor(() => expect(screen.getByText("Room Service")).toBeTruthy());
    fireEvent.click(screen.getByText("Room Service"));
    await waitFor(() => expect(screen.getByText(/Enter 4-Digit Room PIN/i)).toBeTruthy());
    expect(screen.getByRole("button", { name: /Request complimentary amenities without PIN/i })).toBeTruthy();
  });

  it("8. Prevents duplicate amenity submissions on rapid multi-click while keeping sibling amenity buttons unlocked", async () => {
    let resolvePost!: (res: Response) => void;
    let postCount = 0;

    const HOTEL_AMENITY_ONLY = {
      ...HOTEL_MENU_DATA,
      hotel: {
        otpRequired: false,
        floors: [{ id: 1, name: "Floor 2", floorNumber: 2 }],
        rooms: [
          {
            id: 201,
            floorId: 1,
            roomNumber: "201",
            roomType: "Suite",
            isOccupied: true,
            roomPhoneLock: false,
          },
        ],
        complimentaryAmenities: [
          {
            id: 11,
            name: "Extra Water Bottles",
            description: "2 packaged bottles",
            imageUrl: null,
            maxQuantity: 3,
            displayOrder: 1,
          },
          {
            id: 12,
            name: "Fresh Towels",
            description: "Bath towels",
            imageUrl: null,
            maxQuantity: 2,
            displayOrder: 2,
          },
        ],
      },
    };

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/hotel/amenity-requests") && (!init?.method || init.method === "GET")) {
        return Promise.resolve(makeJsonResponse({ requests: [] }));
      }
      if (url.includes("/hotel/amenity-requests") && init?.method === "POST") {
        postCount += 1;
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      }
      if (url.includes("/api/menu/grand-horizon")) {
        return Promise.resolve(makeJsonResponse(HOTEL_AMENITY_ONLY));
      }
      return Promise.resolve(makeJsonResponse({}));
    });
    vi.stubGlobal("fetch", fetchMock);

    const { hook } = memoryLocation({ path: "/menu/grand-horizon", record: true });
    render(
      <WouterRouter hook={hook}>
        <AppRouter />
      </WouterRouter>,
    );

    await waitFor(() => expect(screen.getByText(/Complimentary Amenities \(₹0\)/i)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Complimentary Amenities \(₹0\)/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /^Room 201/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /^Room 201/i }));
    fireEvent.change(screen.getByPlaceholderText("10-digit mobile number"), {
      target: { value: "9876543210" },
    });

    const card11 = screen.getByTestId("amenity-card-11");
    const card12 = screen.getByTestId("amenity-card-12");
    const submit11 = within(card11).getByRole("button", { name: /Request Service/i }) as HTMLButtonElement;
    const submit12 = within(card12).getByRole("button", { name: /Request Service/i }) as HTMLButtonElement;

    // Rapid 3 clicks
    fireEvent.click(submit11);
    fireEvent.click(submit11);
    fireEvent.click(submit11);

    expect(postCount).toBe(1);
    await waitFor(() => expect(submit11.disabled).toBe(true));
    expect(submit11.textContent).toContain("Submitting");
    expect(submit12.disabled).toBe(false);

    resolvePost(
      makeJsonResponse(
        {
          id: 801,
          roomId: 201,
          roomNumber: "201",
          floorName: "Floor 2",
          amenityId: 11,
          amenityName: "Extra Water Bottles",
          quantity: 1,
          status: "pending",
          notes: null,
          isComplimentary: true,
          chargeAmount: 0,
          requestedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        true,
        201,
      ),
    );

    await waitFor(() => expect(submit11.disabled).toBe(false));
    expect(screen.getByText(/Requested 1× Extra Water Bottles/i)).toBeTruthy();
  });
});
