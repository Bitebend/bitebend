import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useParams, useLocation } from "wouter";
import { normalizeRestaurantParam } from "@workspace/url-utils";
import { fetchWithTimeout, safeJson, extractApiError, TIMEOUTS } from "@/lib/net";
import {
  lsGet,
  lsSet,
  getSavedOrderContext,
  saveOrderContext,
  clearOrderContext,
  OTHER_TABLES_AREA,
  toTenDigitIndianPhone,
  getHotelPhoneToken,
  saveHotelPhoneToken,
  clearHotelPhoneToken,
  getHotelStayPinToken,
  saveHotelStayPinToken,
  clearHotelStayPinToken,
} from "./menu/utils";
import type {
  RestaurantData,
  CategoryData,
  TableData,
  CartItem,
  MenuItemData,
  OrderType,
  ViewState,
  RazorpayCheckoutState,
  PlacedOrderItem,
  SessionLockState,
  HotelPublicMetadata,
  HotelVerifiedStay,
} from "./menu/types";
import { LoadingView } from "./menu/LoadingView";
import { ErrorView } from "./menu/ErrorView";
import { LandingView } from "./menu/LandingView";
import { AmenitiesView } from "./menu/AmenitiesView";
import { OrderSuccessView } from "./menu/OrderSuccessView";
import { CheckoutView } from "./menu/CheckoutView";
import { CartView } from "./menu/CartView";
import { MenuView } from "./menu/MenuView";
import { PaymentBillView } from "./menu/PaymentBillView";
import type { UploadStage } from "./menu/PaymentBillView";
import { LockedSessionView } from "./menu/LockedSessionView";
// Legacy Razorpay — only imported when VITE_ENABLE_CUSTOMER_RAZORPAY=true
import { RazorpayCheckout } from "./menu/RazorpayCheckout";
import type { RazorpayResponse } from "./menu/RazorpayCheckout";
import { useOptionalCustomerNavigation } from "@/context/CustomerNavigationContext";
import { SidebarMenuButton } from "@/components/navigation/CustomerSidebar";
import { AlertCircle, Compass, ShoppingBag } from "lucide-react";


/**
 * Feature flag: VITE_ENABLE_CUSTOMER_RAZORPAY
 * false (default) — new QR bill flow active.
 * true            — legacy per-restaurant Razorpay checkout available.
 */
const CUSTOMER_RAZORPAY_ENABLED = import.meta.env["VITE_ENABLE_CUSTOMER_RAZORPAY"] === "true";

const rawBase: string = import.meta.env.VITE_API_URL ?? "";
const BASE: string = rawBase.includes("api-server-production-78de.up.railway.app") ? "" : rawBase;

export function formatQualifiedTableNumber(
  area: string | null | undefined,
  tableNumber: string | null | undefined,
): string | null {
  const trimmedTable = tableNumber?.trim();
  if (!trimmedTable) return null;
  const trimmedArea = area?.trim();
  return trimmedArea ? `${trimmedArea} · ${trimmedTable}` : trimmedTable;
}

export function parsePositiveTableId(raw: string | undefined): { valid: boolean; value: number | null } {
  if (raw === undefined || raw === "") return { valid: true, value: null };
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { valid: false, value: null };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return { valid: false, value: null };
  return { valid: true, value: parsed };
}

interface ProofResult {
  ocrConfigured: boolean;
  matched?: boolean;
  confidence?: number;
  utr?: string | null;
  amount?: number | null;
  error?: string;
  alreadyHasScreenshot?: boolean;
}

export default function MenuPage() {
  const params = useParams<{ restaurantId: string; tableId?: string }>();
  const [location, setLocation] = useLocation();
  const setLocationRef = useRef(setLocation);
  setLocationRef.current = setLocation;

  const rawParam = useMemo(
    () => normalizeRestaurantParam(params.restaurantId ?? ""),
    [params.restaurantId],
  );
  const isHotelRoute = useMemo(() => {
    const p = location.split("?")[0];
    return p.startsWith("/hotel/") || p.startsWith("/menu/hotel/");
  }, [location]);

  const [historyTick, setHistoryTick] = useState(0);
  useEffect(() => {
    const onPopState = () => setHistoryTick((t) => t + 1);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const currentSearch = useMemo(() => {
    const qIdx = location.indexOf("?");
    if (qIdx !== -1) return location.slice(qIdx);
    return window.location.search;
    // historyTick ensures popstate search changes are re-read even if location string lacks query
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location, historyTick]);

  const searchParams = useMemo(() => new URLSearchParams(currentSearch), [currentSearch]);
  const isReturningToMenu = searchParams.get("view") === "menu";
  const urlModeRaw = searchParams.get("mode");
  const urlMode: OrderType | null =
    urlModeRaw === "dine_in" || urlModeRaw === "take_away" || urlModeRaw === "room_service"
      ? urlModeRaw
      : null;

  const urlTableParsed = useMemo(() => parsePositiveTableId(params.tableId), [params.tableId]);
  const parsedUrlTableId = urlTableParsed.value;
  const hasMalformedUrlTableId = Boolean(params.tableId) && !urlTableParsed.valid;

  const initialSavedContext = useMemo(() => getSavedOrderContext(rawParam), [rawParam]);
  const canUseInitialSaved = useMemo(() => {
    if (!initialSavedContext || hasMalformedUrlTableId || isReturningToMenu) return false;
    if (parsedUrlTableId !== null) {
      return initialSavedContext.sourceUrlTableId === parsedUrlTableId;
    }
    return (
      initialSavedContext.sourceUrlTableId === null ||
      initialSavedContext.sourceUrlTableId === undefined
    );
  }, [initialSavedContext, hasMalformedUrlTableId, isReturningToMenu, parsedUrlTableId]);

  const [restaurant, setRestaurant] = useState<RestaurantData | null>(null);
  const [categories, setCategories] = useState<CategoryData[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [qrError, setQrError] = useState("");
  const [checkingAvailability, setCheckingAvailability] = useState(false);

  const [tables, setTables] = useState<TableData[]>([]);
  const [hotelMeta, setHotelMeta] = useState<HotelPublicMetadata | null>(null);

  const [cart, setCart] = useState<CartItem[]>([]);
  const [view, setView] = useState<ViewState>(() => {
    if (hasMalformedUrlTableId) return "landing";
    if (isReturningToMenu) {
      if (urlMode === "take_away") return "menu";
      if (
        urlMode === "room_service" &&
        initialSavedContext?.orderType === "room_service" &&
        initialSavedContext.selectedRoomId
      ) {
        return "menu";
      }
      if (parsedUrlTableId !== null) return "menu";
      if (initialSavedContext?.orderType === "dine_in" && initialSavedContext.selectedTableId !== null) {
        return "menu";
      }
      return "landing";
    }
    if (canUseInitialSaved && initialSavedContext) {
      return initialSavedContext.lastView === "landing" ? "landing" : "menu";
    }
    return "landing";
  });
  const [activeCategory, setActiveCategory] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState("");

  const [orderType, setOrderType] = useState<OrderType | null>(() => {
    if (hasMalformedUrlTableId) return null;
    if (isReturningToMenu && urlMode) return urlMode;
    if (canUseInitialSaved && initialSavedContext) return initialSavedContext.orderType;
    if (parsedUrlTableId !== null) return "dine_in";
    return urlMode;
  });
  const [selectedArea, setSelectedArea] = useState<string | null>(() => {
    if (hasMalformedUrlTableId) return null;
    if (isReturningToMenu && urlMode === "take_away") return null;
    if (canUseInitialSaved && initialSavedContext) return initialSavedContext.selectedArea;
    return null;
  });
  const [manualTableNumber, setManualTableNumber] = useState<string>(() => {
    if (hasMalformedUrlTableId) return "";
    if (isReturningToMenu && urlMode === "take_away") return "";
    if (canUseInitialSaved && initialSavedContext) return initialSavedContext.manualTableNumber;
    return "";
  });
  const [selectedTableId, setSelectedTableId] = useState<number | null>(() => {
    if (hasMalformedUrlTableId) return null;
    if (isReturningToMenu && urlMode === "take_away") return null;
    if (canUseInitialSaved && initialSavedContext) return initialSavedContext.selectedTableId;
    return parsedUrlTableId;
  });
  const [selectedFloorId, setSelectedFloorId] = useState<number | null>(() => {
    if (hasMalformedUrlTableId) return null;
    if (isReturningToMenu && urlMode && urlMode !== "room_service") return null;
    if (canUseInitialSaved && initialSavedContext?.orderType === "room_service") {
      return initialSavedContext.selectedFloorId ?? null;
    }
    return null;
  });
  const [selectedRoomId, setSelectedRoomId] = useState<number | null>(() => {
    if (hasMalformedUrlTableId) return null;
    if (isReturningToMenu && urlMode && urlMode !== "room_service") return null;
    if (canUseInitialSaved && initialSavedContext?.orderType === "room_service") {
      return initialSavedContext.selectedRoomId ?? null;
    }
    return null;
  });
  const [hotelPhoneToken, setHotelPhoneToken] = useState("");
  const [verifiedPhoneTenDigit, setVerifiedPhoneTenDigit] = useState<string | null>(null);
  const [verifiedActiveStay, setVerifiedActiveStay] = useState<HotelVerifiedStay | null>(null);
  const [otpChallengeId, setOtpChallengeId] = useState<string | null>(null);
  const [otpMaskedPhone, setOtpMaskedPhone] = useState<string | null>(null);
  const [otpSending, setOtpSending] = useState(false);
  const [otpConfirming, setOtpConfirming] = useState(false);
  const [otpError, setOtpError] = useState("");
  const [roomAccessError, setRoomAccessError] = useState("");
  const [hotelStayPinToken, setHotelStayPinToken] = useState("");
  const [verifiedPinRoomId, setVerifiedPinRoomId] = useState<number | null>(null);
  const [verifiedPinStayId, setVerifiedPinStayId] = useState<number | null>(null);
  const [roomPinInput, setRoomPinInput] = useState("");
  const [roomPinVerifying, setRoomPinVerifying] = useState(false);
  const [roomPinError, setRoomPinError] = useState("");
  const [roomPinForgotSubmitting, setRoomPinForgotSubmitting] = useState(false);
  const [roomPinForgotNotice, setRoomPinForgotNotice] = useState("");
  const [roomPinPrompted, setRoomPinPrompted] = useState(false);
  const [roomPinResetPending, setRoomPinResetPending] = useState(false);
  const [roomPinRevoked, setRoomPinRevoked] = useState(false);
  const [linkToHotelStay, setLinkToHotelStay] = useState(false);
  const [tableInputError, setTableInputError] = useState("");
  const [modeSwitchNotice, setModeSwitchNotice] = useState("");

  const [customerName, setCustomerName] = useState(() => lsGet("ts_name"));
  const [customerPhone, setCustomerPhone] = useState(() => lsGet("ts_phone"));
  const [notes, setNotes] = useState("");
  const [placing, setPlacing] = useState(false);
  const [placeError, setPlaceError] = useState("");
  const [orderId, setOrderId] = useState<number | null>(null);
  const [orderTotal, setOrderTotal] = useState(0);

  // Payment proof upload state
  const [uploadStage, setUploadStage] = useState<UploadStage>("idle");
  const [proofResult, setProofResult] = useState<ProofResult | null>(null);

  // Items from the placed order — used by PaymentBillView
  const [placedOrderItems, setPlacedOrderItems] = useState<PlacedOrderItem[]>([]);
  const [chatHandoffReady, setChatHandoffReady] = useState(false);

  // Legacy Razorpay checkout state — non-null only when CUSTOMER_RAZORPAY_ENABLED=true
  const [razorpayCheckout, setRazorpayCheckout] = useState<(RazorpayCheckoutState & { customerName: string; customerPhone: string }) | null>(null);

  const goToMyOrders = useCallback(() => {
    const q = new URLSearchParams();
    q.set("rid", rawParam);
    const activeTid =
      orderType === "take_away" || orderType === "room_service"
        ? null
        : selectedTableId ?? parsedUrlTableId;
    if (activeTid) q.set("tid", String(activeTid));
    if (orderType) q.set("mode", orderType);
    if (restaurant?.businessType === "hotel") q.set("btype", "hotel");
    setLocation(`/my-orders?${q.toString()}`);
  }, [rawParam, orderType, selectedTableId, parsedUrlTableId, restaurant?.businessType, setLocation]);

  // ── Session lock state ───────────────────────────────────────────────────
  const [sessionLock, setSessionLock] = useState<SessionLockState | null>(null);
  const loadLockCheckedRef = useRef(false);
  const initialTableLockDismissedRef = useRef(false);
  const routeSyncedRef = useRef(false);
  const prevRouteRef = useRef<{ rawParam: string; tableId: string; search: string; isHotelRoute: boolean }>({
    rawParam,
    tableId: params.tableId ?? "",
    search: currentSearch,
    isHotelRoute,
  });

  // ── Back-forward cache (bfcache) — Safari iOS / Chrome ──────────────────
  // When the user navigates away and returns via the browser back button,
  // Safari/Chrome may restore the page from bfcache without re-running
  // useEffect hooks. This counter increments on each bfcache restore, which
  // forces the polling and load-time check effects to re-run.
  const [pageShowCount, setPageShowCount] = useState(0);
  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        // Restored from bfcache — reset load-time check gate and trigger effects
        loadLockCheckedRef.current = false;
        setPageShowCount((c) => c + 1);
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  const checkSessionStatus = useCallback(
    async (
      phone: string,
      tableNum: string | null,
      tableIdNum?: number | null,
      modeOverride?: OrderType | null,
    ): Promise<SessionLockState | null> => {
      if (!rawParam || (!phone && !tableNum && !tableIdNum)) return null;
      const resolvedMode =
        modeOverride !== undefined ? modeOverride : orderType;
      try {
        const qs: string[] = [];
        if (phone) qs.push(`phone=${encodeURIComponent(phone)}`);
        if (tableNum) qs.push(`tableNumber=${encodeURIComponent(tableNum)}`);
        if (tableIdNum) qs.push(`tableId=${encodeURIComponent(String(tableIdNum))}`);
        if (resolvedMode) {
          qs.push(
            `mode=${encodeURIComponent(
              resolvedMode === "take_away" ? "takeaway" : resolvedMode,
            )}`,
          );
          if (resolvedMode === "dine_in" && linkToHotelStay) {
            qs.push("linkToHotelStay=true");
          }
        }
        const r = await fetchWithTimeout(
          `${BASE}/api/menu/${encodeURIComponent(rawParam)}/session-status?${qs.join("&")}`,
          {},
          TIMEOUTS.SHORT,
        );
        if (!r.ok) return null;
        const data = await safeJson<{
          locked: boolean;
          lockType?: string;
          billStatus?: string | null;
          billTotal?: number | null;
          billNumber?: string | null;
          tableOwnedByThisPhone?: boolean;
        }>(r);
        if (data.locked && data.lockType) {
          return {
            lockType: data.lockType as SessionLockState["lockType"],
            billStatus: data.billStatus ?? null,
            billTotal: data.billTotal ?? null,
            billNumber: data.billNumber ?? null,
            tableOwnedByThisPhone: data.tableOwnedByThisPhone ?? false,
          };
        }
        return null;
      } catch {
        return null;
      }
    },
    [rawParam, orderType, linkToHotelStay],
  );

  const refreshTables = useCallback(async () => {
    if (!rawParam) return;
    try {
      const r = await fetchWithTimeout(
        `${BASE}/api/menu/${encodeURIComponent(rawParam)}`,
        { credentials: "include" },
        TIMEOUTS.SHORT,
      );
      if (!r.ok) return;
      const data = await safeJson<{
        restaurant?: RestaurantData;
        tables?: TableData[];
        hotel?: HotelPublicMetadata | null;
      }>(r);
      if (data.hotel !== undefined) {
        setHotelMeta(data.hotel ?? null);
      }
      if (Array.isArray(data.tables)) {
        const freshTables = data.tables;
        setTables(freshTables);
        setSelectedTableId((currentId) => {
          if (currentId === null) return null;
          const match = freshTables.find((t) => t.id === currentId);
          if (!match || match.isOccupied) {
            setManualTableNumber("");
            if (match?.isOccupied) {
              setTableInputError(
                `${data.restaurant?.seatingLabel ?? "Table"} ${match.tableNumber} is currently occupied. Please choose another available ${(data.restaurant?.seatingLabel ?? "table").toLowerCase()}.`,
              );
            }
            return null;
          }
          return currentId;
        });
      }
    } catch {
      /* ignore background refresh failure */
    }
  }, [rawParam]);

  useEffect(() => {
    if (view !== "landing" || !restaurant || (restaurant.seatingLabel === null && restaurant.businessType !== "hotel")) return;
    const onFocus = () => {
      void refreshTables();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [view, restaurant, refreshTables]);

  useEffect(() => {
    const prev = prevRouteRef.current;
    const tableIdStr = params.tableId ?? "";
    const restaurantChanged = prev.rawParam !== rawParam;
    const routePrefixChanged = prev.isHotelRoute !== isHotelRoute;
    const routeOrSearchChanged =
      restaurantChanged || routePrefixChanged || prev.tableId !== tableIdStr || prev.search !== currentSearch;
    prevRouteRef.current = { rawParam, tableId: tableIdStr, search: currentSearch, isHotelRoute };

    if (restaurantChanged || routePrefixChanged) {
      setLoading(true);
      setError(null);
      setRestaurant(null);
      setCategories([]);
      setTables([]);
      setHotelMeta(null);
      setCart([]);
      setOrderId(null);
      setActiveCategory(null);
      setSearchQuery("");
      setHotelPhoneToken("");
      setVerifiedPhoneTenDigit(null);
      setVerifiedActiveStay(null);
      setOtpChallengeId(null);
      setOtpMaskedPhone(null);
      setOtpError("");
      setHotelStayPinToken("");
      setVerifiedPinRoomId(null);
      setVerifiedPinStayId(null);
      setRoomPinInput("");
      setRoomPinError("");
      setRoomPinForgotNotice("");
      setRoomPinPrompted(false);
      setRoomPinResetPending(false);
      setRoomPinRevoked(false);
      setLinkToHotelStay(false);
    }

    if (routeOrSearchChanged) {
      routeSyncedRef.current = false;
      setOrderType(null);
      setSelectedArea(null);
      setManualTableNumber("");
      setSelectedTableId(null);
      setSelectedFloorId(null);
      setSelectedRoomId(null);
      setRoomAccessError("");
      setRoomPinInput("");
      setRoomPinError("");
      setRoomPinForgotNotice("");
      setRoomPinPrompted(false);
      setRoomPinResetPending(false);
      setRoomPinRevoked(false);
      setView("landing");
      setQrError("");
      setTableInputError("");
      setSessionLock(null);
      loadLockCheckedRef.current = false;
      initialTableLockDismissedRef.current = false;
    }

    if (!rawParam) {
      setError("Invalid restaurant");
      setLoading(false);
      return;
    }

    let cancelled = false;

    void (async () => {
      try {
        const r = await fetchWithTimeout(
          `${BASE}/api/menu/${encodeURIComponent(rawParam)}`,
          { credentials: "include" },
          TIMEOUTS.DEFAULT,
        );
        if (!r.ok) {
          const msg = await extractApiError(r, "Restaurant not found");
          if (!cancelled) {
            setError(msg);
          }
          return;
        }
        const data = await safeJson<{
          restaurant: RestaurantData;
          categories: CategoryData[];
          tables: TableData[];
          hotel?: HotelPublicMetadata | null;
        }>(r);
        if (cancelled) return;
        const loadedTables = data.tables ?? [];
        const loadedHotel = data.hotel ?? null;
        const isHotelProperty = data.restaurant.businessType === "hotel";
        if (isHotelRoute && !isHotelProperty) {
          const encodedSlug = encodeURIComponent(rawParam);
          const canonicalPath =
            parsedUrlTableId !== null
              ? `/${encodedSlug}/table/${encodeURIComponent(String(parsedUrlTableId))}${currentSearch}`
              : `/${encodedSlug}${currentSearch}`;
          setError("This link is reserved for hotel properties.");
          setLocationRef.current(canonicalPath, { replace: true });
          return;
        }
        setRestaurant(data.restaurant);
        setCategories(data.categories);
        setTables(loadedTables);
        setHotelMeta(loadedHotel);
        // Save recent restaurant context for seamless resume from Bitebend Home
        try {
          lsSet(
            "bb_last_restaurant",
            JSON.stringify({
              slug: rawParam,
              name: data.restaurant.name,
              tableId: parsedUrlTableId ? String(parsedUrlTableId) : null,
              businessType: data.restaurant.businessType ?? "restaurant",
              visitedAt: Date.now(),
            }),
          );
        } catch {
          /* ignore */
        }

        if (isHotelProperty) {
          const savedToken = getHotelPhoneToken(data.restaurant.id);
          if (savedToken) setHotelPhoneToken(savedToken);
          const savedPinToken = getHotelStayPinToken(data.restaurant.id);
          if (savedPinToken) setHotelStayPinToken(savedPinToken);
          if (loadedHotel?.otpRequired === true || savedToken) {
            void (async () => {
              try {
                const stayHeaders: Record<string, string> = {};
                if (savedToken) stayHeaders["x-customer-phone-token"] = savedToken;
                const stayRes = await fetchWithTimeout(
                  `${BASE}/api/menu/${data.restaurant.id}/hotel/active-stay`,
                  { credentials: "include", headers: stayHeaders },
                  TIMEOUTS.SHORT,
                );
                if (cancelled || !stayRes.ok) return;
                const stayData = await safeJson<{
                  verifiedPhone?: string | null;
                  activeStay?: HotelVerifiedStay | null;
                }>(stayRes);
                if (cancelled) return;
                if (stayData.verifiedPhone) {
                  const ten = toTenDigitIndianPhone(stayData.verifiedPhone);
                  setVerifiedPhoneTenDigit(ten);
                  setCustomerPhone((prev) => prev || ten);
                  if (!lsGet("ts_phone")) lsSet("ts_phone", ten);
                }
                if (stayData.activeStay) {
                  setVerifiedActiveStay(stayData.activeStay);
                  if (data.restaurant.hotelOrderHandlingMode === "combined") {
                    setLinkToHotelStay(true);
                  }
                }
              } catch {
                /* guest has not verified phone yet */
              }
            })();
          }
        }

        const realAreas = Array.from(
          new Set(loadedTables.map((t) => t.area?.trim()).filter((a): a is string => !!a)),
        );
        const computedHasAreas = realAreas.length > 0;
        const latestSaved = getSavedOrderContext(rawParam);

        if (data.restaurant.seatingLabel === null && !isHotelProperty) {
          setOrderType("take_away");
          setSelectedArea(null);
          setSelectedTableId(null);
          setManualTableNumber("");
          setQrError("");
          setView("menu");
        } else if (hasMalformedUrlTableId) {
          setQrError(
            isHotelProperty
              ? "Invalid table QR code. Please select an available table or choose Room Service."
              : "Invalid table QR code. Please select an available table or choose Take Away.",
          );
          setOrderType(null);
          setSelectedArea(null);
          setSelectedTableId(null);
          setManualTableNumber("");
          setView("landing");
        } else if (parsedUrlTableId !== null) {
          const tableEntry = loadedTables.find((t) => t.id === parsedUrlTableId);
          if (!tableEntry) {
            setQrError(
              isHotelProperty
                ? "This table QR code is invalid or no longer exists. Please select an available table or choose Room Service."
                : "This table QR code is invalid or no longer exists. Please select an available table or choose Take Away.",
            );
            setOrderType(null);
            setSelectedArea(null);
            setSelectedTableId(null);
            setManualTableNumber("");
            setView("landing");
          } else {
            setQrError("");
            const matchesSavedForThisTable =
              !isReturningToMenu && latestSaved?.sourceUrlTableId === parsedUrlTableId;

            if (isReturningToMenu && urlMode === "take_away" && !isHotelProperty) {
              setOrderType("take_away");
              setSelectedArea(null);
              setSelectedTableId(null);
              setManualTableNumber("");
              setView("menu");
            } else if (matchesSavedForThisTable && latestSaved) {
              if (latestSaved.orderType === "take_away" && !isHotelProperty) {
                setOrderType("take_away");
                setSelectedArea(null);
                setSelectedTableId(null);
                setManualTableNumber("");
                setView(latestSaved.lastView === "menu" ? "menu" : "landing");
              } else if (latestSaved.orderType === "take_away" && isHotelProperty) {
                setOrderType(null);
                setSelectedArea(null);
                setSelectedTableId(null);
                setManualTableNumber("");
                setView("landing");
              } else {
                const savedTbl =
                  latestSaved.selectedTableId !== null
                    ? loadedTables.find((t) => t.id === latestSaved.selectedTableId)
                    : null;
                setOrderType("dine_in");
                if (savedTbl) {
                  setSelectedArea(
                    savedTbl.area?.trim() || (computedHasAreas ? OTHER_TABLES_AREA : null),
                  );
                  if (savedTbl.isOccupied && latestSaved.lastView !== "menu") {
                    setSelectedTableId(null);
                    setManualTableNumber("");
                    setTableInputError(
                      isHotelProperty
                        ? `${data.restaurant.seatingLabel ?? "Table"} ${savedTbl.tableNumber} is currently occupied. Please choose another available ${(data.restaurant.seatingLabel ?? "table").toLowerCase()} or choose Room Service.`
                        : `${data.restaurant.seatingLabel ?? "Table"} ${savedTbl.tableNumber} is currently occupied. Please choose another available ${(data.restaurant.seatingLabel ?? "table").toLowerCase()} or switch to Take Away.`,
                    );
                    setView("landing");
                  } else {
                    setSelectedTableId(savedTbl.id);
                    setManualTableNumber(savedTbl.tableNumber);
                    setView(latestSaved.lastView === "menu" ? "menu" : "landing");
                  }
                } else {
                  setSelectedArea(latestSaved.selectedArea);
                  setSelectedTableId(null);
                  setManualTableNumber("");
                  setView("landing");
                }
              }
            } else {
              // Fresh table QR scan (overrides any stale restaurant/other-table session context)
              const resolvedTableArea = tableEntry.area?.trim()
                ? tableEntry.area.trim()
                : computedHasAreas
                  ? OTHER_TABLES_AREA
                  : null;
              setOrderType("dine_in");
              setSelectedArea(resolvedTableArea);
              if (tableEntry.isOccupied && !isReturningToMenu) {
                setSelectedTableId(null);
                setManualTableNumber("");
                setTableInputError(
                  isHotelProperty
                    ? `${data.restaurant.seatingLabel ?? "Table"} ${tableEntry.tableNumber} is currently occupied. Please choose another available ${(data.restaurant.seatingLabel ?? "table").toLowerCase()} or choose Room Service.`
                    : `${data.restaurant.seatingLabel ?? "Table"} ${tableEntry.tableNumber} is currently occupied. Please choose another available ${(data.restaurant.seatingLabel ?? "table").toLowerCase()} or switch to Take Away.`,
                );
                setView("landing");
              } else {
                setSelectedTableId(tableEntry.id);
                setManualTableNumber(tableEntry.tableNumber);
                setTableInputError("");
                setView(isReturningToMenu ? "menu" : "landing");
              }
            }
          }
        } else {
          // Restaurant-level QR (/menu/:slug or /:slug)
          setQrError("");
          const matchesSavedRestaurantCtx =
            !isReturningToMenu &&
            Boolean(
              latestSaved &&
                (latestSaved.sourceUrlTableId === null || latestSaved.sourceUrlTableId === undefined),
            );

          if (isReturningToMenu && urlMode === "take_away" && !isHotelProperty) {
            setOrderType("take_away");
            setSelectedArea(null);
            setSelectedTableId(null);
            setManualTableNumber("");
            setView("menu");
          } else if (
            isReturningToMenu &&
            urlMode === "room_service" &&
            isHotelProperty &&
            latestSaved?.orderType === "room_service" &&
            latestSaved.selectedRoomId
          ) {
            const matchedRoom = loadedHotel?.rooms.find(
              (rm) => rm.id === latestSaved.selectedRoomId && rm.isOccupied,
            );
            if (matchedRoom) {
              setOrderType("room_service");
              setSelectedFloorId(matchedRoom.floorId);
              setSelectedRoomId(matchedRoom.id);
              setView("menu");
            } else {
              setOrderType("room_service");
              setSelectedFloorId(null);
              setSelectedRoomId(null);
              setView("landing");
            }
          } else if (matchesSavedRestaurantCtx && latestSaved) {
            if (latestSaved.orderType === "take_away" && !isHotelProperty) {
              setOrderType("take_away");
              setSelectedArea(null);
              setSelectedTableId(null);
              setManualTableNumber("");
              setView(latestSaved.lastView === "landing" ? "landing" : "menu");
            } else if (latestSaved.orderType === "take_away" && isHotelProperty) {
              setOrderType(null);
              setSelectedArea(null);
              setSelectedTableId(null);
              setManualTableNumber("");
              setView("landing");
            } else if (latestSaved.orderType === "room_service" && isHotelProperty) {
              const matchedRoom = latestSaved.selectedRoomId
                ? loadedHotel?.rooms.find((rm) => rm.id === latestSaved.selectedRoomId)
                : null;
              setOrderType("room_service");
              if (matchedRoom && matchedRoom.isOccupied) {
                setSelectedFloorId(matchedRoom.floorId);
                setSelectedRoomId(matchedRoom.id);
                setView(latestSaved.lastView === "landing" ? "landing" : "menu");
              } else {
                setSelectedFloorId(latestSaved.selectedFloorId ?? null);
                setSelectedRoomId(null);
                setView("landing");
              }
            } else if (isHotelProperty && loadedTables.length === 0 && !data.restaurant.seatingLabel) {
              setOrderType(null);
              setView("landing");
            } else {
              const savedTbl =
                latestSaved.selectedTableId !== null
                  ? loadedTables.find((t) => t.id === latestSaved.selectedTableId)
                  : null;
              setOrderType("dine_in");
              if (savedTbl) {
                setSelectedArea(
                  savedTbl.area?.trim() || (computedHasAreas ? OTHER_TABLES_AREA : null),
                );
                if (savedTbl.isOccupied && latestSaved.lastView !== "menu") {
                  setSelectedTableId(null);
                  setManualTableNumber("");
                  setTableInputError(
                    `${data.restaurant.seatingLabel ?? "Table"} ${savedTbl.tableNumber} is currently occupied. Please choose another available ${(data.restaurant.seatingLabel ?? "table").toLowerCase()}.`,
                  );
                  setView("landing");
                } else {
                  setSelectedTableId(savedTbl.id);
                  setManualTableNumber(savedTbl.tableNumber);
                  setView(latestSaved.lastView === "landing" ? "landing" : "menu");
                }
              } else {
                setSelectedArea(latestSaved.selectedArea);
                setSelectedTableId(null);
                setManualTableNumber("");
                setView("landing");
              }
            }
          } else {
            const returnSavedTbl =
              isReturningToMenu &&
              urlMode === "dine_in" &&
              latestSaved?.orderType === "dine_in" &&
              latestSaved.selectedTableId !== null
                ? loadedTables.find((t) => t.id === latestSaved.selectedTableId)
                : null;
            if (returnSavedTbl) {
              setOrderType("dine_in");
              setSelectedArea(
                returnSavedTbl.area?.trim() || (computedHasAreas ? OTHER_TABLES_AREA : null),
              );
              setSelectedTableId(returnSavedTbl.id);
              setManualTableNumber(returnSavedTbl.tableNumber);
              setView("menu");
            } else {
              setOrderType(isHotelProperty && urlMode === "take_away" ? null : urlMode);
              setSelectedArea(null);
              setSelectedTableId(null);
              setManualTableNumber("");
              setView("landing");
            }
          }
        }
        routeSyncedRef.current = true;
      } catch (err) {
        if (cancelled) return;
        if (err instanceof Error && err.name === "AbortError") {
          setError("Menu took too long to load. Please check your connection and try again.");
        } else {
          setError("Failed to load menu. Please try again.");
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [rawParam, params.tableId, parsedUrlTableId, hasMalformedUrlTableId, currentSearch, isReturningToMenu, urlMode, isHotelRoute]);

  useEffect(() => {
    if (!restaurant) return;
    if (restaurant.seatingLabel === null && restaurant.businessType !== "hotel") {
      if (orderType !== "take_away") setOrderType("take_away");
      if (view === "landing") setView("menu");
    } else if (restaurant.businessType === "hotel" && orderType === "take_away") {
      setOrderType(null);
      setView("landing");
    }
  }, [restaurant, orderType, view]);

  // Persist active order context to session storage during landing selection & menu browsing
  useEffect(() => {
    if (
      !routeSyncedRef.current ||
      !rawParam ||
      !restaurant ||
      (restaurant.seatingLabel === null && restaurant.businessType !== "hotel") ||
      hasMalformedUrlTableId
    ) {
      return;
    }
    if ((view === "landing" || view === "menu") && orderType) {
      const roomObj =
        orderType === "room_service" && selectedRoomId !== null
          ? hotelMeta?.rooms.find((r) => r.id === selectedRoomId) ?? null
          : null;
      const floorObj =
        orderType === "room_service" && selectedFloorId !== null
          ? hotelMeta?.floors.find((f) => f.id === selectedFloorId) ?? null
          : null;
      saveOrderContext(rawParam, {
        orderType,
        selectedArea: orderType === "dine_in" ? selectedArea : null,
        manualTableNumber: orderType === "dine_in" ? manualTableNumber : "",
        selectedTableId: orderType === "dine_in" ? selectedTableId : null,
        selectedFloorId: orderType === "room_service" ? selectedFloorId : null,
        selectedRoomId: orderType === "room_service" ? selectedRoomId : null,
        selectedRoomNumber: roomObj?.roomNumber ?? "",
        selectedFloorName: floorObj?.name ?? "",
        sourceUrlTableId: parsedUrlTableId,
        lastView: view === "menu" ? "menu" : "landing",
      });
    }
  }, [
    view,
    orderType,
    selectedArea,
    manualTableNumber,
    selectedTableId,
    selectedFloorId,
    selectedRoomId,
    hotelMeta,
    rawParam,
    restaurant,
    hasMalformedUrlTableId,
    parsedUrlTableId,
  ]);

  // Load-time session lock check — fires once when restaurant + tables are ready.
  // Also re-fires after bfcache restore (pageShowCount bump resets loadLockCheckedRef).
  useEffect(() => {
    if (!restaurant || loadLockCheckedRef.current) return;
    loadLockCheckedRef.current = true;
    const phone = lsGet("ts_phone").trim();
    const urlTableCandidate =
      !initialTableLockDismissedRef.current &&
      orderType !== "take_away" &&
      orderType !== "room_service" &&
      !hasMalformedUrlTableId &&
      parsedUrlTableId !== null
        ? parsedUrlTableId
        : null;
    const effectiveTableId =
      orderType === "take_away" || orderType === "room_service"
        ? null
        : (selectedTableId ?? urlTableCandidate);
    const tableEntry = effectiveTableId
      ? tables.find((t) => t.id === effectiveTableId) ?? null
      : null;
    const tableNum = tableEntry
      ? formatQualifiedTableNumber(tableEntry.area, tableEntry.tableNumber)
      : null;
    if (!phone && !tableEntry) return;
    void checkSessionStatus(phone, tableNum, tableEntry?.id ?? null).then((lock) => {
      if (lock) {
        if (lock.lockType === "table_occupied" && tableEntry) {
          setTables((prev) =>
            prev.map((t) => (t.id === tableEntry.id ? { ...t, isOccupied: true } : t)),
          );
        }
        setSessionLock(lock);
      }
    });
  }, [restaurant, tables, orderType, selectedTableId, parsedUrlTableId, hasMalformedUrlTableId, checkSessionStatus, pageShowCount]);

  // 60-second poll while browsing menu, reviewing cart, or filling checkout form.
  // pageShowCount restarts the interval after bfcache restoration.
  const isOrderingView = view === "menu" || view === "cart" || view === "form";
  useEffect(() => {
    if (!isOrderingView || sessionLock !== null || !restaurant) return;
    const phone = customerPhone.trim();
    const effectiveTableId =
      orderType === "take_away" || orderType === "room_service"
        ? null
        : (selectedTableId ?? parsedUrlTableId);
    const tableEntry = effectiveTableId
      ? tables.find((t) => t.id === effectiveTableId) ?? null
      : null;
    const resolvedAreaForPoll = tableEntry
      ? tableEntry.area?.trim() || null
      : selectedArea === OTHER_TABLES_AREA
        ? null
        : selectedArea?.trim() || null;
    const tableNum =
      orderType === "take_away" || orderType === "room_service"
        ? null
        : tableEntry
          ? formatQualifiedTableNumber(tableEntry.area, tableEntry.tableNumber)
          : formatQualifiedTableNumber(resolvedAreaForPoll, manualTableNumber);
    if (!phone && !tableNum && !effectiveTableId) return;
    const id = setInterval(() => {
      void checkSessionStatus(phone, tableNum, tableEntry?.id ?? effectiveTableId).then((lock) => {
        if (lock) {
          if (lock.lockType === "table_occupied" && effectiveTableId) {
            setTables((prev) =>
              prev.map((t) => (t.id === effectiveTableId ? { ...t, isOccupied: true } : t)),
            );
          }
          setSessionLock(lock);
        }
      });
    }, 60_000);
    return () => clearInterval(id);
  }, [
    isOrderingView,
    sessionLock,
    restaurant,
    customerPhone,
    orderType,
    tables,
    parsedUrlTableId,
    selectedTableId,
    selectedArea,
    manualTableNumber,
    checkSessionStatus,
    pageShowCount,
  ]);

  const addToCart = useCallback((item: MenuItemData) => {
    setCart((prev) => {
      const existing = prev.find((c) => c.item.id === item.id);
      if (existing)
        return prev.map((c) =>
          c.item.id === item.id ? { ...c, quantity: c.quantity + 1 } : c,
        );
      return [...prev, { item, quantity: 1 }];
    });
  }, []);

  const removeFromCart = useCallback((itemId: number) => {
    setCart((prev) => {
      const existing = prev.find((c) => c.item.id === itemId);
      if (!existing) return prev;
      if (existing.quantity === 1) return prev.filter((c) => c.item.id !== itemId);
      return prev.map((c) =>
        c.item.id === itemId ? { ...c, quantity: c.quantity - 1 } : c,
      );
    });
  }, []);

  const getQty = useCallback(
    (itemId: number) => cart.find((c) => c.item.id === itemId)?.quantity ?? 0,
    [cart],
  );

  const { subtotal, tax, total, itemCount } = useMemo(() => {
    const sub = cart.reduce((sum, c) => sum + c.item.price * c.quantity, 0);
    const t = restaurant
      ? parseFloat(((sub * restaurant.taxPercent) / 100).toFixed(2))
      : 0;
    return {
      subtotal: sub,
      tax: t,
      total: parseFloat((sub + t).toFixed(2)),
      itemCount: cart.reduce((sum, c) => sum + c.quantity, 0),
    };
  }, [cart, restaurant]);

  const realAreas = useMemo(
    () =>
      Array.from(
        new Set(tables.map((t) => t.area?.trim()).filter((a): a is string => !!a)),
      ),
    [tables],
  );
  const hasUngroupedTables = useMemo(
    () => tables.some((t) => !t.area?.trim()),
    [tables],
  );
  const areas = useMemo(() => {
    if (realAreas.length === 0) return [];
    if (hasUngroupedTables && !realAreas.includes(OTHER_TABLES_AREA)) {
      return [...realAreas, OTHER_TABLES_AREA];
    }
    return realAreas;
  }, [realAreas, hasUngroupedTables]);
  const hasAreas = realAreas.length > 0;
  const isHotelProperty = restaurant?.businessType === "hotel";
  const noDineInTables = !restaurant || (isHotelProperty ? tables.length === 0 : restaurant.seatingLabel === null);
  const takeAwayOnly = !restaurant || (!isHotelProperty && restaurant.seatingLabel === null);

  const selectedRoomObj = useMemo(
    () =>
      selectedRoomId !== null
        ? hotelMeta?.rooms.find((r) => r.id === selectedRoomId) ?? null
        : null,
    [hotelMeta, selectedRoomId],
  );
  const selectedFloorObj = useMemo(
    () =>
      selectedFloorId !== null
        ? hotelMeta?.floors.find((f) => f.id === selectedFloorId) ?? null
        : null,
    [hotelMeta, selectedFloorId],
  );

  const tablesInArea = useMemo(() => {
    if (!hasAreas) return tables;
    if (!selectedArea) return [];
    if (selectedArea === OTHER_TABLES_AREA) {
      if (realAreas.includes(OTHER_TABLES_AREA)) {
        return tables.filter((t) => !t.area?.trim() || t.area.trim() === OTHER_TABLES_AREA);
      }
      return tables.filter((t) => !t.area?.trim());
    }
    return tables.filter((t) => t.area?.trim() === selectedArea);
  }, [tables, hasAreas, selectedArea, realAreas]);

  const resolvedSelectedTable = useMemo(
    () =>
      selectedTableId !== null
        ? tables.find((t) => t.id === selectedTableId) ?? null
        : null,
    [tables, selectedTableId],
  );

  const resolvedOrderArea = useMemo(() => {
    if (orderType !== "dine_in") return null;
    if (resolvedSelectedTable) return resolvedSelectedTable.area?.trim() || null;
    if (!selectedArea || selectedArea === OTHER_TABLES_AREA) return null;
    return selectedArea.trim() || null;
  }, [orderType, resolvedSelectedTable, selectedArea]);

  const resolvedQualifiedTableNumber = useMemo(() => {
    if (orderType !== "dine_in") return null;
    const num = resolvedSelectedTable?.tableNumber ?? manualTableNumber;
    return formatQualifiedTableNumber(resolvedOrderArea, num);
  }, [orderType, resolvedSelectedTable, resolvedOrderArea, manualTableNumber]);

  const isHotelOtpRequired = hotelMeta?.otpRequired === true;

  const canContinueFromLanding = useMemo(() => {
    if (!orderType) return false;
    if (orderType === "take_away") return true;
    if (orderType === "room_service") {
      const hasValidGuestPhone = isHotelOtpRequired
        ? Boolean(verifiedPhoneTenDigit)
        : /^[6-9]\d{9}$/.test(customerPhone.trim());
      return Boolean(
        selectedFloorId !== null &&
          selectedRoomObj &&
          selectedRoomObj.isOccupied &&
          hasValidGuestPhone,
      );
    }
    if (hasAreas && !selectedArea) return false;
    if (!resolvedSelectedTable || resolvedSelectedTable.isOccupied) return false;
    return tablesInArea.some((t) => t.id === resolvedSelectedTable.id && !t.isOccupied);
  }, [
    orderType,
    isHotelOtpRequired,
    selectedFloorId,
    selectedRoomObj,
    verifiedPhoneTenDigit,
    customerPhone,
    hasAreas,
    selectedArea,
    resolvedSelectedTable,
    tablesInArea,
  ]);

  // ── ALL HOOKS MUST APPEAR BEFORE ANY CONDITIONAL RETURN ────────────────────
  const serviceCategories = useMemo(() => {
    if (!isHotelProperty || !orderType) return categories;
    return categories
      .map((cat) => ({
        ...cat,
        items: (cat.items ?? []).filter((item) => {
          if (!item.isAvailable) return false;
          if (orderType === "room_service") return item.availableForRoomService !== false;
          if (orderType === "dine_in") return item.availableForDineIn !== false;
          return true;
        }),
      }))
      .filter((cat) => cat.items.length > 0);
  }, [categories, isHotelProperty, orderType]);

  // Prune incompatible cart items when hotel orderType changes (Room Service <-> Table Dine-in)
  useEffect(() => {
    if (!isHotelProperty || !orderType) return;
    setCart((prev) => {
      if (prev.length === 0) return prev;
      const filtered = prev.filter((c) => {
        if (!c.item.isAvailable) return false;
        if (orderType === "room_service") return c.item.availableForRoomService !== false;
        if (orderType === "dine_in") return c.item.availableForDineIn !== false;
        return true;
      });
      if (filtered.length !== prev.length) {
        const removedCount = prev.length - filtered.length;
        setModeSwitchNotice(
          `${removedCount} cart item${removedCount === 1 ? " was" : "s were"} removed because ${removedCount === 1 ? "it is" : "they are"} not available for ${orderType === "room_service" ? "Room Service" : "Table Dine-in"}.`,
        );
      }
      return filtered;
    });
  }, [isHotelProperty, orderType]);

  useEffect(() => {
    if (
      activeCategory !== null &&
      !serviceCategories.some((c) => c.id === activeCategory)
    ) {
      setActiveCategory(null);
    }
  }, [activeCategory, serviceCategories]);

  const allItems = serviceCategories.flatMap((c) => c.items);

  const filteredCategories = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const source = activeCategory
      ? serviceCategories.filter((c) => c.id === activeCategory)
      : serviceCategories;
    if (!query) return source;
    return source
      .map((cat) => ({
        ...cat,
        items: (cat.items ?? []).filter(
          (i) =>
            i.isAvailable &&
            (i.name.toLowerCase().includes(query) ||
              (i.description?.toLowerCase().includes(query) ?? false)),
        ),
      }))
      .filter((cat) => cat.items.length > 0);
  }, [serviceCategories, searchQuery, activeCategory]);

  const handleRequestHotelOtp = async (phone: string) => {
    if (!restaurant || otpSending) return;
    setOtpSending(true);
    setOtpError("");
    setRoomAccessError("");
    try {
      const res = await fetchWithTimeout(
        `${BASE}/api/menu/${restaurant.id}/hotel/verify-phone/request-otp`,
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            phone,
            roomId: selectedRoomId,
            purpose: "room_service",
          }),
        },
        TIMEOUTS.DEFAULT,
      );
      const data = await safeJson<{
        ok?: boolean;
        challengeId?: string;
        maskedPhone?: string;
        error?: string;
      }>(res);
      if (!res.ok || !data.challengeId) {
        setOtpError(data.error ?? "Failed to send verification code");
        return;
      }
      setOtpChallengeId(data.challengeId);
      setOtpMaskedPhone(data.maskedPhone ?? null);
    } catch {
      setOtpError("Could not send OTP. Please try again.");
    } finally {
      setOtpSending(false);
    }
  };

  const handleConfirmHotelOtp = async (otp: string) => {
    if (!restaurant || !otpChallengeId || otpConfirming) return;
    setOtpConfirming(true);
    setOtpError("");
    setRoomAccessError("");
    try {
      const res = await fetchWithTimeout(
        `${BASE}/api/menu/${restaurant.id}/hotel/verify-phone/confirm`,
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            challengeId: otpChallengeId,
            otp,
            roomId: selectedRoomId,
          }),
        },
        TIMEOUTS.DEFAULT,
      );
      const data = await safeJson<{
        ok?: boolean;
        verifiedPhone?: string;
        verificationToken?: string;
        activeStay?: HotelVerifiedStay | null;
        roomAccess?: { allowed: boolean; code?: string; message?: string } | null;
        error?: string;
      }>(res);
      if (!res.ok || !data.verifiedPhone || !data.verificationToken) {
        setOtpError(data.error ?? "Invalid verification code");
        return;
      }
      saveHotelPhoneToken(restaurant.id, data.verificationToken);
      setHotelPhoneToken(data.verificationToken);
      const tenDigit = toTenDigitIndianPhone(data.verifiedPhone);
      setVerifiedPhoneTenDigit(tenDigit);
      setCustomerPhone(tenDigit);
      lsSet("ts_phone", tenDigit);
      setVerifiedActiveStay(data.activeStay ?? null);
      if (restaurant.hotelOrderHandlingMode === "combined" && data.activeStay) {
        setLinkToHotelStay(true);
      }
      setOtpChallengeId(null);
      setOtpMaskedPhone(null);
      setOtpError("");
      if (data.roomAccess && !data.roomAccess.allowed) {
        setRoomAccessError(
          data.roomAccess.message ?? "This room cannot be accessed with this phone number.",
        );
      } else if (data.activeStay && selectedRoomId === null) {
        const stayRoom = hotelMeta?.rooms.find((r) => r.id === data.activeStay!.roomId);
        if (stayRoom) {
          setSelectedFloorId(stayRoom.floorId);
          setSelectedRoomId(stayRoom.id);
        }
      }
    } catch {
      setOtpError("Verification failed. Please try again.");
    } finally {
      setOtpConfirming(false);
    }
  };

  const handleVerifyRoomPin = async (pinOverride?: string): Promise<string | null> => {
    if (!restaurant || roomPinVerifying) return null;
    const pinToCheck = (pinOverride ?? roomPinInput).trim();
    if (!/^\d{4}$/.test(pinToCheck)) {
      setRoomPinError("Please enter your 4-digit Room PIN.");
      return null;
    }
    const targetRoomId =
      orderType === "room_service"
        ? selectedRoomObj?.id ?? selectedRoomId
        : verifiedActiveStay?.roomId ?? null;
    const activePhone =
      isHotelOtpRequired && verifiedPhoneTenDigit ? verifiedPhoneTenDigit : customerPhone.trim();

    if (!targetRoomId && !/^[6-9]\d{9}$/.test(activePhone)) {
      setRoomPinError("Please enter your 10-digit mobile number or select your room first.");
      return null;
    }

    setRoomPinVerifying(true);
    setRoomPinError("");
    setRoomAccessError("");
    setPlaceError("");
    try {
      const res = await fetchWithTimeout(
        `${BASE}/api/menu/${restaurant.id}/hotel/stays/verify-pin`,
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            roomId: targetRoomId ?? undefined,
            customerPhone: activePhone || undefined,
            pin: pinToCheck,
          }),
        },
        TIMEOUTS.DEFAULT,
      );
      const data = await safeJson<{
        ok?: boolean;
        proofToken?: string;
        stay?: {
          id: number;
          roomId: number;
          pinStatus: string;
        };
        code?: string;
        error?: string;
      }>(res);
      if (!res.ok || !data.proofToken) {
        if (data.code === "ROOM_PIN_RESET_PENDING") {
          clearHotelStayPinToken(restaurant.id);
          setHotelStayPinToken("");
          setVerifiedPinRoomId(null);
          setVerifiedPinStayId(null);
          setRoomPinResetPending(true);
          setRoomPinForgotNotice(
            data.error ??
              "Your Room PIN reset request has been submitted. Please ask the hotel to send you a secure reset link through Bitebend Messaging.",
          );
          if (targetRoomId) {
            setHotelMeta((prev) =>
              prev
                ? {
                    ...prev,
                    rooms: prev.rooms.map((r) =>
                      r.id === targetRoomId
                        ? { ...r, pinRequired: true, pinStatus: "reset_requested" }
                        : r,
                    ),
                  }
                : prev,
            );
          }
        } else if (data.code === "ROOM_PIN_REVOKED") {
          clearHotelStayPinToken(restaurant.id);
          setHotelStayPinToken("");
          setVerifiedPinRoomId(null);
          setVerifiedPinStayId(null);
          setRoomPinRevoked(true);
          if (targetRoomId) {
            setHotelMeta((prev) =>
              prev
                ? {
                    ...prev,
                    rooms: prev.rooms.map((r) =>
                      r.id === targetRoomId
                        ? { ...r, pinRequired: true, pinStatus: "revoked" }
                        : r,
                    ),
                  }
                : prev,
            );
          }
        } else if (data.code === "ROOM_PIN_INVALID" || data.code === "ROOM_PIN_LOCKED") {
          clearHotelStayPinToken(restaurant.id);
          setHotelStayPinToken("");
        }
        setRoomPinError(data.error ?? "Unable to verify Room PIN.");
        return null;
      }

      saveHotelStayPinToken(restaurant.id, data.proofToken);
      setHotelStayPinToken(data.proofToken);
      setVerifiedPinRoomId(data.stay?.roomId ?? targetRoomId ?? null);
      setVerifiedPinStayId(data.stay?.id ?? null);
      setRoomPinInput("");
      setRoomPinError("");
      setRoomPinPrompted(false);
      setRoomPinResetPending(false);
      setRoomPinRevoked(false);
      setRoomPinForgotNotice("");
      return data.proofToken;
    } catch {
      setRoomPinError("Could not verify Room PIN. Please try again.");
      return null;
    } finally {
      setRoomPinVerifying(false);
    }
  };

  const handleForgotRoomPin = async () => {
    if (!restaurant || roomPinForgotSubmitting) return;
    const targetRoomId =
      orderType === "room_service"
        ? selectedRoomObj?.id ?? selectedRoomId
        : verifiedActiveStay?.roomId ?? null;
    const activePhone =
      isHotelOtpRequired && verifiedPhoneTenDigit ? verifiedPhoneTenDigit : customerPhone.trim();

    if (!targetRoomId && !/^[6-9]\d{9}$/.test(activePhone)) {
      setRoomPinError("Please enter your 10-digit mobile number or select your room first.");
      return;
    }

    setRoomPinForgotSubmitting(true);
    setRoomPinError("");
    setRoomAccessError("");
    setPlaceError("");
    try {
      const res = await fetchWithTimeout(
        `${BASE}/api/menu/${restaurant.id}/hotel/stays/forgot-pin`,
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            roomId: targetRoomId ?? undefined,
            customerPhone: activePhone || undefined,
          }),
        },
        TIMEOUTS.DEFAULT,
      );
      const data = await safeJson<{
        ok?: boolean;
        roomId?: number;
        pinStatus?: string;
        message?: string;
        error?: string;
      }>(res);
      if (!res.ok) {
        setRoomPinError(data.error ?? "Unable to submit Room PIN reset request.");
        return;
      }
      clearHotelStayPinToken(restaurant.id);
      setHotelStayPinToken("");
      setVerifiedPinRoomId(null);
      setVerifiedPinStayId(null);
      setRoomPinInput("");
      setRoomPinPrompted(false);
      setRoomPinResetPending(true);
      setRoomPinRevoked(false);
      const msg =
        data.message ??
        "Your Room PIN reset request has been submitted. Please ask the hotel to send you a secure reset link through Bitebend Messaging.";
      setRoomPinForgotNotice(msg);
      const resolvedRoomId = data.roomId ?? targetRoomId;
      if (resolvedRoomId) {
        setHotelMeta((prev) =>
          prev
            ? {
                ...prev,
                rooms: prev.rooms.map((r) =>
                  r.id === resolvedRoomId
                    ? { ...r, pinRequired: true, pinStatus: data.pinStatus ?? "reset_requested" }
                    : r,
                ),
              }
            : prev,
        );
      }
    } catch {
      setRoomPinError("Could not submit Room PIN reset request. Please try again.");
    } finally {
      setRoomPinForgotSubmitting(false);
    }
  };

  const handleContinueFromLanding = async () => {
    if (!orderType || checkingAvailability) return;
    if (orderType === "room_service") {
      if (!restaurant) return;
      if (selectedFloorId === null || !selectedRoomObj) {
        setRoomAccessError("Please select your floor and room first.");
        return;
      }
      if (!selectedRoomObj.isOccupied) {
        setRoomAccessError("This room is not checked in yet. Please contact hotel reception.");
        return;
      }
      const trimmedPhone = customerPhone.trim();
      const activePhoneForCheck = isHotelOtpRequired ? verifiedPhoneTenDigit : trimmedPhone;
      if (isHotelOtpRequired && !verifiedPhoneTenDigit) {
        setRoomAccessError("Please verify your mobile number via OTP first.");
        return;
      }
      if (!isHotelOtpRequired && !/^[6-9]\d{9}$/.test(trimmedPhone)) {
        setRoomAccessError("Please enter a valid 10-digit Indian mobile number.");
        return;
      }

      let activePinToken =
        hotelStayPinToken || (restaurant ? getHotelStayPinToken(restaurant.id) : "");
      if (
        selectedRoomObj.pinRequired &&
        roomPinInput.trim().length === 4 &&
        (!activePinToken || verifiedPinRoomId !== selectedRoomObj.id)
      ) {
        const verifiedTok = await handleVerifyRoomPin(roomPinInput.trim());
        if (!verifiedTok) return;
        activePinToken = verifiedTok;
      }

      setCheckingAvailability(true);
      setRoomAccessError("");
      try {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        const token = isHotelOtpRequired
          ? hotelPhoneToken || getHotelPhoneToken(restaurant.id)
          : "";
        if (token) headers["x-customer-phone-token"] = token;
        if (activePinToken) headers["x-hotel-stay-pin-token"] = activePinToken;

        const accessRes = await fetchWithTimeout(
          `${BASE}/api/menu/${restaurant.id}/hotel/rooms/${selectedRoomObj.id}/check-access`,
          {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify(
              isHotelOtpRequired ? {} : { phone: trimmedPhone },
            ),
          },
          TIMEOUTS.SHORT,
        );
        const accessData = await safeJson<{
          allowed?: boolean;
          error?: string;
          code?: string;
          pinRequired?: boolean;
          pinStatus?: string;
        }>(accessRes);
        if (!accessRes.ok || !accessData.allowed) {
          if (accessRes.status === 401 && accessData.code === "PHONE_VERIFICATION_REQUIRED") {
            clearHotelPhoneToken(restaurant.id);
            setHotelPhoneToken("");
            setVerifiedPhoneTenDigit(null);
          }
          if (
            accessData.code === "ROOM_PIN_REQUIRED" ||
            accessData.code === "ROOM_PIN_RESET_PENDING" ||
            accessData.code === "ROOM_PIN_REVOKED"
          ) {
            clearHotelStayPinToken(restaurant.id);
            setHotelStayPinToken("");
            setVerifiedPinRoomId(null);
            setVerifiedPinStayId(null);
            if (accessData.code === "ROOM_PIN_REQUIRED") {
              setRoomPinPrompted(true);
            } else if (accessData.code === "ROOM_PIN_RESET_PENDING") {
              setRoomPinResetPending(true);
              setRoomPinForgotNotice(
                accessData.error ??
                  "Your Room PIN reset request has been submitted. Please ask the hotel to send you a secure reset link through Bitebend Messaging.",
              );
            } else if (accessData.code === "ROOM_PIN_REVOKED") {
              setRoomPinRevoked(true);
            }
            if (accessData.pinStatus) {
              setHotelMeta((prev) =>
                prev
                  ? {
                      ...prev,
                      rooms: prev.rooms.map((r) =>
                        r.id === selectedRoomObj.id
                          ? { ...r, pinRequired: true, pinStatus: accessData.pinStatus }
                          : r,
                      ),
                    }
                  : prev,
              );
            }
          }
          setRoomAccessError(
            accessData.error ?? "Unable to access this room with the provided mobile number.",
          );
          return;
        }

        if (activePhoneForCheck) {
          lsSet("ts_phone", activePhoneForCheck);
          const lock = await checkSessionStatus(activePhoneForCheck, null, null);
          if (lock) {
            setSessionLock(lock);
            return;
          }
        }
      } catch {
        setRoomAccessError("Could not check room access. Please try again.");
        return;
      } finally {
        setCheckingAvailability(false);
      }

      saveOrderContext(rawParam, {
        orderType: "room_service",
        selectedArea: null,
        manualTableNumber: "",
        selectedTableId: null,
        selectedFloorId,
        selectedRoomId: selectedRoomObj.id,
        selectedRoomNumber: selectedRoomObj.roomNumber,
        selectedFloorName: selectedFloorObj?.name ?? "",
        sourceUrlTableId: parsedUrlTableId,
        lastView: "menu",
      });
      setView("menu");
      return;
    }

    if (orderType === "dine_in") {
      if (hasAreas && !selectedArea) {
        setTableInputError("Please select your area first");
        return;
      }
      if (!resolvedSelectedTable || !manualTableNumber.trim()) {
        setTableInputError(
          `Please select your ${restaurant?.seatingLabel?.toLowerCase() ?? "table"}`,
        );
        return;
      }
      if (resolvedSelectedTable.isOccupied) {
        setTableInputError(
          `${restaurant?.seatingLabel ?? "Table"} ${resolvedSelectedTable.tableNumber} is currently occupied. Please choose another available ${(restaurant?.seatingLabel ?? "table").toLowerCase()}.`,
        );
        return;
      }

      setCheckingAvailability(true);
      try {
        const phone = customerPhone.trim();
        const lock = await checkSessionStatus(
          phone,
          resolvedQualifiedTableNumber,
          resolvedSelectedTable.id,
        );
        if (lock) {
          if (lock.lockType === "table_occupied") {
            const occupiedId = resolvedSelectedTable.id;
            const occupiedNum = resolvedSelectedTable.tableNumber;
            setTables((prev) =>
              prev.map((t) => (t.id === occupiedId ? { ...t, isOccupied: true } : t)),
            );
            setSelectedTableId(null);
            setManualTableNumber("");
            setTableInputError(
              isHotelProperty
                ? `${restaurant?.seatingLabel ?? "Table"} ${occupiedNum} just became occupied. Please choose another available ${(restaurant?.seatingLabel ?? "table").toLowerCase()} or choose Room Service.`
                : `${restaurant?.seatingLabel ?? "Table"} ${occupiedNum} just became occupied. Please choose another available ${(restaurant?.seatingLabel ?? "table").toLowerCase()} or switch to Take Away.`,
            );
            return;
          }
          setSessionLock(lock);
          return;
        }
      } finally {
        setCheckingAvailability(false);
      }
    } else if (customerPhone.trim()) {
      setCheckingAvailability(true);
      try {
        const lock = await checkSessionStatus(customerPhone.trim(), null, null);
        if (lock) {
          setSessionLock(lock);
          return;
        }
      } finally {
        setCheckingAvailability(false);
      }
    }

    setTableInputError("");
    saveOrderContext(rawParam, {
      orderType,
      selectedArea: orderType === "dine_in" ? selectedArea : null,
      manualTableNumber: orderType === "dine_in" ? manualTableNumber : "",
      selectedTableId: orderType === "dine_in" ? selectedTableId : null,
      sourceUrlTableId: parsedUrlTableId,
      lastView: "menu",
    });
    setView("menu");
  };

  const doPlaceOrder = async (extraNotes?: string, pinTokenOverride?: string) => {
    const isRoomService = orderType === "room_service";
    const isDineIn = orderType === "dine_in";
    const tableNum = isDineIn ? resolvedQualifiedTableNumber : null;
    const payloadTableId = isDineIn ? (resolvedSelectedTable?.id ?? selectedTableId) : null;
    const shouldLinkStay =
      isDineIn && linkToHotelStay && (Boolean(verifiedActiveStay) || !isHotelOtpRequired);
    const effectivePhone =
      isHotelOtpRequired && (isRoomService || shouldLinkStay) && verifiedPhoneTenDigit
        ? verifiedPhoneTenDigit
        : customerPhone.trim();

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (isHotelOtpRequired) {
      const token = hotelPhoneToken || (restaurant ? getHotelPhoneToken(restaurant.id) : "");
      if (token) {
        headers["x-customer-phone-token"] = token;
      }
    }
    if (isRoomService || shouldLinkStay) {
      const pinToken =
        pinTokenOverride || hotelStayPinToken || (restaurant ? getHotelStayPinToken(restaurant.id) : "");
      if (pinToken) {
        headers["x-hotel-stay-pin-token"] = pinToken;
      }
    }

    // 15-second timeout — prevents placing=true getting permanently stuck if server hangs
    try {
      const res = await fetchWithTimeout(
        `${BASE}/api/menu/${restaurant!.id}/orders`,
        {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify({
            tableId: payloadTableId,
            tableNumber: tableNum,
            orderMode: isRoomService ? "room_service" : isDineIn ? "dine_in" : "takeaway",
            hotelRoomId: isRoomService
              ? selectedRoomId
              : shouldLinkStay && verifiedActiveStay
                ? verifiedActiveStay.roomId
                : undefined,
            linkToHotelStay: shouldLinkStay ? true : undefined,
            customerName: customerName.trim(),
            customerPhone: effectivePhone,
            notes:
              [
                orderType === "take_away" ? "Take Away" : null,
                extraNotes ?? null,
                notes.trim() || null,
              ]
                .filter(Boolean)
                .join(" · ") || undefined,
            items: cart.map((c) => ({ menuItemId: c.item.id, quantity: c.quantity })),
          }),
        },
        TIMEOUTS.ORDER,
      );
      // Read json-safely: non-JSON error pages (502 etc.) should not crash here
      if (!res.ok) {
        const errBody = await safeJson<{ error?: string; code?: string }>(res).catch(() => ({
          error: undefined,
          code: undefined,
        }));
        if (errBody.code === "PHONE_VERIFICATION_REQUIRED" && restaurant) {
          clearHotelPhoneToken(restaurant.id);
          setHotelPhoneToken("");
          setVerifiedPhoneTenDigit(null);
        }
        if (
          restaurant &&
          (errBody.code === "ROOM_PIN_REQUIRED" ||
            errBody.code === "ROOM_PIN_INVALID" ||
            errBody.code === "ROOM_PIN_LOCKED" ||
            errBody.code === "ROOM_PIN_RESET_PENDING" ||
            errBody.code === "ROOM_PIN_REVOKED")
        ) {
          clearHotelStayPinToken(restaurant.id);
          setHotelStayPinToken("");
          setVerifiedPinRoomId(null);
          setVerifiedPinStayId(null);
          if (errBody.code === "ROOM_PIN_RESET_PENDING") {
            setRoomPinResetPending(true);
            setRoomPinForgotNotice(
              errBody.error ??
                "Your Room PIN reset request has been submitted. Please ask the hotel to send you a secure reset link through Bitebend Messaging.",
            );
          } else if (errBody.code === "ROOM_PIN_REVOKED") {
            setRoomPinRevoked(true);
          } else {
            setRoomPinPrompted(true);
            setRoomPinError(errBody.error ?? "Please verify your 4-digit Room PIN.");
          }
        }
        if (errBody.code === "STAY_SESSION_CONFLICT") {
          throw new Error(
            errBody.error ??
              "This active session belongs to another hotel stay. Please select a different table or uncheck hotel stay linking.",
          );
        }
        throw new Error(errBody.error ?? "Failed to place order");
      }
      return await safeJson<{ id: number; items: Array<{ name: string; quantity: number; unitPrice: number; isVeg: boolean }> }>(res);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error("Request timed out. Please check with restaurant staff if your order was received.");
      }
      throw err;
    }
  };

  const handlePlaceOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    const effectivePhone =
      isHotelOtpRequired &&
      (orderType === "room_service" || (orderType === "dine_in" && linkToHotelStay)) &&
      verifiedPhoneTenDigit
        ? verifiedPhoneTenDigit
        : customerPhone;
    if (!customerName.trim() || !effectivePhone.trim()) return;
    if (!/^[6-9]\d{9}$/.test(effectivePhone.replace(/\s/g, ""))) {
      setPlaceError("Enter a valid 10-digit Indian mobile number");
      return;
    }

    let verifiedPinTokOverride: string | undefined;
    const isStayOrder =
      orderType === "room_service" || (orderType === "dine_in" && linkToHotelStay);
    if (isStayOrder && roomPinInput.trim().length === 4 && (!hotelStayPinToken || roomPinPrompted)) {
      const tok = await handleVerifyRoomPin(roomPinInput.trim());
      if (!tok) return;
      verifiedPinTokOverride = tok;
    }

    setPlacing(true);
    setPlaceError("");
    try {
      const data = await doPlaceOrder(undefined, verifiedPinTokOverride);
      setOrderId(data.id);
      setOrderTotal(total);
      // Capture items before clearing cart — PaymentBillView needs them
      setPlacedOrderItems(
        (data.items as Array<{ name: string; quantity: number; unitPrice: number; isVeg: boolean }> ?? []).map((i) => ({
          name: i.name,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          isVeg: i.isVeg,
        })),
      );
      setCart([]);
      setProofResult(null);
      setChatHandoffReady(false);

      // Non-blocking post-order messaging handoff mint (cookie-only; never blocks order success)
      const submittedPhone = effectivePhone.trim();
      const targetRestaurantId = restaurant?.id;
      if (targetRestaurantId && data.id && submittedPhone) {
        void (async () => {
          const controller = new AbortController();
          const timer = window.setTimeout(() => controller.abort(), 3500);
          try {
            const handoffRes = await fetch(`${BASE}/api/menu/messaging-handoff`, {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                restaurantId: targetRestaurantId,
                orderId: data.id,
                customerPhone: submittedPhone,
              }),
              signal: controller.signal,
            });
            if (handoffRes.ok) setChatHandoffReady(true);
          } catch {
            // Non-blocking: order flow completes cleanly even if handoff fails or times out
          } finally {
            window.clearTimeout(timer);
          }
        })();
      }

      setView("success");
    } catch (err) {
      setPlaceError(err instanceof Error ? err.message : "Failed to place order");
    } finally {
      setPlacing(false);
    }
  };

  const handleRazorpaySuccess = async (response: RazorpayResponse) => {
    // Verify payment server-side (best-effort — webhook handles marking paid if this fails)
    if (orderId && restaurant) {
      try {
        await fetchWithTimeout(
          `${BASE}/api/menu/${restaurant.id}/orders/${orderId}/verify-razorpay`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              razorpayPaymentId: response.razorpay_payment_id,
              razorpayOrderId: response.razorpay_order_id,
              razorpaySignature: response.razorpay_signature,
            }),
          },
        );
      } catch { /* Webhook will handle marking paid — non-fatal */ }
    }
    setRazorpayCheckout(null);
    setView("success");
  };

  const handleRazorpayDismiss = () => {
    // Customer closed the modal without paying — show success view anyway
    // (order is already placed; they can pay at the table or retry)
    setRazorpayCheckout(null);
    setView("success");
  };

  const handleUploadProof = async (file: File, forceReplace = false) => {
    if (!orderId || !restaurant) return;
    setUploadStage("uploading");
    // 60-second timeout — covers large screenshots on slow mobile connections
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      setUploadStage("verifying");
      const res = await fetchWithTimeout(
        `${BASE}/api/menu/${restaurant.id}/orders/${orderId}/payment-proof`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ screenshotBase64: base64, mimeType: file.type, forceReplace }),
        },
        TIMEOUTS.UPLOAD,
      );
      if (res.status === 409) {
        setProofResult({ ocrConfigured: false, alreadyHasScreenshot: true });
        return;
      }
      const data = await safeJson<ProofResult>(res);
      setProofResult(data);
    } catch (err) {
      const msg =
        err instanceof Error && err.name === "AbortError"
          ? "Upload timed out. Please check your connection and try again."
          : "Upload failed. Please try again.";
      setProofResult({ ocrConfigured: false, error: msg });
    } finally {
      setUploadStage("idle");
    }
  };

  const handleReplaceProof = (file: File) => handleUploadProof(file, true);

  // Register non-empty cart guard for sidebar navigation (Decision 6: no cart persistence)
  const nav = useOptionalCustomerNavigation();
  const setCartGuard = nav?.setCartGuard;
  const isCartGuardedView =
    view === "landing" || view === "menu" || view === "cart" || view === "form";

  useEffect(() => {
    if (!setCartGuard) return;
    if (cart.length > 0 && isCartGuardedView && restaurant?.orderingEligible !== false) {
      setCartGuard({ itemCount, restaurantName: restaurant?.name });
    } else {
      setCartGuard(null);
    }
  }, [setCartGuard, cart.length, itemCount, restaurant?.name, restaurant?.orderingEligible, isCartGuardedView]);

  useEffect(() => {
    return () => {
      setCartGuard?.(null);
    };
  }, [setCartGuard]);

  // ── View routing ────────────────────────────────────────────────────────────

  if (loading) return <LoadingView />;

  if (error || !restaurant) return <ErrorView error={error} />;

  // ── Ineligible restaurant ordering block (Decisions 5 & 7) ───────────────────
  if (restaurant.orderingEligible === false) {
    return (
      <div style={{ minHeight: "100dvh", backgroundColor: "#faf9f6", display: "flex", flexDirection: "column" }}>
        <header
          style={{
            position: "sticky",
            top: 0,
            zIndex: 20,
            backgroundColor: "#ffffff",
            borderBottom: "1px solid #ede8e3",
            padding: "0 16px",
            height: "56px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <SidebarMenuButton />
            <span style={{ fontSize: "16px", fontWeight: 800, color: "#1a0a00" }}>
              Bitebend
            </span>
          </div>
        </header>

        <main
          style={{
            flex: 1,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "24px 16px",
          }}
        >
          <div
            role="status"
            style={{
              width: "100%",
              maxWidth: "420px",
              backgroundColor: "#ffffff",
              border: "1px solid #ede8e3",
              borderRadius: "20px",
              padding: "28px 20px",
              textAlign: "center",
              boxShadow: "0 4px 20px rgba(0, 0, 0, 0.04)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "14px",
            }}
          >
            <div
              style={{
                width: "52px",
                height: "52px",
                borderRadius: "16px",
                backgroundColor: "#fff7ed",
                border: "1px solid #fed7aa",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <AlertCircle style={{ width: "26px", height: "26px", color: "#ea580c" }} />
            </div>

            <div>
              <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 800, color: "#1a0a00" }}>
                {restaurant.name}
              </h1>
              {restaurant.city && (
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#6b7280" }}>
                  {restaurant.city}
                </p>
              )}
            </div>

            <p style={{ margin: 0, fontSize: "14px", color: "#4b5563", lineHeight: 1.55 }}>
              {restaurant.unavailableMessage ||
                "This restaurant is currently unavailable and not accepting new online orders."}
            </p>

            <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: "8px", marginTop: "4px" }}>
              <button
                type="button"
                onClick={() => setLocation("/")}
                style={{
                  width: "100%",
                  height: "44px",
                  borderRadius: "12px",
                  border: "none",
                  backgroundColor: "#ea580c",
                  color: "#ffffff",
                  fontSize: "14px",
                  fontWeight: 700,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "8px",
                  cursor: "pointer",
                }}
              >
                <Compass style={{ width: "16px", height: "16px" }} />
                <span>Browse Restaurants</span>
              </button>

              <button
                type="button"
                onClick={() => setLocation("/current-orders")}
                style={{
                  width: "100%",
                  height: "42px",
                  borderRadius: "12px",
                  border: "1px solid #ede8e3",
                  backgroundColor: "#f5f0eb",
                  color: "#1a0a00",
                  fontSize: "13px",
                  fontWeight: 600,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "8px",
                  cursor: "pointer",
                }}
              >
                <ShoppingBag style={{ width: "15px", height: "15px", color: "#ea580c" }} />
                <span>View My Orders</span>
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }

  // ── Session lock guard (intercepts landing / menu / cart / checkout) ──────
  if (sessionLock && (view === "landing" || view === "menu" || view === "cart" || view === "form")) {
    return (
      <LockedSessionView
        lockType={sessionLock.lockType}
        billStatus={sessionLock.billStatus}
        billTotal={sessionLock.billTotal}
        billNumber={sessionLock.billNumber}
        tableOwnedByThisPhone={sessionLock.tableOwnedByThisPhone}
        isHotel={isHotelProperty}
        onBack={() => {
          if (sessionLock.lockType === "bill_locked") {
            setLocation("/");
          } else {
            initialTableLockDismissedRef.current = true;
            setSessionLock(null);
            setSelectedTableId(null);
            setManualTableNumber("");
            setOrderType(orderType === "room_service" ? "room_service" : "dine_in");
            setView("landing");
          }
        }}
        onChooseAnotherTable={() => {
          initialTableLockDismissedRef.current = true;
          const lockedId = selectedTableId ?? parsedUrlTableId;
          if (lockedId !== null) {
            setTables((prev) =>
              prev.map((t) => (t.id === lockedId ? { ...t, isOccupied: true } : t)),
            );
          }
          setSessionLock(null);
          setSelectedTableId(null);
          setManualTableNumber("");
          setOrderType("dine_in");
          setTableInputError("");
          clearOrderContext(rawParam);
          setView("landing");
          void refreshTables();
        }}
        onSwitchToTakeAway={
          isHotelProperty
            ? undefined
            : () => {
                initialTableLockDismissedRef.current = true;
                setSessionLock(null);
                setOrderType("take_away");
                setSelectedArea(null);
                setSelectedTableId(null);
                setManualTableNumber("");
                setTableInputError("");
                setView("menu");
              }
        }
        onViewMyOrders={goToMyOrders}
      />
    );
  }

  if (view === "landing") {
    return (
      <LandingView
        restaurant={restaurant}
        orderType={orderType}
        setOrderType={setOrderType}
        takeAwayOnly={takeAwayOnly}
        noDineInTables={noDineInTables}
        hasAreas={hasAreas}
        areas={areas}
        selectedArea={selectedArea}
        setSelectedArea={setSelectedArea}
        manualTableNumber={manualTableNumber}
        setManualTableNumber={setManualTableNumber}
        selectedTableId={selectedTableId}
        setSelectedTableId={setSelectedTableId}
        tableInputError={tableInputError}
        setTableInputError={setTableInputError}
        tablesInArea={tablesInArea}
        hotel={hotelMeta}
        selectedFloorId={selectedFloorId}
        setSelectedFloorId={setSelectedFloorId}
        selectedRoomId={selectedRoomId}
        setSelectedRoomId={(roomId) => {
          setSelectedRoomId(roomId);
          setRoomPinInput("");
          setRoomPinError("");
          setRoomPinForgotNotice("");
          setRoomPinPrompted(false);
          const rm = roomId !== null ? hotelMeta?.rooms.find((r) => r.id === roomId) : null;
          setRoomPinResetPending(
            Boolean(
              rm?.pinStatus === "reset_requested" ||
                rm?.pinStatus === "reset_link_sent" ||
                rm?.pinStatus === "reset_pending",
            ),
          );
          setRoomPinRevoked(rm?.pinStatus === "revoked");
        }}
        roomGuestPhone={customerPhone}
        onRoomGuestPhoneChange={(phone) => {
          setCustomerPhone(phone);
          lsSet("ts_phone", phone);
        }}
        verifiedPhoneTenDigit={isHotelOtpRequired ? verifiedPhoneTenDigit : null}
        verifiedActiveStay={verifiedActiveStay}
        otpChallengeId={otpChallengeId}
        otpMaskedPhone={otpMaskedPhone}
        otpSending={otpSending}
        otpConfirming={otpConfirming}
        otpError={otpError}
        roomAccessError={roomAccessError}
        roomPinPrompted={roomPinPrompted}
        roomPinVerified={
          Boolean(hotelStayPinToken) &&
          !roomPinResetPending &&
          !roomPinRevoked &&
          !roomPinPrompted &&
          Boolean(selectedRoomObj) &&
          (verifiedPinRoomId === null || verifiedPinRoomId === selectedRoomObj?.id)
        }
        roomPinResetPending={roomPinResetPending}
        roomPinInput={roomPinInput}
        onRoomPinInputChange={(v) => {
          setRoomPinInput(v);
          setRoomPinError("");
        }}
        roomPinVerifying={roomPinVerifying}
        roomPinError={roomPinError}
        roomPinForgotSubmitting={roomPinForgotSubmitting}
        roomPinForgotNotice={roomPinForgotNotice}
        onVerifyRoomPin={() => {
          void handleVerifyRoomPin();
        }}
        onForgotRoomPin={handleForgotRoomPin}
        onRequestHotelOtp={handleRequestHotelOtp}
        onConfirmHotelOtp={handleConfirmHotelOtp}
        onResetHotelOtp={() => {
          setOtpChallengeId(null);
          setOtpMaskedPhone(null);
          setOtpError("");
        }}
        onClearRoomAccessError={() => setRoomAccessError("")}
        onContinue={() => void handleContinueFromLanding()}
        onOpenAmenities={
          isHotelProperty
            ? () => {
                if (selectedFloorId === null && (hotelMeta?.floors.length ?? 0) === 1) {
                  setSelectedFloorId(hotelMeta!.floors[0].id);
                }
                setView("amenities");
              }
            : undefined
        }
        canContinue={canContinueFromLanding}
        checkingAvailability={checkingAvailability}
        qrError={qrError}
      />
    );
  }

  if (view === "amenities") {
    return (
      <AmenitiesView
        restaurant={restaurant}
        hotel={hotelMeta}
        selectedFloorId={selectedFloorId}
        setSelectedFloorId={(fid) => {
          setSelectedFloorId(fid);
          setSelectedRoomId(null);
        }}
        selectedRoomId={selectedRoomId}
        setSelectedRoomId={(rid) => {
          setSelectedRoomId(rid);
        }}
        guestPhone={customerPhone}
        onGuestPhoneChange={(phone) => {
          setCustomerPhone(phone);
          lsSet("ts_phone", phone);
        }}
        verifiedPhoneTenDigit={isHotelOtpRequired ? verifiedPhoneTenDigit : null}
        hotelPhoneToken={hotelPhoneToken}
        otpRequired={isHotelOtpRequired}
        guestName={customerName}
        onBackToLanding={() => setView("landing")}
        onGoToFoodOrdering={() => setView("landing")}
      />
    );
  }

  if (view === "success" && orderId) {
    return (
      <OrderSuccessView
        orderId={orderId}
        orderTotal={orderTotal}
        orderType={orderType}
        restaurant={restaurant}
        manualTableNumber={manualTableNumber}
        roomNumber={selectedRoomObj?.roomNumber ?? null}
        floorName={selectedFloorObj?.name ?? null}
        uploadingProof={uploadStage !== "idle"}
        proofResult={proofResult}
        onUploadProof={handleUploadProof}
        onReplaceProof={handleReplaceProof}
        onGoToMenu={() => {
          setView("menu");
          setOrderId(null);
          setNotes("");
          setPlaceError("");
          setProofResult(null);
          setChatHandoffReady(false);
        }}
        onGoToOrders={goToMyOrders}
        chatHandoffReady={chatHandoffReady}
      />
    );
  }

  if (view === "razorpay_checkout" && razorpayCheckout) {
    return (
      <div style={{
        minHeight: "100dvh", display: "flex", flexDirection: "column",
        alignItems: "center", justifyContent: "center",
        background: "#faf9f6", padding: "24px",
      }}>
        <RazorpayCheckout
          keyId={razorpayCheckout.keyId}
          razorpayOrderId={razorpayCheckout.razorpayOrderId}
          amountPaise={razorpayCheckout.amountPaise}
          restaurantName={razorpayCheckout.restaurantName}
          customerName={razorpayCheckout.customerName}
          customerPhone={razorpayCheckout.customerPhone}
          onSuccess={handleRazorpaySuccess}
          onDismiss={handleRazorpayDismiss}
        />
        <div style={{ textAlign: "center", maxWidth: "320px" }}>
          <div style={{
            width: "56px", height: "56px", borderRadius: "50%",
            background: "#fff7ed", border: "2px solid #fed7aa",
            display: "flex", alignItems: "center", justifyContent: "center",
            margin: "0 auto 16px",
          }}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
              <path d="M12 2L2 7l10 5 10-5-10-5z" stroke="#ea580c" strokeWidth="2" strokeLinejoin="round"/>
              <path d="M2 17l10 5 10-5" stroke="#ea580c" strokeWidth="2" strokeLinejoin="round"/>
              <path d="M2 12l10 5 10-5" stroke="#ea580c" strokeWidth="2" strokeLinejoin="round"/>
            </svg>
          </div>
          <p style={{ fontWeight: 700, fontSize: "18px", color: "#111827", marginBottom: "8px" }}>
            Complete Your Payment
          </p>
          <p style={{ fontSize: "13px", color: "#6b7280", lineHeight: 1.5 }}>
            A secure payment window should open. If it didn't appear, please check if your browser blocked a popup.
          </p>
          <button
            onClick={handleRazorpayDismiss}
            style={{
              marginTop: "20px", fontSize: "13px", color: "#6b7280",
              background: "none", border: "none", cursor: "pointer",
              textDecoration: "underline",
            }}
          >
            Skip — I'll pay later
          </button>
        </div>
      </div>
    );
  }

  if (view === "payment_bill" && orderId) {
    return (
      <PaymentBillView
        orderId={orderId}
        orderTotal={orderTotal}
        restaurant={restaurant}
        orderType={orderType}
        manualTableNumber={manualTableNumber}
        roomNumber={selectedRoomObj?.roomNumber ?? null}
        floorName={selectedFloorObj?.name ?? null}
        customerName={customerName.trim()}
        orderItems={placedOrderItems}
        uploadStage={uploadStage}
        proofResult={proofResult}
        onUploadProof={handleUploadProof}
        onPrevious={() => {
          setView("menu");
          setOrderId(null);
          setNotes("");
          setPlaceError("");
          setProofResult(null);
        }}
        onNext={() => setView("success")}
        onCashPayment={() => setView("success")}
      />
    );
  }

  if (view === "form") {
    const activeStayRoomMeta = verifiedActiveStay
      ? hotelMeta?.rooms.find((r) => r.id === verifiedActiveStay.roomId) ?? null
      : null;
    const checkoutRoomMeta =
      orderType === "room_service" ? selectedRoomObj : activeStayRoomMeta;
    const checkoutPinRequired =
      (orderType === "room_service" && Boolean(selectedRoomObj?.pinRequired)) ||
      (orderType === "dine_in" && linkToHotelStay && Boolean(activeStayRoomMeta?.pinRequired)) ||
      roomPinPrompted;
    const checkoutPinResetPending =
      roomPinResetPending ||
      checkoutRoomMeta?.pinStatus === "reset_requested" ||
      checkoutRoomMeta?.pinStatus === "reset_link_sent" ||
      checkoutRoomMeta?.pinStatus === "reset_pending";
    const checkoutPinRevoked =
      roomPinRevoked || checkoutRoomMeta?.pinStatus === "revoked";
    const checkoutPinVerified =
      Boolean(hotelStayPinToken) &&
      !checkoutPinResetPending &&
      !checkoutPinRevoked &&
      !roomPinPrompted &&
      (orderType === "room_service"
        ? verifiedPinRoomId === null || verifiedPinRoomId === selectedRoomObj?.id
        : verifiedPinStayId === null ||
          !verifiedActiveStay ||
          verifiedPinStayId === verifiedActiveStay.id);

    return (
      <CheckoutView
        restaurant={restaurant}
        cart={cart}
        orderType={orderType}
        manualTableNumber={manualTableNumber}
        roomNumber={selectedRoomObj?.roomNumber ?? null}
        floorName={selectedFloorObj?.name ?? null}
        otpRequired={isHotelOtpRequired}
        roomPhoneLock={selectedRoomObj?.roomPhoneLock ?? false}
        verifiedPhoneTenDigit={isHotelOtpRequired ? verifiedPhoneTenDigit : null}
        verifiedActiveStay={verifiedActiveStay}
        linkToHotelStay={linkToHotelStay}
        onLinkToHotelStayChange={(linked) => {
          setLinkToHotelStay(linked);
          setRoomPinError("");
          setPlaceError("");
          if (!linked) {
            setRoomPinPrompted(false);
            setRoomPinResetPending(false);
            setRoomPinRevoked(false);
            setRoomPinForgotNotice("");
          }
        }}
        onSwitchVerifiedPhone={() => {
          clearHotelPhoneToken(restaurant.id);
          setHotelPhoneToken("");
          setVerifiedPhoneTenDigit(null);
          setVerifiedActiveStay(null);
          setOtpChallengeId(null);
          setOtpMaskedPhone(null);
          setView("landing");
        }}
        roomPinRequired={checkoutPinRequired}
        roomPinVerified={checkoutPinVerified}
        roomPinResetPending={checkoutPinResetPending}
        roomPinRevoked={checkoutPinRevoked}
        roomPinInput={roomPinInput}
        onRoomPinInputChange={(v) => {
          setRoomPinInput(v);
          setRoomPinError("");
          setPlaceError("");
        }}
        roomPinVerifying={roomPinVerifying}
        roomPinError={roomPinError}
        roomPinForgotSubmitting={roomPinForgotSubmitting}
        roomPinForgotNotice={roomPinForgotNotice}
        onVerifyRoomPin={() => {
          void handleVerifyRoomPin();
        }}
        onForgotRoomPin={handleForgotRoomPin}
        customerName={customerName}
        onCustomerNameChange={(name) => {
          setCustomerName(name);
          lsSet("ts_name", name);
        }}
        customerPhone={customerPhone}
        onCustomerPhoneChange={(phone) => {
          setCustomerPhone(phone);
          lsSet("ts_phone", phone);
        }}
        notes={notes}
        onNotesChange={setNotes}
        subtotal={subtotal}
        tax={tax}
        total={total}
        placing={placing}
        placeError={placeError}
        onSubmit={handlePlaceOrder}
        onBack={() => setView("cart")}
      />
    );
  }

  if (view === "cart") {
    return (
      <CartView
        cart={cart}
        itemCount={itemCount}
        subtotal={subtotal}
        tax={tax}
        total={total}
        restaurant={restaurant}
        onAdd={addToCart}
        onRemove={removeFromCart}
        onClose={() => setView("menu")}
        onCheckout={() => setView("form")}
        onMyOrders={goToMyOrders}
      />
    );
  }

  return (
    <MenuView
      restaurant={restaurant}
      categories={serviceCategories}
      filteredCategories={filteredCategories}
      allItems={allItems}
      activeCategory={activeCategory}
      searchQuery={searchQuery}
      orderType={orderType}
      manualTableNumber={manualTableNumber}
      selectedRoomId={selectedRoomObj?.id ?? selectedRoomId}
      selectedRoomNumber={selectedRoomObj?.roomNumber}
      selectedFloorName={selectedFloorObj?.name}
      complimentaryAmenities={hotelMeta?.complimentaryAmenities ?? []}
      guestPhone={customerPhone}
      onGuestPhoneChange={(phone) => {
        setCustomerPhone(phone);
        lsSet("ts_phone", phone);
      }}
      verifiedPhoneTenDigit={isHotelOtpRequired ? verifiedPhoneTenDigit : null}
      hotelPhoneToken={hotelPhoneToken}
      otpRequired={isHotelOtpRequired}
      guestName={customerName}
      modeSwitchNotice={modeSwitchNotice}
      takeAwayOnly={takeAwayOnly}
      itemCount={itemCount}
      subtotal={subtotal}
      tableId={
        orderType === "take_away" || orderType === "room_service"
          ? undefined
          : (selectedTableId ? String(selectedTableId) : params.tableId)
      }
      getQty={getQty}
      onAdd={(item) => {
        setModeSwitchNotice("");
        addToCart(item);
      }}
      onRemove={removeFromCart}
      onSelectCategory={(id) => {
        setActiveCategory(id);
        setSearchQuery("");
      }}
      onSearch={setSearchQuery}
      onChangeMode={() => {
        setModeSwitchNotice("");
        clearOrderContext(rawParam);
        if (window.location.search) {
          window.history.replaceState({}, "", window.location.pathname);
        }
        setView("landing");
        void refreshTables();
      }}
      onMyOrders={goToMyOrders}
      onOpenCart={async () => {
        const phone = customerPhone.trim();
        const effectiveTableId =
          orderType === "take_away" || orderType === "room_service"
            ? null
            : (resolvedSelectedTable?.id ?? selectedTableId ?? parsedUrlTableId);
        const tableNum =
          orderType === "take_away" || orderType === "room_service"
            ? null
            : resolvedQualifiedTableNumber;
        if (phone || tableNum || effectiveTableId) {
          const lock = await checkSessionStatus(phone, tableNum, effectiveTableId);
          if (lock) {
            if (lock.lockType === "table_occupied" && effectiveTableId) {
              setTables((prev) =>
                prev.map((t) => (t.id === effectiveTableId ? { ...t, isOccupied: true } : t)),
              );
            }
            setSessionLock(lock);
            return;
          }
        }
        setView("cart");
      }}
    />
  );
}
