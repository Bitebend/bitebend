import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useParams, useLocation } from "wouter";
import { normalizeRestaurantParam } from "@workspace/url-utils";
import { fetchWithTimeout, safeJson, extractApiError, TIMEOUTS } from "@/lib/net";
import { lsGet, lsSet, getSavedOrderContext, saveOrderContext, clearOrderContext, OTHER_TABLES_AREA } from "./menu/utils";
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
} from "./menu/types";
import { LoadingView } from "./menu/LoadingView";
import { ErrorView } from "./menu/ErrorView";
import { LandingView } from "./menu/LandingView";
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

  const rawParam = useMemo(
    () => normalizeRestaurantParam(params.restaurantId ?? ""),
    [params.restaurantId],
  );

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
    urlModeRaw === "dine_in" || urlModeRaw === "take_away" ? urlModeRaw : null;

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

  const [cart, setCart] = useState<CartItem[]>([]);
  const [view, setView] = useState<ViewState>(() => {
    if (hasMalformedUrlTableId) return "landing";
    if (isReturningToMenu) {
      if (urlMode === "take_away") return "menu";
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
  const [tableInputError, setTableInputError] = useState("");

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
      orderType === "take_away"
        ? null
        : selectedTableId ?? parsedUrlTableId;
    if (activeTid) q.set("tid", String(activeTid));
    if (orderType) q.set("mode", orderType);
    setLocation(`/my-orders?${q.toString()}`);
  }, [rawParam, orderType, selectedTableId, parsedUrlTableId, setLocation]);

  // ── Session lock state ───────────────────────────────────────────────────
  const [sessionLock, setSessionLock] = useState<SessionLockState | null>(null);
  const loadLockCheckedRef = useRef(false);
  const initialTableLockDismissedRef = useRef(false);
  const routeSyncedRef = useRef(false);
  const prevRouteRef = useRef<{ rawParam: string; tableId: string; search: string }>({
    rawParam,
    tableId: params.tableId ?? "",
    search: currentSearch,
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
    ): Promise<SessionLockState | null> => {
      if (!rawParam || (!phone && !tableNum && !tableIdNum)) return null;
      try {
        const qs: string[] = [];
        if (phone) qs.push(`phone=${encodeURIComponent(phone)}`);
        if (tableNum) qs.push(`tableNumber=${encodeURIComponent(tableNum)}`);
        if (tableIdNum) qs.push(`tableId=${encodeURIComponent(String(tableIdNum))}`);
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
    [rawParam],
  );

  const refreshTables = useCallback(async () => {
    if (!rawParam) return;
    try {
      const r = await fetchWithTimeout(
        `${BASE}/api/menu/${encodeURIComponent(rawParam)}`,
        {},
        TIMEOUTS.SHORT,
      );
      if (!r.ok) return;
      const data = await safeJson<{ restaurant?: RestaurantData; tables?: TableData[] }>(r);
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
    if (view !== "landing" || !restaurant || restaurant.seatingLabel === null) return;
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
    const routeOrSearchChanged =
      restaurantChanged || prev.tableId !== tableIdStr || prev.search !== currentSearch;
    prevRouteRef.current = { rawParam, tableId: tableIdStr, search: currentSearch };

    if (restaurantChanged) {
      setLoading(true);
      setError(null);
      setRestaurant(null);
      setCategories([]);
      setTables([]);
      setCart([]);
      setOrderId(null);
      setActiveCategory(null);
      setSearchQuery("");
    }

    if (routeOrSearchChanged) {
      routeSyncedRef.current = false;
      setOrderType(null);
      setSelectedArea(null);
      setManualTableNumber("");
      setSelectedTableId(null);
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
          {},
          TIMEOUTS.DEFAULT,
        );
        if (!r.ok) {
          const msg = await extractApiError(r, "Restaurant not found");
          if (!cancelled) {
            setError(msg);
          }
          return;
        }
        const data = await safeJson<{ restaurant: RestaurantData; categories: CategoryData[]; tables: TableData[] }>(r);
        if (cancelled) return;
        const loadedTables = data.tables ?? [];
        setRestaurant(data.restaurant);
        setCategories(data.categories);
        setTables(loadedTables);
        // Save recent restaurant context for seamless resume from Bitebend Home
        try {
          lsSet(
            "bb_last_restaurant",
            JSON.stringify({
              slug: rawParam,
              name: data.restaurant.name,
              tableId: parsedUrlTableId ? String(parsedUrlTableId) : null,
              visitedAt: Date.now(),
            }),
          );
        } catch {
          /* ignore */
        }

        const realAreas = Array.from(
          new Set(loadedTables.map((t) => t.area?.trim()).filter((a): a is string => !!a)),
        );
        const computedHasAreas = realAreas.length > 0;
        const latestSaved = getSavedOrderContext(rawParam);

        if (data.restaurant.seatingLabel === null) {
          setOrderType("take_away");
          setSelectedArea(null);
          setSelectedTableId(null);
          setManualTableNumber("");
          setQrError("");
          setView("menu");
        } else if (hasMalformedUrlTableId) {
          setQrError("Invalid table QR code. Please select an available table or choose Take Away.");
          setOrderType(null);
          setSelectedArea(null);
          setSelectedTableId(null);
          setManualTableNumber("");
          setView("landing");
        } else if (parsedUrlTableId !== null) {
          const tableEntry = loadedTables.find((t) => t.id === parsedUrlTableId);
          if (!tableEntry) {
            setQrError("This table QR code is invalid or no longer exists. Please select an available table or choose Take Away.");
            setOrderType(null);
            setSelectedArea(null);
            setSelectedTableId(null);
            setManualTableNumber("");
            setView("landing");
          } else {
            setQrError("");
            const matchesSavedForThisTable =
              !isReturningToMenu && latestSaved?.sourceUrlTableId === parsedUrlTableId;

            if (isReturningToMenu && urlMode === "take_away") {
              setOrderType("take_away");
              setSelectedArea(null);
              setSelectedTableId(null);
              setManualTableNumber("");
              setView("menu");
            } else if (matchesSavedForThisTable && latestSaved) {
              if (latestSaved.orderType === "take_away") {
                setOrderType("take_away");
                setSelectedArea(null);
                setSelectedTableId(null);
                setManualTableNumber("");
                setView(latestSaved.lastView === "menu" ? "menu" : "landing");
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
                      `${data.restaurant.seatingLabel ?? "Table"} ${savedTbl.tableNumber} is currently occupied. Please choose another available ${(data.restaurant.seatingLabel ?? "table").toLowerCase()} or switch to Take Away.`,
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
                  `${data.restaurant.seatingLabel ?? "Table"} ${tableEntry.tableNumber} is currently occupied. Please choose another available ${(data.restaurant.seatingLabel ?? "table").toLowerCase()} or switch to Take Away.`,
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

          if (isReturningToMenu && urlMode === "take_away") {
            setOrderType("take_away");
            setSelectedArea(null);
            setSelectedTableId(null);
            setManualTableNumber("");
            setView("menu");
          } else if (matchesSavedRestaurantCtx && latestSaved) {
            if (latestSaved.orderType === "take_away") {
              setOrderType("take_away");
              setSelectedArea(null);
              setSelectedTableId(null);
              setManualTableNumber("");
              setView(latestSaved.lastView === "landing" ? "landing" : "menu");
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
              setOrderType(urlMode);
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
  }, [rawParam, params.tableId, parsedUrlTableId, hasMalformedUrlTableId, currentSearch, isReturningToMenu, urlMode]);

  useEffect(() => {
    if (!restaurant) return;
    if (restaurant.seatingLabel === null) {
      if (orderType !== "take_away") setOrderType("take_away");
      if (view === "landing") setView("menu");
    }
  }, [restaurant, orderType, view]);

  // Persist active order context to session storage during landing selection & menu browsing
  useEffect(() => {
    if (!routeSyncedRef.current || !rawParam || !restaurant || restaurant.seatingLabel === null || hasMalformedUrlTableId) return;
    if ((view === "landing" || view === "menu") && orderType) {
      saveOrderContext(rawParam, {
        orderType,
        selectedArea: orderType === "dine_in" ? selectedArea : null,
        manualTableNumber: orderType === "dine_in" ? manualTableNumber : "",
        selectedTableId: orderType === "dine_in" ? selectedTableId : null,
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
      !hasMalformedUrlTableId &&
      parsedUrlTableId !== null
        ? parsedUrlTableId
        : null;
    const effectiveTableId =
      orderType === "take_away" ? null : (selectedTableId ?? urlTableCandidate);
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
      orderType === "take_away" ? null : (selectedTableId ?? parsedUrlTableId);
    const tableEntry = effectiveTableId
      ? tables.find((t) => t.id === effectiveTableId) ?? null
      : null;
    const resolvedAreaForPoll = tableEntry
      ? tableEntry.area?.trim() || null
      : selectedArea === OTHER_TABLES_AREA
        ? null
        : selectedArea?.trim() || null;
    const tableNum = orderType === "take_away"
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
  const takeAwayOnly = !restaurant || restaurant.seatingLabel === null;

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

  const canContinueFromLanding = useMemo(() => {
    if (!orderType) return false;
    if (orderType === "take_away") return true;
    if (hasAreas && !selectedArea) return false;
    if (!resolvedSelectedTable || resolvedSelectedTable.isOccupied) return false;
    return tablesInArea.some((t) => t.id === resolvedSelectedTable.id && !t.isOccupied);
  }, [orderType, hasAreas, selectedArea, resolvedSelectedTable, tablesInArea]);

  // ── ALL HOOKS MUST APPEAR BEFORE ANY CONDITIONAL RETURN ────────────────────
  const allItems = categories.flatMap((c) => c.items);

  const filteredCategories = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const source = activeCategory
      ? categories.filter((c) => c.id === activeCategory)
      : categories;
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
  }, [categories, searchQuery, activeCategory]);

  const handleContinueFromLanding = async () => {
    if (!orderType || checkingAvailability) return;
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
              `${restaurant?.seatingLabel ?? "Table"} ${occupiedNum} just became occupied. Please choose another available ${(restaurant?.seatingLabel ?? "table").toLowerCase()} or switch to Take Away.`,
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

  const doPlaceOrder = async (extraNotes?: string) => {
    const tableNum = orderType === "dine_in" ? resolvedQualifiedTableNumber : null;
    const payloadTableId =
      orderType === "dine_in" ? (resolvedSelectedTable?.id ?? selectedTableId) : null;
    // 15-second timeout — prevents placing=true getting permanently stuck if server hangs
    try {
      const res = await fetchWithTimeout(
        `${BASE}/api/menu/${restaurant!.id}/orders`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            tableId: payloadTableId,
            tableNumber: tableNum,
            customerName: customerName.trim(),
            customerPhone: customerPhone.trim(),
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
        const msg = await extractApiError(res, "Failed to place order");
        throw new Error(msg);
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
    if (!customerName.trim() || !customerPhone.trim()) return;
    if (!/^[6-9]\d{9}$/.test(customerPhone.replace(/\s/g, ""))) {
      setPlaceError("Enter a valid 10-digit Indian mobile number");
      return;
    }
    setPlacing(true);
    setPlaceError("");
    try {
      const data = await doPlaceOrder();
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
      const submittedPhone = customerPhone.trim();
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
        onBack={() => {
          if (sessionLock.lockType === "bill_locked") {
            setLocation("/");
          } else {
            initialTableLockDismissedRef.current = true;
            setSessionLock(null);
            setSelectedTableId(null);
            setManualTableNumber("");
            setOrderType("dine_in");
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
        onSwitchToTakeAway={() => {
          initialTableLockDismissedRef.current = true;
          setSessionLock(null);
          setOrderType("take_away");
          setSelectedArea(null);
          setSelectedTableId(null);
          setManualTableNumber("");
          setTableInputError("");
          setView("menu");
        }}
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
        onContinue={() => void handleContinueFromLanding()}
        canContinue={canContinueFromLanding}
        checkingAvailability={checkingAvailability}
        qrError={qrError}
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
    return (
      <CheckoutView
        restaurant={restaurant}
        cart={cart}
        orderType={orderType}
        manualTableNumber={manualTableNumber}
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
      categories={categories}
      filteredCategories={filteredCategories}
      allItems={allItems}
      activeCategory={activeCategory}
      searchQuery={searchQuery}
      orderType={orderType}
      manualTableNumber={manualTableNumber}
      takeAwayOnly={takeAwayOnly}
      itemCount={itemCount}
      subtotal={subtotal}
      tableId={orderType === "take_away" ? undefined : (selectedTableId ? String(selectedTableId) : params.tableId)}
      getQty={getQty}
      onAdd={addToCart}
      onRemove={removeFromCart}
      onSelectCategory={(id) => {
        setActiveCategory(id);
        setSearchQuery("");
      }}
      onSearch={setSearchQuery}
      onChangeMode={() => {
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
          orderType === "take_away" ? null : (resolvedSelectedTable?.id ?? selectedTableId ?? parsedUrlTableId);
        const tableNum = orderType === "take_away" ? null : resolvedQualifiedTableNumber;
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
