import { useEffect, useState, useCallback, useRef } from "react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { apiFetch, normalizeScreenshotSrc } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { useLocation } from "wouter";
import { useOrderNotifications } from "@/hooks/useOrderNotifications";
import type {
  Order,
  DashboardStats,
  SessionSummary,
  SessionBill,
  ScreenshotInboxEntry,
  ScreenshotInboxPage,
  ActiveWaiter,
  HotelFloor,
  HotelRoom,
  HotelOverviewResponse,
  OwnerPhoneSearchOrder,
  OwnerPhoneSearchResponse,
} from "@/lib/types";
import { HistoryTab } from "@/pages/history/HistoryTab";
import {
  IndianRupee,
  ShoppingBag,
  Clock,
  ChefHat,
  MessageCircle,
  Loader2,
  RefreshCw,
  AlertCircle,
  CreditCard,
  XCircle,
  AlertTriangle,
  CheckCircle2,
  ShieldCheck,
  BadgeCheck,
  ScanLine,
  Send,
  UserCheck,
  ZoomIn,
  ZoomOut,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  UtensilsCrossed,
  Receipt,
  Camera,
  Eye,
  FileText,
  Inbox,
  Link2,
  Archive,
  RotateCcw,
  RotateCw,
  ImageOff,
  Volume2,
  VolumeX,
  Undo2,
  User,
  BedDouble,
  Search,
  Phone,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { formatTableSessionCardLabel, formatSingleTableLabel, splitSessionTableLabel } from "@/lib/tableLabel";

const NEW_BADGE_ELIGIBLE_ORDER_STATUSES = new Set([
  "ordered",
  "pending_payment",
  "awaiting_confirmation",
  "pending",
  "confirmed",
]);

// ─── Status config ─────────────────────────────────────────────────────────────

const STATUS_CONFIG: Record<string, { label: string; color: string }> = {
  ordered: {
    label: "Ordered",
    color: "bg-yellow-100 text-yellow-800 border-yellow-200",
  },
  pending_payment: {
    label: "Ordered",
    color: "bg-yellow-100 text-yellow-800 border-yellow-200",
  },
  awaiting_confirmation: {
    label: "Ordered",
    color: "bg-yellow-100 text-yellow-800 border-yellow-200",
  },
  pending: {
    label: "Ordered",
    color: "bg-yellow-100 text-yellow-800 border-yellow-200",
  },
  confirmed: {
    label: "Ordered",
    color: "bg-yellow-100 text-yellow-800 border-yellow-200",
  },
  preparing: {
    label: "Preparing",
    color: "bg-purple-100 text-purple-800 border-purple-200",
  },
  ready: {
    label: "Ready",
    color: "bg-green-100 text-green-800 border-green-200",
  },
  completed: {
    label: "Completed",
    color: "bg-gray-100 text-gray-600 border-gray-200",
  },
  cancelled: {
    label: "Cancelled",
    color: "bg-red-100 text-red-600 border-red-200",
  },
  payment_failed: {
    label: "Payment Failed",
    color: "bg-red-100 text-red-700 border-red-300",
  },
};

const LEGACY_ENTRY = new Set([
  "ordered",
  "pending_payment",
  "awaiting_confirmation",
  "pending",
  "confirmed",
]);

function getNextStatus(status: string): string | null {
  if (LEGACY_ENTRY.has(status)) return "preparing";
  if (status === "preparing") return "ready";
  if (status === "ready") return "completed";
  return null;
}

const ACTIVE_STATUSES = [
  "ordered",
  "pending_payment",
  "awaiting_confirmation",
  "pending",
  "confirmed",
  "preparing",
  "ready",
];

function extractUtr(notes: string | null | undefined): string | null {
  if (!notes) return null;
  const m = notes.match(/UTR:\s*([A-Za-z0-9]+)/);
  return m ? m[1] : null;
}

interface OcrData {
  amount: number | null;
  utr: string | null;
  status: string | null;
  merchant: string | null;
  timestamp: string | null;
  confidence: number;
  ocrConfigured: boolean;
  error?: string;
}

interface PaymentInboxEntry {
  id: number;
  restaurantId: number;
  receivedAt: string;
  senderJid: string | null;
  senderPhone: string | null;
  source: string;
  matchStatus: "matched" | "unmatched" | "ambiguous";
  matchedSessionId: number | null;
  matchedBillId: number | null;
  matchingStrategy: string | null;
  isDuplicate: boolean;
  hasScreenshot: boolean;
  createdAt: string;
  updatedAt: string;
}

interface PaymentInboxResponse {
  entries: PaymentInboxEntry[];
  total: number;
  page: number;
  totalPages: number;
}

// ─── Main dashboard ────────────────────────────────────────────────────────────

export default function Dashboard() {
  const { user } = useAuth();
  const [, navigate] = useLocation();
  const [activeTab, setActiveTab] = useState<
    "live" | "payment-inbox" | "history"
  >("live");
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);

  // Payment Screenshot Inbox
  const [paymentInbox, setPaymentInbox] = useState<PaymentInboxEntry[]>([]);
  const [paymentInboxTotal, setPaymentInboxTotal] = useState(0);
  const [paymentInboxStatus] = useState<
    "all" | "matched" | "unmatched" | "ambiguous"
  >("all");
  const [viewingInboxId, setViewingInboxId] = useState<number | null>(null);
  const [inboxImages, setInboxImages] = useState<Map<number, string>>(
    new Map(),
  );
  const [loadingInboxImageId, setLoadingInboxImageId] = useState<number | null>(
    null,
  );
  const [inboxImageError, setInboxImageError] = useState<{ inboxId: number; message: string } | null>(null);
  const [retryingInboxId, setRetryingInboxId] = useState<number | null>(null);
  const [expandedSessions, setExpandedSessions] = useState<Set<number>>(
    () => new Set(),
  );
  const [newOrderSessionIds, setNewOrderSessionIds] = useState<Set<number>>(
    () => {
      try {
        return new Set<number>(
          JSON.parse(localStorage.getItem("bb_new_session_badges") ?? "[]"),
        );
      } catch {
        return new Set();
      }
    },
  );
  const [showPasswordReminder, setShowPasswordReminder] = useState(() => {
    try {
      const ts = localStorage.getItem("bb_pw_reminder_dismissed_at");
      if (!ts) return true;
      return Date.now() - parseInt(ts, 10) > 30 * 24 * 60 * 60 * 1000;
    } catch {
      return false;
    }
  });
  const [loading, setLoading] = useState(true);
  const [updatingId, setUpdatingId] = useState<number | null>(null);
  const [verifyingId, setVerifyingId] = useState<number | null>(null);
  const [rejectingId, setRejectingId] = useState<number | null>(null);
  const [orderErrors, setOrderErrors] = useState<Record<number, string>>({});

  // Tracks the last WhatsApp tab opened by "Send Bill".
  const waWindowRef = useRef<Window | null>(null);

  // Session bill generation
  const [generatingBillId, setGeneratingBillId] = useState<number | null>(null);

  // Session bill: send / approve / reject / mark-paid
  const [sendingBillSessionId, setSendingBillSessionId] = useState<
    number | null
  >(null);
  const [approvingBillSessionId, setApprovingBillSessionId] = useState<
    number | null
  >(null);
  const [rejectingBillSessionId, setRejectingBillSessionId] = useState<
    number | null
  >(null);
  const [markingPaidSessionId, setMarkingPaidSessionId] = useState<
    number | null
  >(null);

  // Session bill screenshot viewer
  const [sessionScreenshots, setSessionScreenshots] = useState<
    Map<number, string>
  >(new Map());
  const [loadingScreenshotSessionId, setLoadingScreenshotSessionId] = useState<
    number | null
  >(null);
  const [viewingScreenshotSessionId, setViewingScreenshotSessionId] = useState<
    number | null
  >(null);
  const viewingScreenshotSessionIdRef = useRef<number | null>(null);
  useEffect(() => {
    viewingScreenshotSessionIdRef.current = viewingScreenshotSessionId;
  }, [viewingScreenshotSessionId]);
  const [sessionScreenshotError, setSessionScreenshotError] = useState<{ sessionId: number; message: string } | null>(null);
  const [sessionBillImageZoomed, setSessionBillImageZoomed] = useState(false);

  // Incomplete-orders guard modal — shown when Generate Bill is clicked before all orders are completed
  const [incompleteOrdersModal, setIncompleteOrdersModal] = useState<{
    sessionId: number;
    orders: Order[];
  } | null>(null);

  // View Bill modal — shows itemized bill for a session
  const [viewingBillSessionId, setViewingBillSessionId] = useState<number | null>(null);

  // ── Hotel Filters ────────────────────────────────────────────────────────
  const [hotelOrderFilter, setHotelOrderFilter] = useState<"all" | "room_service" | "dine_in" | "takeaway">("all");
  const [hotelPaymentFilter, setHotelPaymentFilter] = useState<"all" | "paid" | "pending">("all");
  const [hotelFloorFilter, setHotelFloorFilter] = useState<string>("all");
  const [hotelRoomFilter, setHotelRoomFilter] = useState<string>("all");
  const [hotelFloors, setHotelFloors] = useState<HotelFloor[]>([]);
  const [hotelRooms, setHotelRooms] = useState<HotelRoom[]>([]);

  // ── Read-Only Owner Phone-Number Order Search ────────────────────────────
  const [phoneSearchOpen, setPhoneSearchOpen] = useState(false);
  const [phoneQuery, setPhoneQuery] = useState("");
  const [phoneSearchMode, setPhoneSearchMode] = useState<"all" | "dine_in" | "takeaway" | "room_service">("all");
  const [phoneSearchPayment, setPhoneSearchPayment] = useState<"all" | "paid" | "unpaid" | "awaiting_verification">("all");
  const [phoneSearchStatus, setPhoneSearchStatus] = useState<string>("all");
  const [phoneSearchFloorId, setPhoneSearchFloorId] = useState<string>("all");
  const [phoneSearchRoomId, setPhoneSearchRoomId] = useState<string>("all");
  const [phoneSearchFrom, setPhoneSearchFrom] = useState("");
  const [phoneSearchTo, setPhoneSearchTo] = useState("");
  const [phoneSearchReveal, setPhoneSearchReveal] = useState(false);
  const [phoneSearchPage, setPhoneSearchPage] = useState(1);
  const [phoneSearchLoading, setPhoneSearchLoading] = useState(false);
  const [phoneSearchError, setPhoneSearchError] = useState<string | null>(null);
  const [phoneSearchResult, setPhoneSearchResult] = useState<OwnerPhoneSearchResponse | null>(null);
  const [inspectedPhoneOrder, setInspectedPhoneOrder] = useState<OwnerPhoneSearchOrder | null>(null);
  const [phoneOrderScreenshotUrl, setPhoneOrderScreenshotUrl] = useState<string | null>(null);
  const [phoneOrderScreenshotLoading, setPhoneOrderScreenshotLoading] = useState(false);
  const [phoneOrderScreenshotError, setPhoneOrderScreenshotError] = useState<string | null>(null);
  const [phoneOrderScreenshotZoomed, setPhoneOrderScreenshotZoomed] = useState(false);

  // ── Waiter Assignment & Floor Management ──────────────────────────────────
  const [activeWaiters, setActiveWaiters] = useState<ActiveWaiter[]>([]);
  const [assigningSessionId, setAssigningSessionId] = useState<number | null>(null);
  const [assigningOrderId, setAssigningOrderId] = useState<number | null>(null);
  const [soundAlertsEnabled, setSoundAlertsEnabled] = useState<boolean>(() => {
    return localStorage.getItem("bb_sound_alerts_enabled") === "true";
  });
  const alertedOrderIdsRef = useRef<Set<number>>(new Set());
  const lastAlertTimeRef = useRef<number>(0);

  const playWarningSound = useCallback(() => {
    try {
      const AudioContextClass = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextClass) return;
      const audioCtx = new AudioContextClass();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(587.33, audioCtx.currentTime); // D5
      osc.frequency.setValueAtTime(880, audioCtx.currentTime + 0.15); // A5
      gain.gain.setValueAtTime(0.2, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.6);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.6);
    } catch (err) {
      console.error("Audio playback error", err);
    }
  }, []);

  const toggleSoundAlerts = () => {
    const next = !soundAlertsEnabled;
    setSoundAlertsEnabled(next);
    localStorage.setItem("bb_sound_alerts_enabled", String(next));
    if (next) {
      playWarningSound();
      toast.success("Sound alerts enabled. You will hear an alert chime for unassigned orders waiting over 2 minutes.");
    } else {
      toast.info("Sound alerts disabled.");
    }
  };

  const handleAssignSessionWaiter = async (sessionId: number, waiterId: number | null) => {
    setAssigningSessionId(sessionId);
    try {
      await apiFetch(`/owner/sessions/${sessionId}/assign-waiter`, {
        method: "POST",
        body: JSON.stringify({ waiterId }),
      });
      toast.success(waiterId ? "Primary waiter assigned to table session" : "Session marked as unassigned");
      await fetchData();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to assign waiter";
      toast.error(message);
    } finally {
      setAssigningSessionId(null);
    }
  };

  const handleAssignOrderWaiter = async (orderId: number, waiterId: number) => {
    setAssigningOrderId(orderId);
    try {
      await apiFetch(`/owner/orders/${orderId}/assign-waiter`, {
        method: "POST",
        body: JSON.stringify({ waiterId }),
      });
      toast.success("Order waiter assigned (manual override)");
      await fetchData();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to override order waiter";
      toast.error(message);
    } finally {
      setAssigningOrderId(null);
    }
  };

  const handleRevertOrderWaiter = async (orderId: number) => {
    setAssigningOrderId(orderId);
    try {
      await apiFetch(`/owner/orders/${orderId}/revert-waiter`, {
        method: "POST",
      });
      toast.success("Order waiter reverted to session inherited assignment");
      await fetchData();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to revert order waiter";
      toast.error(message);
    } finally {
      setAssigningOrderId(null);
    }
  };

  // ── Screenshot Inbox ──────────────────────────────────────────────────────
  const [screenshotInbox, setScreenshotInbox] = useState<ScreenshotInboxEntry[]>([]);
  const [inboxTotal, setInboxTotal] = useState(0);
  const [inboxFilter, setInboxFilter] = useState<
    "all" | "unmatched" | "ambiguous" | "matched" | "archived"
  >("all");
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxPage, setInboxPage] = useState(1);
  const [attachEntry, setAttachEntry] = useState<ScreenshotInboxEntry | null>(null);
  const [attachBillId, setAttachBillId] = useState<number | null>(null);
  const [attachConfirmReplace, setAttachConfirmReplace] = useState(false);
  const [attachLoading, setAttachLoading] = useState(false);
  const [archivingInboxId, setArchivingInboxId] = useState<number | null>(null);
  const [restoringInboxId, setRestoringInboxId] = useState<number | null>(null);
  const [archiveConfirmEntry, setArchiveConfirmEntry] = useState<ScreenshotInboxEntry | null>(null);

  const fetchSessionScreenshotIntoCache = useCallback(async (sessionId: number) => {
    setLoadingScreenshotSessionId(sessionId);
    setSessionScreenshotError(null);
    try {
      const data = await apiFetch<{ screenshotUrl: string }>(
        `/owner/sessions/${sessionId}/bill/screenshot`,
        { timeoutMs: 25_000 },
      );
      const normalized = normalizeScreenshotSrc(data.screenshotUrl);
      if (!normalized) {
        setSessionScreenshotError({
          sessionId,
          message: "Screenshot image data is empty or invalid",
        });
        return;
      }
      setSessionScreenshots((prev) =>
        new Map(prev).set(sessionId, normalized),
      );
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Could not load screenshot";
      setSessionScreenshotError({ sessionId, message });
      toast.error(message);
    } finally {
      setLoadingScreenshotSessionId(null);
    }
  }, []);

  const handleSessionScreenshotReceived = useCallback(
    (sessionId: number) => {
      setSessionScreenshots((prev) => {
        const next = new Map(prev);
        next.delete(sessionId);
        return next;
      });
      if (viewingScreenshotSessionIdRef.current === sessionId) {
        void fetchSessionScreenshotIntoCache(sessionId);
      }
    },
    [fetchSessionScreenshotIntoCache],
  );

  const fetchData = useCallback(async () => {
    if (!user) return;
    try {
      const sessionParams = new URLSearchParams();
      if (hotelOrderFilter !== "all") sessionParams.set("sessionType", hotelOrderFilter);
      if (hotelPaymentFilter !== "all") sessionParams.set("paymentFilter", hotelPaymentFilter);
      if (hotelFloorFilter !== "all") sessionParams.set("floorId", hotelFloorFilter);
      if (hotelRoomFilter !== "all") sessionParams.set("roomId", hotelRoomFilter);
      const sessionQuery = sessionParams.toString();

      const [statsData, sessionsData, inboxData, waitersData] =
        await Promise.all([
          apiFetch<DashboardStats>("/owner/stats"),
          apiFetch<SessionSummary[]>(`/owner/sessions${sessionQuery ? `?${sessionQuery}` : ""}`),
          apiFetch<PaymentInboxResponse>(
            `/owner/screenshot-inbox?status=${paymentInboxStatus}`,
          ),
          apiFetch<ActiveWaiter[]>("/owner/waiters"),
        ]);
      setStats(statsData);
      setSessions(sessionsData);
      setPaymentInbox(inboxData.entries);
      setPaymentInboxTotal(inboxData.total);
      setActiveWaiters(waitersData || []);
      if ((statsData.businessType ?? user.businessType) === "hotel") {
        apiFetch<HotelOverviewResponse>("/owner/hotel/overview")
          .then((ov) => {
            setHotelFloors(ov.floors ?? []);
            setHotelRooms(ov.rooms ?? []);
          })
          .catch(() => {});
      }
      // Detect new orders added to existing sessions — localStorage-backed so badge survives refresh
      try {
        const storedCounts: Record<string, number> = JSON.parse(
          localStorage.getItem("bb_session_order_counts") ?? "{}",
        );
        const storedBadges: number[] = JSON.parse(
          localStorage.getItem("bb_new_session_badges") ?? "[]",
        );
        const badges = new Set<number>(storedBadges);
        const updatedCounts: Record<string, number> = { ...storedCounts };
        for (const session of sessionsData) {
          const hasUnstartedOrder =
            session.status === "active" &&
            session.orders.some((o) => NEW_BADGE_ELIGIBLE_ORDER_STATUSES.has(o.status));
          const knownCount = storedCounts[String(session.id)];
          if (!hasUnstartedOrder) {
            badges.delete(session.id);
          } else if (
            knownCount !== undefined &&
            session.orderCount > Number(knownCount)
          ) {
            badges.add(session.id);
          }
          updatedCounts[String(session.id)] = session.orderCount;
        }
        // Clean up badges for sessions that are no longer in the active list
        for (const badgeId of badges) {
          if (!sessionsData.find((s) => s.id === badgeId))
            badges.delete(badgeId);
        }
        localStorage.setItem(
          "bb_session_order_counts",
          JSON.stringify(updatedCounts),
        );
        localStorage.setItem(
          "bb_new_session_badges",
          JSON.stringify([...badges]),
        );
        setNewOrderSessionIds(badges);
      } catch {
        /* ignore storage errors */
      }
    } catch {
      /* silently fail on poll */
    } finally {
      setLoading(false);
    }
  }, [user, paymentInboxStatus, hotelOrderFilter, hotelPaymentFilter, hotelFloorFilter, hotelRoomFilter]);

  useEffect(() => {
    if (!user) return;
    fetchData();
    const interval = setInterval(fetchData, 8000);
    return () => clearInterval(interval);
  }, [fetchData, user]);

  const executePhoneOrderSearch = useCallback(
    async (opts?: { page?: number; reveal?: boolean }) => {
      const digits = phoneQuery.replace(/\D/g, "");
      if (digits.length < 4) {
        setPhoneSearchError("Enter at least 4 digits of the customer's phone number.");
        setPhoneSearchResult(null);
        return;
      }
      const targetPage = opts?.page ?? phoneSearchPage;
      const targetReveal = opts?.reveal ?? phoneSearchReveal;
      setPhoneSearchLoading(true);
      setPhoneSearchError(null);
      try {
        const params = new URLSearchParams();
        params.set("phone", digits);
        params.set("page", String(targetPage));
        params.set("limit", "10");
        if (targetReveal) params.set("reveal", "true");
        if (phoneSearchMode !== "all") params.set("orderMode", phoneSearchMode);
        if (phoneSearchPayment !== "all") params.set("paymentStatus", phoneSearchPayment);
        if (phoneSearchStatus !== "all") params.set("orderStatus", phoneSearchStatus);
        if (phoneSearchFloorId !== "all") params.set("floorId", phoneSearchFloorId);
        if (phoneSearchRoomId !== "all") params.set("roomId", phoneSearchRoomId);
        if (phoneSearchFrom) params.set("from", phoneSearchFrom);
        if (phoneSearchTo) params.set("to", phoneSearchTo);
        const data = await apiFetch<OwnerPhoneSearchResponse>(
          `/owner/orders/search-by-phone?${params.toString()}`,
        );
        setPhoneSearchResult(data);
        setPhoneSearchPage(data.page);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to search orders by phone";
        setPhoneSearchError(msg);
      } finally {
        setPhoneSearchLoading(false);
      }
    },
    [
      phoneQuery,
      phoneSearchPage,
      phoneSearchReveal,
      phoneSearchMode,
      phoneSearchPayment,
      phoneSearchStatus,
      phoneSearchFloorId,
      phoneSearchRoomId,
      phoneSearchFrom,
      phoneSearchTo,
    ],
  );

  const fetchPhoneOrderScreenshot = useCallback(async (orderId: number) => {
    setPhoneOrderScreenshotLoading(true);
    setPhoneOrderScreenshotError(null);
    setPhoneOrderScreenshotUrl(null);
    try {
      const data = await apiFetch<{ orderId: number; screenshotUrl: string }>(
        `/owner/orders/${orderId}/screenshot`,
        { timeoutMs: 25_000 },
      );
      const normalized = normalizeScreenshotSrc(data.screenshotUrl);
      if (!normalized) {
        setPhoneOrderScreenshotError("Screenshot data is empty or invalid.");
        return;
      }
      setPhoneOrderScreenshotUrl(normalized);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not load payment screenshot";
      setPhoneOrderScreenshotError(msg);
    } finally {
      setPhoneOrderScreenshotLoading(false);
    }
  }, []);

  useEffect(() => {
    setPhoneOrderScreenshotZoomed(false);
    if (!inspectedPhoneOrder || !inspectedPhoneOrder.hasScreenshot) {
      setPhoneOrderScreenshotUrl(null);
      setPhoneOrderScreenshotError(null);
      setPhoneOrderScreenshotLoading(false);
      return;
    }
    let cancelled = false;
    setPhoneOrderScreenshotLoading(true);
    setPhoneOrderScreenshotError(null);
    setPhoneOrderScreenshotUrl(null);
    apiFetch<{ orderId: number; screenshotUrl: string }>(
      `/owner/orders/${inspectedPhoneOrder.id}/screenshot`,
      { timeoutMs: 25_000 },
    )
      .then((data) => {
        if (cancelled) return;
        const normalized = normalizeScreenshotSrc(data.screenshotUrl);
        if (!normalized) {
          setPhoneOrderScreenshotError("Screenshot data is empty or invalid.");
          return;
        }
        setPhoneOrderScreenshotUrl(normalized);
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : "Could not load payment screenshot";
        setPhoneOrderScreenshotError(msg);
      })
      .finally(() => {
        if (!cancelled) setPhoneOrderScreenshotLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [inspectedPhoneOrder]);

  // 120s Unassigned Order Audible Alert (debounced)
  useEffect(() => {
    if (!soundAlertsEnabled || sessions.length === 0) return;

    const now = Date.now();
    let hasOverdueUnassigned = false;

    for (const s of sessions) {
      for (const o of s.orders) {
        if (
          (o.status === "ordered" || o.status === "preparing" || o.status === "ready") &&
          (o.assignedWaiterId === null || o.assignedWaiterId === undefined)
        ) {
          const orderAgeMs = now - new Date(o.createdAt).getTime();
          if (orderAgeMs >= 120000 && !alertedOrderIdsRef.current.has(o.id)) {
            hasOverdueUnassigned = true;
            alertedOrderIdsRef.current.add(o.id);
          }
        }
      }
    }

    if (hasOverdueUnassigned && now - lastAlertTimeRef.current > 60000) {
      lastAlertTimeRef.current = now;
      playWarningSound();
      toast.warning("Unassigned Order Alert: An order has been waiting without an assigned waiter for over 2 minutes!");
    }
  }, [sessions, soundAlertsEnabled, playWarningSound]);

  const fetchInbox = useCallback(async () => {
    if (!user?.restaurantId) return;
    setInboxLoading(true);
    try {
      const data = await apiFetch<ScreenshotInboxPage>(
        `/owner/screenshot-inbox?status=${inboxFilter}&page=${inboxPage}`,
      );
      setScreenshotInbox(data.entries);
      setInboxTotal(data.total);
    } catch { /* silently fail on poll */ } finally {
      setInboxLoading(false);
    }
  }, [user, inboxFilter, inboxPage]);

  useEffect(() => {
    if (!user) return;
    void fetchInbox();
    if (activeTab !== "payment-inbox") return;
    const interval = setInterval(() => {
      void fetchInbox();
    }, 8000);
    return () => clearInterval(interval);
  }, [fetchInbox, user, activeTab]);

  useEffect(() => {
    if (!user) return;
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === "visible") {
        void fetchData();
        void fetchInbox();
      }
    };
    window.addEventListener("focus", handleVisibilityOrFocus);
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    return () => {
      window.removeEventListener("focus", handleVisibilityOrFocus);
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
    };
  }, [user, fetchData, fetchInbox]);


  const handleRetryMatch = useCallback(async (inboxId: number) => {
    setRetryingInboxId(inboxId);
    try {
      const res = await apiFetch<{ ok: boolean; matchStatus: string; strategy?: string }>(
        `/owner/screenshot-inbox/${inboxId}/retry-match`,
        { method: "POST" },
      );
      if (res.matchStatus === "matched") {
        toast.success(`Screenshot matched via ${res.strategy?.replace(/_/g, " ") ?? "auto"} ✓`);
        await Promise.all([fetchData(), fetchInbox()]);
      } else {
        toast.info(`Retry complete — still ${res.matchStatus}`);
        await fetchInbox();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Retry failed");
    } finally {
      setRetryingInboxId(null);
    }
  }, [fetchData, fetchInbox]);

  const handleManualAttach = useCallback(async () => {
    if (!attachEntry || !attachBillId) return;
    setAttachLoading(true);
    try {
      const res = await apiFetch<{ ok?: boolean; needsConfirmation?: boolean }>(
        `/owner/screenshot-inbox/${attachEntry.id}/attach`,
        {
          method: "PATCH",
          body: JSON.stringify({
            sessionBillId: attachBillId,
            forceReplace: attachConfirmReplace,
          }),
        },
      );
      if (res.needsConfirmation && !attachConfirmReplace) {
        setAttachConfirmReplace(true);
        return;
      }
      const targetSession = sessions.find((s) => s.bill?.id === attachBillId);
      if (targetSession) {
        setSessionScreenshots((prev) => {
          const next = new Map(prev);
          next.delete(targetSession.id);
          return next;
        });
      }
      toast.success("Screenshot attached to session ✓");
      setAttachEntry(null);
      setAttachBillId(null);
      setAttachConfirmReplace(false);
      await Promise.all([fetchData(), fetchInbox()]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to attach screenshot");
    } finally {
      setAttachLoading(false);
    }
  }, [attachEntry, attachBillId, attachConfirmReplace, fetchData, fetchInbox, sessions]);

  const handleArchiveScreenshot = useCallback(
    async (entry: ScreenshotInboxEntry) => {
      setArchivingInboxId(entry.id);
      try {
        await apiFetch<{ ok: boolean; archivedAt?: string }>(
          `/owner/screenshot-inbox/${entry.id}/archive`,
          { method: "POST" },
        );
        toast.success(`Screenshot #${entry.id} moved to Archived / Removed`);
        setArchiveConfirmEntry(null);
        await Promise.all([fetchData(), fetchInbox()]);
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Failed to archive screenshot",
        );
      } finally {
        setArchivingInboxId(null);
      }
    },
    [fetchData, fetchInbox],
  );

  const handleRestoreScreenshot = useCallback(
    async (entry: ScreenshotInboxEntry) => {
      if (!entry.hasScreenshot) {
        toast.error("Screenshot media has expired and cannot be restored");
        return;
      }
      setRestoringInboxId(entry.id);
      try {
        await apiFetch<{ ok: boolean; restored?: boolean }>(
          `/owner/screenshot-inbox/${entry.id}/restore`,
          { method: "POST" },
        );
        toast.success(`Screenshot #${entry.id} restored to active list ✓`);
        await Promise.all([fetchData(), fetchInbox()]);
      } catch (err) {
        toast.error(
          err instanceof Error ? err.message : "Failed to restore screenshot",
        );
      } finally {
        setRestoringInboxId(null);
      }
    },
    [fetchData, fetchInbox],
  );

  useOrderNotifications({
    enabled: !!user && user.role === "owner",
    onNewOrder: fetchData,
    onSessionScreenshotReceived: handleSessionScreenshotReceived,
    onScreenshotInboxReceived: fetchInbox,
  });

  const handleGenerateBill = useCallback(
    async (sessionId: number) => {
      // Pre-flight: block if any non-cancelled, non-completed orders exist.
      // Mirrors the backend generateBill 409 guard — frontend convenience only.
      const session = sessions.find((s) => s.id === sessionId);
      if (session) {
        const incomplete = session.orders.filter(
          (o) =>
            o.status !== "cancelled" &&
            o.status !== "payment_failed" &&
            o.status !== "completed",
        );
        if (incomplete.length > 0) {
          setIncompleteOrdersModal({ sessionId, orders: incomplete });
          return;
        }
      }
      setGeneratingBillId(sessionId);
      try {
        await apiFetch<SessionBill>(`/owner/sessions/${sessionId}/bill`, {
          method: "POST",
        });
        toast.success("Bill generated — table moved to awaiting payment");
        await fetchData();
      } catch (err: unknown) {
        toast.error(
          err instanceof Error ? err.message : "Failed to generate bill",
        );
      } finally {
        setGeneratingBillId(null);
      }
    },
    [fetchData, sessions],
  );

  const handleSendSessionBill = useCallback(
    async (sessionId: number) => {
      setSendingBillSessionId(sessionId);
      try {
        const data = await apiFetch<{
          ok: boolean;
          billNumber: string;
          customerPhone: string;
          customerName: string;
          deliveryMethod: "bridge" | "deeplink";
          sent: boolean;
          whatsappUrl: string | null;
        }>(`/owner/sessions/${sessionId}/bill/send`, { method: "POST" });

        if (data.deliveryMethod === "bridge" && data.sent) {
          toast.success(`Bill sent to ${data.customerName} via WhatsApp ✓`);
        } else if (data.whatsappUrl) {
          if (waWindowRef.current && !waWindowRef.current.closed)
            waWindowRef.current.close();
          waWindowRef.current = window.open(data.whatsappUrl, "_blank") ?? null;
          toast.success("WhatsApp opened — tap Send to deliver the bill");
        }
        await fetchData();
      } catch (err: unknown) {
        toast.error(err instanceof Error ? err.message : "Failed to send bill");
      } finally {
        setSendingBillSessionId(null);
      }
    },
    [fetchData],
  );

  const handleApproveSessionBill = useCallback(
    async (sessionId: number) => {
      setApprovingBillSessionId(sessionId);
      try {
        await apiFetch(`/owner/sessions/${sessionId}/bill/approve`, {
          method: "PATCH",
        });
        toast.success("Payment approved — session closed ✓");
        setViewingScreenshotSessionId(null);
        await fetchData();
        setActiveTab("history");
      } catch (err: unknown) {
        toast.error(
          err instanceof Error ? err.message : "Failed to approve payment",
        );
      } finally {
        setApprovingBillSessionId(null);
      }
    },
    [fetchData],
  );

  const handleRejectSessionBill = useCallback(
    async (sessionId: number) => {
      setRejectingBillSessionId(sessionId);
      try {
        await apiFetch(`/owner/sessions/${sessionId}/bill/reject`, {
          method: "PATCH",
        });
        setSessionScreenshots((prev) => {
          const next = new Map(prev);
          next.delete(sessionId);
          return next;
        });
        toast.success("Payment rejected — waiting for new screenshot");
        setViewingScreenshotSessionId(null);
        await fetchData();
      } catch (err: unknown) {
        toast.error(
          err instanceof Error ? err.message : "Failed to reject payment",
        );
      } finally {
        setRejectingBillSessionId(null);
      }
    },
    [fetchData],
  );

  const handleMarkSessionPaid = useCallback(
    async (sessionId: number) => {
      setMarkingPaidSessionId(sessionId);
      try {
        await apiFetch(`/owner/sessions/${sessionId}/bill/mark-paid`, {
          method: "PATCH",
        });
        toast.success("Payment recorded — session closed ✓");
        await fetchData();
        setActiveTab("history");
      } catch (err: unknown) {
        toast.error(
          err instanceof Error ? err.message : "Failed to mark payment",
        );
      } finally {
        setMarkingPaidSessionId(null);
      }
    },
    [fetchData],
  );

  const loadSessionScreenshot = useCallback(
    async (sessionId: number, forceRefresh = false) => {
      setViewingScreenshotSessionId(sessionId);
      setSessionBillImageZoomed(false);
      setSessionScreenshotError(null);
      if (!forceRefresh && sessionScreenshots.has(sessionId)) {
        return;
      }
      await fetchSessionScreenshotIntoCache(sessionId);
    },
    [sessionScreenshots, fetchSessionScreenshotIntoCache],
  );

  const loadInboxImage = useCallback(
    async (inboxId: number, forceRefresh = false) => {
      setViewingInboxId(inboxId);
      setInboxImageError(null);
      if (!forceRefresh && inboxImages.has(inboxId)) {
        return;
      }
      setLoadingInboxImageId(inboxId);
      try {
        const data = await apiFetch<{ screenshotData: string }>(
          `/owner/screenshot-inbox/${inboxId}/image`,
          { timeoutMs: 25_000 },
        );
        const normalized = normalizeScreenshotSrc(data.screenshotData);
        if (!normalized) {
          setInboxImageError({
            inboxId,
            message: "Screenshot image data is empty or invalid",
          });
          return;
        }
        setInboxImages((prev) =>
          new Map(prev).set(inboxId, normalized),
        );
      } catch (err: unknown) {
        const message =
          err instanceof Error
            ? err.message
            : "Could not load payment screenshot";
        setInboxImageError({ inboxId, message });
        toast.error(message);
      } finally {
        setLoadingInboxImageId(null);
      }
    },
    [inboxImages],
  );

  const clearError = (id: number) =>
    setOrderErrors((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });

  const handleStatusUpdate = async (orderId: number, status: string) => {
    clearError(orderId);
    setUpdatingId(orderId);
    try {
      await apiFetch(`/owner/orders/${orderId}`, {
        method: "PUT",
        body: JSON.stringify({ status }),
      });
      // Clear the NEW badge when staff clicks "Mark Preparing" on any order in the session
      if (status === "preparing") {
        const owningSession = sessions.find((s) =>
          s.orders.some((o) => o.id === orderId),
        );
        if (owningSession) {
          setNewOrderSessionIds((prev) => {
            const next = new Set(prev);
            next.delete(owningSession.id);
            try {
              const stored: number[] = JSON.parse(
                localStorage.getItem("bb_new_session_badges") ?? "[]",
              );
              localStorage.setItem(
                "bb_new_session_badges",
                JSON.stringify(stored.filter((id) => id !== owningSession.id)),
              );
            } catch {
              /* ignore */
            }
            return next;
          });
        }
      }
      await fetchData();
    } catch (err: unknown) {
      setOrderErrors((prev) => ({
        ...prev,
        [orderId]: err instanceof Error ? err.message : "Failed",
      }));
    } finally {
      setUpdatingId(null);
    }
  };

  const handleVerifyUpi = async (orderId: number) => {
    clearError(orderId);
    setVerifyingId(orderId);
    try {
      await apiFetch(`/owner/orders/${orderId}/verify-upi`, { method: "POST" });
      await fetchData();
    } catch (err: unknown) {
      setOrderErrors((prev) => ({
        ...prev,
        [orderId]: err instanceof Error ? err.message : "Failed",
      }));
    } finally {
      setVerifyingId(null);
    }
  };

  const handleRejectUpi = async (orderId: number) => {
    clearError(orderId);
    setRejectingId(orderId);
    try {
      await apiFetch(`/owner/orders/${orderId}/reject-upi`, { method: "POST" });
      await fetchData();
    } catch (err: unknown) {
      setOrderErrors((prev) => ({
        ...prev,
        [orderId]: err instanceof Error ? err.message : "Failed",
      }));
    } finally {
      setRejectingId(null);
    }
  };

  const subBanner = (() => {
    if (!stats) return null;
    if (stats.hasPendingUpi)
      return {
        color: "bg-amber-50 border-amber-200 text-amber-800",
        icon: <AlertCircle className="w-5 h-5 text-amber-500 shrink-0" />,
        title: "UPI payment pending confirmation",
        body: "We received your payment request. Our admin will verify and activate your plan within 2 hours.",
        action: null,
      };
    if (!stats.planId && stats.customerLimit === 0)
      return {
        color: "bg-orange-50 border-orange-200 text-orange-900",
        icon: <CreditCard className="w-5 h-5 text-orange-500 shrink-0" />,
        title: "No active plan — subscribe to go live",
        body: "You can set up your menu and tables, but you won't be able to accept orders until you subscribe.",
        action: {
          label: "Subscribe Now",
          onClick: () => navigate("/restaurant/subscription"),
        },
      };
    if (stats.subscriptionStatus === "exhausted")
      return {
        color: "bg-red-50 border-red-200 text-red-900",
        icon: <XCircle className="w-5 h-5 text-red-500 shrink-0" />,
        title: "Customer limit reached — recharge your plan",
        body: `You've served all ${stats.customerLimit >= 999999 ? "Unlimited" : stats.customerLimit.toLocaleString()} customers on your current plan. Recharge now.`,
        action: {
          label: "Recharge Plan",
          onClick: () => navigate("/restaurant/subscription"),
        },
      };
    if (stats.subscriptionStatus === "expired")
      return {
        color: "bg-red-50 border-red-200 text-red-900",
        icon: <XCircle className="w-5 h-5 text-red-500 shrink-0" />,
        title: "Subscription expired — renew to continue accepting orders",
        body: stats.subscriptionExpiresAt
          ? `Your plan expired on ${new Date(stats.subscriptionExpiresAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}. Renew now.`
          : "Your subscription has expired. Renew now to keep accepting orders.",
        action: {
          label: "Renew Plan",
          onClick: () => navigate("/restaurant/subscription"),
        },
      };
    if (stats.subscriptionStatus === "suspended")
      return {
        color: "bg-slate-100 border-slate-300 text-slate-800",
        icon: <AlertCircle className="w-5 h-5 text-slate-500 shrink-0" />,
        title: "Account suspended",
        body: "Your account has been suspended by the admin. Please contact support to resolve this.",
        action: null,
      };
    return null;
  })();

  // ─── Session table label helper ───────────────────────────────────────────────
  // Derives a display label from the table numbers across all orders in a session.
  // Single table  → prefix "Table",  label "T2"
  // Multiple tables → prefix "Tables", label "T2, T6" (sorted, deduplicated)
  // Falls back to session.tableNumber if no per-order table numbers are present.
  const deriveSessionTableLabel = (
    session: SessionSummary,
  ): { prefix: string; label: string } => splitSessionTableLabel(session);

  // ─── Order card renderer (shared between sessions view and orders list) ──

  const renderOrderCard = (order: Order, i: number) => {
    const cfg = STATUS_CONFIG[order.status] ?? STATUS_CONFIG.ordered;
    const nextStatus = getNextStatus(order.status);
    const isUpdating = updatingId === order.id;
    const isManualReview = order.paymentStatus === "manual_review";
    const isAwaitingVerification =
      order.paymentStatus === "awaiting_verification";
    const orderError = orderErrors[order.id];
    const isPendingUpiVerification =
      order.status === "awaiting_confirmation" &&
      order.paymentMethod === "upi" &&
      order.paymentStatus !== "paid";
    const utr = isPendingUpiVerification ? extractUtr(order.notes) : null;
    const isVerifying = verifyingId === order.id;
    const isRejecting = rejectingId === order.id;

    let ocrData: OcrData | null = null;
    if (order.paymentOcrData) {
      try {
        ocrData = JSON.parse(order.paymentOcrData) as OcrData;
      } catch {
        /* ignore */
      }
    }

    const verificationStatus = order.paymentVerificationStatus;
    const isAiVerified = verificationStatus === "ai_verified";
    const isApproved = verificationStatus === "approved";
    const isRejectedPayment = verificationStatus === "rejected";

    return (
      <div
        key={order.id}
        className={cn(
          "p-4 transition-colors",
          i % 2 === 0
            ? "bg-[#F9FAFB] hover:bg-[#F1F3F5]"
            : "bg-[#EEF2FF] hover:bg-[#E5EAFC]",
        )}
      >
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          {/* Left: order info */}
          <div className="flex-1 min-w-0">
            {/* Badges */}
            <div className="flex items-center gap-2 flex-wrap mb-1">
              <span className="font-bold text-sm">#{order.id}</span>
              {order.orderMode === "room_service" ? (
                <span className="text-xs bg-sky-50 text-sky-800 border border-sky-200 px-2 py-0.5 rounded-full font-medium inline-flex items-center gap-1">
                  <BedDouble className="w-3 h-3 text-sky-600" />
                  Room Service · {[order.floorName, order.roomNumber ? `Room ${order.roomNumber}` : order.tableNumber].filter(Boolean).join(" · ")}
                </span>
              ) : (
                order.tableNumber && (
                  <span className="text-xs bg-muted px-2 py-0.5 rounded-full font-medium">
                    {formatSingleTableLabel(order.tableNumber)}
                  </span>
                )
              )}
              {order.orderMode !== "room_service" && order.hotelStaySessionId && (
                <span className="text-xs bg-sky-50 text-sky-700 border border-sky-200 px-2 py-0.5 rounded-full font-medium">
                  Stay{order.roomNumber ? ` · Room ${order.roomNumber}` : ""}
                </span>
              )}
              {order.paymentStatus === "paid" && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-green-50 text-green-700 border border-green-200 font-medium flex items-center gap-1">
                  {(isAiVerified || isApproved) && (
                    <BadgeCheck className="w-3 h-3" />
                  )}
                  ✓ Paid
                  {isAiVerified && (
                    <span className="text-[10px] text-green-500 ml-0.5">
                      AI
                    </span>
                  )}
                </span>
              )}
              {isAwaitingVerification && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-300 font-semibold flex items-center gap-1">
                  <UserCheck className="w-3 h-3" />
                  Awaiting Verification
                </span>
              )}
              {isManualReview && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-300 font-semibold flex items-center gap-1">
                  <AlertTriangle className="w-3 h-3" />
                  Review Required
                </span>
              )}
              {isRejectedPayment && (
                <span className="text-xs px-2 py-0.5 rounded-full bg-red-50 text-red-600 border border-red-200 font-medium">
                  Rejected
                </span>
              )}
              {order.paymentMethod && (
                <span className="text-xs px-2 py-0.5 rounded-full border font-medium bg-muted text-muted-foreground border-border">
                  {order.paymentMethod === "cash"
                    ? "Cash Payment"
                    : order.paymentMethod === "upi" ||
                        order.paymentMethod === "razorpay"
                      ? "QR · Online Payment"
                      : order.paymentMethod}
                </span>
              )}
            </div>

            <p className="text-sm font-medium">{order.customerName}</p>
            <p className="text-xs text-muted-foreground">
              {order.customerPhone}
            </p>

            {/* Waiter Floor Assignment */}
            <div className="mt-2 flex items-center gap-2 flex-wrap">
              <span className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                <User className="w-3 h-3 text-slate-400" />
                Waiter:
              </span>
              <select
                value={order.assignedWaiterId ?? ""}
                disabled={assigningOrderId === order.id || order.status === "completed" || order.status === "cancelled"}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val) {
                    handleAssignOrderWaiter(order.id, parseInt(val, 10));
                  }
                }}
                className={cn(
                  "text-xs rounded px-2 py-0.5 border font-medium cursor-pointer transition-colors focus:ring-1 focus:ring-blue-500",
                  order.isWaiterInactive
                    ? "bg-amber-50 text-amber-800 border-amber-300"
                    : order.assignedWaiterId
                      ? order.assignmentSource === "manual_override"
                        ? "bg-purple-50 text-purple-800 border-purple-300 font-semibold"
                        : "bg-blue-50 text-blue-800 border-blue-200"
                      : "bg-slate-100 text-slate-600 border-slate-300",
                )}
              >
                <option value="" disabled>
                  {order.assignedWaiterId ? "— Change Waiter —" : "— Unassigned —"}
                </option>
                {activeWaiters.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
                {order.isWaiterInactive && order.assignedWaiterName && (
                  <option value={order.assignedWaiterId!} disabled>
                    {order.assignedWaiterName} (Deactivated)
                  </option>
                )}
              </select>

              {order.assignmentSource === "manual_override" && (
                <span className="text-[10px] bg-purple-100 text-purple-700 border border-purple-200 px-1.5 py-0.5 rounded font-semibold flex items-center gap-0.5">
                  Manual Override
                </span>
              )}

              {order.isWaiterInactive && (
                <span className="text-[10px] bg-amber-100 text-amber-700 border border-amber-200 px-1.5 py-0.5 rounded font-semibold">
                  Inactive Staff
                </span>
              )}

              {order.assignmentSource === "manual_override" && order.status !== "completed" && order.status !== "cancelled" && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => handleRevertOrderWaiter(order.id)}
                  disabled={assigningOrderId === order.id}
                  className="h-6 px-1.5 text-[11px] text-slate-600 hover:text-blue-600 hover:bg-slate-200"
                  title="Revert to session waiter"
                >
                  <Undo2 className="w-3 h-3 mr-1" />
                  Revert
                </Button>
              )}
            </div>

            {/* Error */}
            {orderError && (
              <div className="mt-2 flex items-center gap-1.5 text-xs text-red-700 bg-red-50 border border-red-200 rounded-md px-2.5 py-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                {orderError}
              </div>
            )}

            {/* Items */}
            <div className="mt-2 space-y-0.5">
              {order.items.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center gap-2 text-xs text-muted-foreground"
                >
                  <span
                    className={cn(
                      "w-2 h-2 rounded-full shrink-0",
                      item.isVeg ? "bg-green-500" : "bg-red-500",
                    )}
                  />
                  <span>
                    {item.quantity}× {item.name}
                  </span>
                  <span className="ml-auto font-medium text-foreground">
                    ₹{item.unitPrice * item.quantity}
                  </span>
                </div>
              ))}
            </div>

            <div className="mt-2 flex items-center gap-3 text-xs">
              <span className="text-muted-foreground">
                Subtotal ₹{order.subtotal}
              </span>
              {order.tax > 0 && (
                <span className="text-muted-foreground">Tax ₹{order.tax}</span>
              )}
              <span className="font-bold text-foreground">
                Total ₹{order.total}
              </span>
            </div>
            {order.notes && (
              <p className="mt-1 text-xs text-muted-foreground italic">
                Note: {order.notes}
              </p>
            )}

            {/* OCR / AI verification panel */}
            {ocrData && (
              <div
                className={cn(
                  "mt-3 rounded-lg border p-3",
                  !ocrData.ocrConfigured
                    ? "border-slate-200 bg-slate-50"
                    : isAiVerified
                      ? "border-green-200 bg-green-50"
                      : "border-amber-200 bg-amber-50",
                )}
              >
                {!ocrData.ocrConfigured ? (
                  <p className="text-xs text-slate-600 flex items-center gap-1.5">
                    <ScanLine className="w-3.5 h-3.5 shrink-0" />
                    OCR not configured — screenshot saved for manual review
                  </p>
                ) : (
                  <>
                    <p
                      className={cn(
                        "text-xs font-semibold flex items-center gap-1.5 mb-2",
                        isAiVerified ? "text-green-800" : "text-amber-800",
                      )}
                    >
                      {isAiVerified ? (
                        <>
                          <BadgeCheck className="w-3.5 h-3.5 shrink-0" />
                          AI Verified Payment
                        </>
                      ) : (
                        <>
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                          Low Confidence — Manual Review
                        </>
                      )}
                      <span className="ml-auto font-mono text-[10px]">
                        {ocrData.confidence}% confidence
                      </span>
                    </p>
                    <div
                      className={cn(
                        "space-y-1 text-xs",
                        isAiVerified ? "text-green-700" : "text-amber-700",
                      )}
                    >
                      {ocrData.utr && (
                        <div className="flex justify-between">
                          <span className="opacity-70">UTR</span>
                          <span className="font-mono font-bold">
                            {ocrData.utr}
                          </span>
                        </div>
                      )}
                      {ocrData.amount !== null && (
                        <div className="flex justify-between">
                          <span className="opacity-70">Amount</span>
                          <span className="font-bold">₹{ocrData.amount}</span>
                        </div>
                      )}
                      {ocrData.status && (
                        <div className="flex justify-between">
                          <span className="opacity-70">Status</span>
                          <span className="font-semibold capitalize">
                            {ocrData.status}
                          </span>
                        </div>
                      )}
                      {ocrData.merchant && (
                        <div className="flex justify-between">
                          <span className="opacity-70">Merchant</span>
                          <span>{ocrData.merchant}</span>
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Legacy UPI verification panel */}
            {isPendingUpiVerification && (
              <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3">
                <p className="text-xs font-semibold text-amber-800 flex items-center gap-1.5 mb-2">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  Payment Pending Verification
                </p>
                <div className="space-y-1 text-xs text-amber-700">
                  <div className="flex justify-between">
                    <span className="text-amber-600">Order</span>
                    <span className="font-mono font-bold text-amber-900">
                      #{order.id}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-amber-600">Amount</span>
                    <span className="font-bold text-amber-900">
                      ₹{order.total}
                    </span>
                  </div>
                  {utr ? (
                    <div className="flex justify-between items-center mt-1 pt-1 border-t border-amber-200">
                      <span className="text-amber-600">UTR</span>
                      <span className="font-mono font-bold tracking-wider text-amber-900 text-sm">
                        {utr}
                      </span>
                    </div>
                  ) : (
                    <div className="mt-1 pt-1 border-t border-amber-200 text-amber-600 italic">
                      No UTR provided
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Right: action buttons */}
          <div className="flex flex-row flex-wrap gap-2 sm:flex-col sm:shrink-0 sm:min-w-[148px]">
            {/* Legacy UPI verify/reject */}
            {isPendingUpiVerification && (
              <>
                <Button
                  size="sm"
                  className="w-full text-xs h-8 bg-green-600 hover:bg-green-700 text-white"
                  onClick={() => handleVerifyUpi(order.id)}
                  disabled={isVerifying || isRejecting}
                >
                  {isVerifying ? (
                    <Loader2 className="w-3 h-3 animate-spin mr-1" />
                  ) : (
                    <CheckCircle2 className="w-3 h-3 mr-1" />
                  )}
                  Verify Payment
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="w-full text-xs h-8 text-red-600 border-red-300 hover:bg-red-50"
                  onClick={() => handleRejectUpi(order.id)}
                  disabled={isVerifying || isRejecting}
                >
                  {isRejecting ? (
                    <Loader2 className="w-3 h-3 animate-spin mr-1" />
                  ) : (
                    <XCircle className="w-3 h-3 mr-1" />
                  )}
                  Reject Payment
                </Button>
              </>
            )}

            {/* Advance status */}
            {nextStatus && !isPendingUpiVerification && !isManualReview && (
              <Button
                size="sm"
                className="w-full text-xs h-8 bg-orange-500 hover:bg-orange-600 text-white"
                onClick={() => handleStatusUpdate(order.id, nextStatus)}
                disabled={isUpdating}
              >
                {isUpdating && (
                  <Loader2 className="w-3 h-3 animate-spin mr-1" />
                )}
                {nextStatus === "preparing" && "Mark Preparing"}
                {nextStatus === "ready" && "Mark Ready"}
                {nextStatus === "completed" && "Mark Completed"}
              </Button>
            )}
          </div>
        </div>

        <p className="text-xs text-muted-foreground mt-2">
          {new Date(order.createdAt).toLocaleTimeString("en-IN", {
            hour: "2-digit",
            minute: "2-digit",
          })}
          {" · "}
          {new Date(order.createdAt).toLocaleDateString("en-IN")}
        </p>
      </div>
    );
  };

  // ─── Table sessions to display (active + awaiting_payment + awaiting_verification, with at least one order) ───
  const displaySessions = sessions.filter(
    (s) =>
      (s.status === "active" ||
        s.status === "awaiting_payment" ||
        s.status === "awaiting_verification") &&
      s.orderCount > 0,
  );

  const unassignedActiveOrdersCount = sessions.reduce((sum, s) => {
    return (
      sum +
      s.orders.filter(
        (o) =>
          (o.status === "ordered" || o.status === "preparing" || o.status === "ready") &&
          (o.assignedWaiterId === null || o.assignedWaiterId === undefined),
      ).length
    );
  }, 0);

  const inactiveStaffSessionsCount = sessions.filter(
    (s) => (s.status === "active" || s.status === "awaiting_payment") && s.isWaiterInactive,
  ).length;

  const inactiveStaffOrdersCount = sessions.reduce((sum, s) => {
    return (
      sum +
      s.orders.filter(
        (o) =>
          (o.status === "ordered" || o.status === "preparing" || o.status === "ready") &&
          o.isWaiterInactive,
      ).length
    );
  }, 0);

  // Bills available for manual screenshot attachment: must be in 'sent' or 'awaiting_verification'
  const availableBillsForAttach = sessions
    .filter((s) => s.bill && (s.bill.status === "sent" || s.bill.status === "awaiting_verification"))
    .map((s) => ({
      billId:                s.bill!.id,
      billNumber:            s.bill!.billNumber,
      total:                 s.bill!.total,
      tableLabel:            deriveSessionTableLabel(s),
      billStatus:            s.bill!.status,
      hasExistingScreenshot: !!s.bill!.screenshotReceivedAt,
      customerPhone:         s.bill!.customerPhone,
    }));

  return (
    <AppShell>
      <div className="p-4 md:p-6 lg:p-8 max-w-7xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold text-foreground">Dashboard</h1>
            <p className="text-sm text-muted-foreground mt-0.5">
              Welcome back, {stats?.restaurantName ?? user?.name}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={toggleSoundAlerts}
              className={cn(
                "text-xs h-8 border gap-1.5",
                soundAlertsEnabled
                  ? "bg-amber-50 text-amber-900 border-amber-300 font-medium"
                  : "text-muted-foreground hover:text-foreground",
              )}
              title={soundAlertsEnabled ? "Sound alerts are enabled" : "Enable sound alerts for unassigned orders"}
            >
              {soundAlertsEnabled ? (
                <Volume2 className="w-3.5 h-3.5 text-amber-600" />
              ) : (
                <VolumeX className="w-3.5 h-3.5 text-muted-foreground" />
              )}
              <span className="hidden sm:inline">Sound: {soundAlertsEnabled ? "ON" : "OFF"}</span>
            </Button>
            <div className="flex gap-1 bg-muted rounded-lg p-0.5">
              <button
                onClick={() => setActiveTab("live")}
                className={cn(
                  "text-xs px-3 py-1.5 rounded-md font-medium transition-all",
                  activeTab === "live"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Live
              </button>
              <button
                onClick={() => setActiveTab("payment-inbox")}
                className={cn(
                  "text-xs px-3 py-1.5 rounded-md font-medium transition-all flex items-center gap-1.5",
                  activeTab === "payment-inbox"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <Inbox className="w-3.5 h-3.5" />
                Payment Inbox
                {(inboxTotal > 0 || paymentInboxTotal > 0) && (
                  <span
                    className={cn(
                      "min-w-4 h-4 px-1 rounded-full text-[10px] leading-4 text-center",
                      (screenshotInbox.length > 0
                        ? screenshotInbox.some((e) => e.matchStatus !== "matched")
                        : paymentInbox.some((e) => e.matchStatus !== "matched"))
                        ? "bg-red-500 text-white"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    {(inboxTotal || paymentInboxTotal) > 99
                      ? "99+"
                      : (inboxTotal || paymentInboxTotal)}
                  </span>
                )}
              </button>
              <button
                onClick={() => setActiveTab("history")}
                className={cn(
                  "text-xs px-3 py-1.5 rounded-md font-medium transition-all",
                  activeTab === "history"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                History
              </button>
            </div>
            {(activeTab === "live" ||
              activeTab === "payment-inbox") && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  fetchData();
                  fetchInbox();
                }}
                disabled={loading || inboxLoading}
              >
                <RefreshCw
                  className={cn(
                    "w-4 h-4 mr-2",
                    (loading || inboxLoading) && "animate-spin",
                  )}
                />
                Refresh
              </Button>
            )}
          </div>
        </div>


        {/* Payment Screenshots — WhatsApp payment screenshots, auto-matching, retry, and manual attach */}
        {activeTab === "payment-inbox" && (
          <div className="bg-card rounded-xl border border-border overflow-hidden">
            {/* Header + filter tabs */}
            <div className="px-4 py-3 border-b border-border flex flex-wrap items-center gap-2">
              <Inbox className="w-4 h-4 text-violet-500 shrink-0" />
              <h2 className="text-base font-semibold">Payment Screenshots</h2>
              {inboxTotal > 0 && (
                <span className="text-xs bg-violet-100 text-violet-700 border border-violet-200 rounded-full px-2 py-0.5 font-semibold">
                  {inboxTotal}
                </span>
              )}
              <div className="ml-auto flex gap-1 flex-wrap items-center">
                {(["all", "unmatched", "ambiguous", "matched"] as const).map((f) => (
                  <button
                    key={f}
                    onClick={() => {
                      setInboxFilter(f);
                      setInboxPage(1);
                    }}
                    className={cn(
                      "text-xs px-2.5 py-1 rounded-md font-medium transition-all capitalize",
                      inboxFilter === f
                        ? "bg-violet-100 text-violet-700 font-semibold"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {f === "all" ? "All" : f.charAt(0).toUpperCase() + f.slice(1)}
                  </button>
                ))}
                <span className="w-px h-4 bg-border mx-1 shrink-0" />
                <button
                  onClick={() => {
                    setInboxFilter("archived");
                    setInboxPage(1);
                  }}
                  className={cn(
                    "text-xs px-2.5 py-1 rounded-md font-medium transition-all flex items-center gap-1.5",
                    inboxFilter === "archived"
                      ? "bg-amber-100 text-amber-800 font-semibold border border-amber-200"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Archive className="w-3.5 h-3.5 text-amber-600" />
                  Archived / Removed
                </button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs ml-1"
                  onClick={() => void fetchInbox()}
                  disabled={inboxLoading}
                >
                  <RefreshCw
                    className={cn(
                      "w-3 h-3 mr-1.5",
                      inboxLoading && "animate-spin",
                    )}
                  />
                  Refresh
                </Button>
              </div>
            </div>

            {inboxLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
              </div>
            ) : screenshotInbox.length === 0 ? (
              <div className="py-14 text-center text-sm text-muted-foreground">
                <Camera className="w-8 h-8 mx-auto mb-2 opacity-30" />
                {inboxFilter === "all"
                  ? "No payment screenshots received yet"
                  : inboxFilter === "archived"
                    ? "No archived screenshots"
                    : `No ${inboxFilter} screenshots`}
                {inboxFilter === "archived" && (
                  <p className="text-xs text-muted-foreground/70 mt-1 max-w-sm mx-auto">
                    Screenshots you archive or remove from the active list will appear here. Their stored media files are permanently deleted after 24 hours according to retention policy.
                  </p>
                )}
              </div>
            ) : (
              <div className="divide-y divide-border">
                {screenshotInbox.map((entry) => {
                  const badge = {
                    matched: {
                      label: "Matched",
                      cls: "bg-green-100 text-green-700 border-green-200",
                      dot: "bg-green-500",
                    },
                    unmatched: {
                      label: "Unmatched",
                      cls: "bg-yellow-100 text-yellow-700 border-yellow-200",
                      dot: "bg-yellow-500",
                    },
                    ambiguous: {
                      label: "Ambiguous",
                      cls: "bg-orange-100 text-orange-700 border-orange-200",
                      dot: "bg-orange-500",
                    },
                  }[entry.matchStatus];
                  const isRetrying = retryingInboxId === entry.id;
                  const isLoadingImg = loadingInboxImageId === entry.id;
                  const isArchiving = archivingInboxId === entry.id;
                  const isRestoring = restoringInboxId === entry.id;
                  const isArchived = Boolean(entry.archivedAt) || inboxFilter === "archived";
                  const matchedSession =
                    entry.matchedSessionId !== null
                      ? (sessions.find(
                          (session) => session.id === entry.matchedSessionId,
                        ) ?? null)
                      : null;

                  return (
                    <div
                      key={entry.id}
                      className="p-4 flex items-start gap-3 hover:bg-muted/20 transition-colors"
                    >
                      {/* Icon placeholder */}
                      <div className="w-10 h-10 rounded-lg bg-muted flex items-center justify-center shrink-0">
                        {isArchived ? (
                          <Archive className="w-5 h-5 text-amber-600" />
                        ) : (
                          <Camera className="w-5 h-5 text-muted-foreground" />
                        )}
                      </div>

                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap mb-1">
                          <span className="font-bold text-sm">
                            Screenshot #{entry.id}
                          </span>
                          <span
                            className={cn(
                              "text-xs px-2 py-0.5 rounded-full border font-medium flex items-center gap-1",
                              badge.cls,
                            )}
                          >
                            <span
                              className={cn(
                                "w-1.5 h-1.5 rounded-full shrink-0",
                                badge.dot,
                              )}
                            />
                            {badge.label}
                          </span>
                          {isArchived && (
                            <span className="text-xs px-2 py-0.5 rounded-full border bg-amber-50 text-amber-700 border-amber-200 flex items-center gap-1 font-medium">
                              <Archive className="w-3 h-3 text-amber-600" />
                              Archived
                            </span>
                          )}
                          {entry.isDuplicate && (
                            <span className="text-xs px-2 py-0.5 rounded-full border bg-slate-50 text-slate-600 border-slate-200">
                              Duplicate
                            </span>
                          )}
                          {entry.matchingStrategy && (
                            <span className="text-xs text-muted-foreground font-mono">
                              via {entry.matchingStrategy.replace(/_/g, " ")}
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-muted-foreground space-y-0.5">
                          <div>
                            <strong className="text-foreground">Received:</strong>{" "}
                            {new Date(entry.receivedAt).toLocaleString("en-IN", {
                              day: "numeric",
                              month: "short",
                              year: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </div>
                          {entry.archivedAt && (
                            <div>
                              <strong className="text-foreground">Archived:</strong>{" "}
                              {new Date(entry.archivedAt).toLocaleString("en-IN", {
                                day: "numeric",
                                month: "short",
                                year: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </div>
                          )}
                          {entry.senderPhone && (
                            <div>
                              <strong className="text-foreground">Sender:</strong>{" "}
                              <span className="font-mono">+{entry.senderPhone}</span>
                            </div>
                          )}
                          {entry.senderJid && (
                            <div className="font-mono text-[10px] text-muted-foreground/60 truncate">
                              JID: {entry.senderJid}
                            </div>
                          )}
                          {entry.matchStatus === "matched" && (
                            <div className="text-green-600 font-medium mt-0.5">
                              → {matchedSession
                                ? matchedSession.sessionType === "takeaway"
                                  ? "Takeaway"
                                  : matchedSession.sessionType === "room_service"
                                    ? `Room Service · Room ${matchedSession.roomNumber ?? "?"}`
                                    : matchedSession.tableNumber
                                      ? formatSingleTableLabel(matchedSession.tableNumber)
                                      : "Table ?"
                                : `Session #${entry.matchedSessionId}`}
                              {entry.matchedBillId && ` · Bill #${entry.matchedBillId}`}
                            </div>
                          )}
                          {!entry.hasScreenshot && (
                            <div className="text-destructive font-medium text-[11px] flex items-center gap-1 mt-0.5">
                              <ImageOff className="w-3 h-3 shrink-0" />
                              {isArchived || entry.attachedAt || entry.matchStatus === "matched"
                                ? "Media permanently deleted (24-hour retention elapsed)"
                                : "Media expired (30-day retention elapsed)"}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Actions */}
                      <div className="flex flex-col sm:flex-row gap-1.5 shrink-0 items-end sm:items-center">
                        {entry.hasScreenshot && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 px-2.5 text-xs"
                            onClick={() => void loadInboxImage(entry.id)}
                            disabled={isLoadingImg}
                          >
                            {isLoadingImg ? (
                              <Loader2 className="w-3 h-3 animate-spin mr-1" />
                            ) : (
                              <Eye className="w-3 h-3 mr-1" />
                            )}
                            View
                          </Button>
                        )}

                        {isArchived ? (
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 px-2.5 text-xs text-emerald-700 border-emerald-300 hover:bg-emerald-50"
                            onClick={() => void handleRestoreScreenshot(entry)}
                            disabled={!entry.hasScreenshot || isRestoring}
                            title={
                              !entry.hasScreenshot
                                ? "Cannot restore: media file has been permanently deleted"
                                : "Restore to active inbox"
                            }
                          >
                            {isRestoring ? (
                              <Loader2 className="w-3 h-3 animate-spin mr-1" />
                            ) : (
                              <RotateCcw className="w-3 h-3 mr-1" />
                            )}
                            Restore
                          </Button>
                        ) : (
                          <>
                            {(entry.matchStatus === "unmatched" ||
                              entry.matchStatus === "ambiguous") && (
                              <>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-8 px-2.5 text-xs text-violet-700 border-violet-300 hover:bg-violet-50"
                                  onClick={() => {
                                    setAttachEntry(entry);
                                    setAttachBillId(null);
                                    setAttachConfirmReplace(false);
                                  }}
                                >
                                  <Link2 className="w-3 h-3 mr-1" />
                                  Attach
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-8 px-2.5 text-xs"
                                  onClick={() => void handleRetryMatch(entry.id)}
                                  disabled={isRetrying}
                                >
                                  {isRetrying ? (
                                    <Loader2 className="w-3 h-3 animate-spin mr-1" />
                                  ) : (
                                    <RotateCcw className="w-3 h-3 mr-1" />
                                  )}
                                  Retry
                                </Button>
                              </>
                            )}
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 px-2.5 text-xs text-muted-foreground hover:text-amber-700 hover:border-amber-300 hover:bg-amber-50"
                              onClick={() => setArchiveConfirmEntry(entry)}
                              disabled={isArchiving}
                              title="Archive / Remove screenshot"
                            >
                              {isArchiving ? (
                                <Loader2 className="w-3 h-3 animate-spin mr-1" />
                              ) : (
                                <Archive className="w-3 h-3 mr-1" />
                              )}
                              Archive
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Pagination */}
            {inboxTotal > 50 && (
              <div className="px-4 py-3 border-t border-border flex items-center justify-between">
                <span className="text-xs text-muted-foreground">
                  Page {inboxPage} of {Math.ceil(inboxTotal / 50)}
                </span>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => setInboxPage((p) => Math.max(1, p - 1))}
                    disabled={inboxPage === 1}
                  >
                    Previous
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => setInboxPage((p) => p + 1)}
                    disabled={inboxPage >= Math.ceil(inboxTotal / 50)}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* History tab */}
        {activeTab === "history" && <HistoryTab />}

        {/* Live tab content */}
        {activeTab === "live" && (
          <>
            {/* Subscription banner */}
            {subBanner && (
              <div
                className={cn(
                  "flex items-start gap-3 border rounded-xl px-5 py-4",
                  subBanner.color,
                )}
              >
                {subBanner.icon}
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-sm">{subBanner.title}</p>
                  <p className="text-sm mt-0.5 opacity-80">{subBanner.body}</p>
                </div>
                {subBanner.action && (
                  <Button
                    size="sm"
                    className="shrink-0 bg-orange-500 hover:bg-orange-600 text-white"
                    onClick={subBanner.action.onClick}
                  >
                    {subBanner.action.label}
                  </Button>
                )}
              </div>
            )}

            {/* Stats */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              {[
                {
                  label: "Today's Orders",
                  value: stats?.todayOrders ?? 0,
                  icon: ShoppingBag,
                  color: "text-blue-600",
                },
                {
                  label: "Today's Revenue",
                  value: `₹${stats?.todayRevenue ?? 0}`,
                  icon: IndianRupee,
                  color: "text-green-600",
                },
                {
                  label: "Active Orders",
                  value: stats?.activeOrders ?? 0,
                  icon: ChefHat,
                  color: "text-purple-600",
                },
                {
                  label: "Pending",
                  value: stats?.pendingOrders ?? 0,
                  icon: Clock,
                  color: "text-orange-600",
                },
              ].map((stat) => (
                <div
                  key={stat.label}
                  className="bg-card rounded-xl border border-border p-4"
                >
                  <div className="flex items-center gap-2 mb-2">
                    <stat.icon className={cn("w-4 h-4", stat.color)} />
                    <span className="text-xs text-muted-foreground font-medium">
                      {stat.label}
                    </span>
                  </div>
                  <p className="text-2xl font-bold">{stat.value}</p>
                </div>
              ))}
            </div>

            {/* UPI Status badge */}
            {stats?.upiVerified && (
              <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-green-50 border border-green-200 text-sm w-fit">
                <ShieldCheck className="w-4 h-4 text-green-600 shrink-0" />
                <span className="font-medium text-green-700">UPI Status:</span>
                <span className="text-green-700">Verified ✓</span>
                {stats.verifiedAt && (
                  <span className="text-[11px] text-green-500 ml-1">
                    {new Date(stats.verifiedAt).toLocaleDateString("en-IN", {
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                    })}
                  </span>
                )}
              </div>
            )}

            {/* ── Floor Operations / Waiter Attention Banner ── */}
            {(unassignedActiveOrdersCount > 0 || inactiveStaffSessionsCount > 0 || inactiveStaffOrdersCount > 0) && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
                <div className="flex items-start gap-3">
                  <div className="h-9 w-9 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-600 flex items-center justify-center shrink-0 mt-0.5">
                    <AlertTriangle className="h-5 w-5" />
                  </div>
                  <div>
                    <div className="text-sm font-semibold text-amber-900">
                      Floor Operations Attention Needed
                    </div>
                    <div className="text-xs text-amber-800 space-y-0.5 mt-0.5">
                      {unassignedActiveOrdersCount > 0 && (
                        <div>
                          • <strong>{unassignedActiveOrdersCount}</strong> active order{unassignedActiveOrdersCount === 1 ? " is" : "s are"} currently unassigned to any waiter.
                        </div>
                      )}
                      {(inactiveStaffSessionsCount > 0 || inactiveStaffOrdersCount > 0) && (
                        <div>
                          • <strong>{inactiveStaffSessionsCount}</strong> session(s) and <strong>{inactiveStaffOrdersCount}</strong> order(s) are assigned to inactive staff members. Please reassign.
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={toggleSoundAlerts}
                    className={cn(
                      "text-xs h-8 border",
                      soundAlertsEnabled
                        ? "bg-amber-100 text-amber-900 border-amber-300 font-semibold"
                        : "bg-white text-slate-700 border-slate-300",
                    )}
                  >
                    {soundAlertsEnabled ? (
                      <Volume2 className="w-3.5 h-3.5 mr-1.5 text-amber-700" />
                    ) : (
                      <VolumeX className="w-3.5 h-3.5 mr-1.5 text-slate-400" />
                    )}
                    Sound Alerts: {soundAlertsEnabled ? "ON" : "OFF"}
                  </Button>
                </div>
              </div>
            )}

            {(stats?.businessType ?? user?.businessType) === "hotel" && (
              <div className="bg-card rounded-xl border border-sky-200 p-3.5 flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-sky-800 inline-flex items-center gap-1.5 mr-1">
                  <BedDouble className="w-3.5 h-3.5 text-sky-600" />
                  Hotel Filters:
                </span>
                <div className="flex gap-1 bg-muted p-0.5 rounded-lg">
                  {(
                    [
                      { key: "all", label: "All" },
                      { key: "room_service", label: "Room Service" },
                      { key: "dine_in", label: "Dine In" },
                      { key: "takeaway", label: "Takeaway" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.key}
                      onClick={() => setHotelOrderFilter(opt.key)}
                      className={cn(
                        "text-xs px-2.5 py-1 rounded-md font-medium transition-all",
                        hotelOrderFilter === opt.key
                          ? "bg-background text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <select
                  value={hotelPaymentFilter}
                  onChange={(e) => setHotelPaymentFilter(e.target.value as "all" | "paid" | "pending")}
                  className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                >
                  <option value="all">All Payments</option>
                  <option value="pending">Pending</option>
                  <option value="paid">Paid</option>
                </select>

                {hotelFloors.length > 0 && (
                  <select
                    value={hotelFloorFilter}
                    onChange={(e) => {
                      setHotelFloorFilter(e.target.value);
                      setHotelRoomFilter("all");
                    }}
                    className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                  >
                    <option value="all">All Floors</option>
                    {hotelFloors.map((f) => (
                      <option key={f.id} value={String(f.id)}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                )}

                {hotelRooms.length > 0 && (
                  <select
                    value={hotelRoomFilter}
                    onChange={(e) => setHotelRoomFilter(e.target.value)}
                    className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                  >
                    <option value="all">All Rooms</option>
                    {hotelRooms
                      .filter((r) => hotelFloorFilter === "all" || String(r.floorId) === hotelFloorFilter)
                      .map((r) => (
                        <option key={r.id} value={String(r.id)}>
                          Room {r.roomNumber}
                        </option>
                      ))}
                  </select>
                )}

                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs ml-auto border-sky-200 text-sky-700 hover:bg-sky-50"
                  onClick={() => navigate("/restaurant/hotel")}
                >
                  <BedDouble className="w-3.5 h-3.5 mr-1.5" />
                  Hotel Console
                </Button>
              </div>
            )}

            {/* ── Read-Only Customer Order Search by Phone ───────────────────── */}
            <div className="bg-card rounded-xl border border-border overflow-hidden">
              <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 bg-muted/20">
                <div className="flex items-center gap-2">
                  <Search className="w-4 h-4 text-sky-600 shrink-0" />
                  <div>
                    <h2 className="text-sm font-semibold">Search Orders by Customer Phone</h2>
                    <p className="text-[11px] text-muted-foreground">
                      Read-only lookup across Dine-In, Room Service, Takeaway, and Billing history (minimum 4 digits).
                    </p>
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs"
                  onClick={() => setPhoneSearchOpen((v) => !v)}
                >
                  {phoneSearchOpen ? "Hide Search" : "Find by Phone"}
                </Button>
              </div>

              {phoneSearchOpen && (
                <div className="p-4 border-t border-border space-y-3">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void executePhoneOrderSearch({ page: 1 });
                    }}
                    className="flex flex-wrap items-center gap-2"
                  >
                    <div className="relative flex-1 min-w-[210px]">
                      <Phone className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
                      <Input
                        type="tel"
                        placeholder="Enter 4+ phone digits (e.g. 9876543210 or 3210)"
                        className="pl-8 h-9 text-xs"
                        value={phoneQuery}
                        onChange={(e) => setPhoneQuery(e.target.value)}
                      />
                    </div>
                    <Button
                      type="submit"
                      size="sm"
                      className="h-9 text-xs bg-sky-600 hover:bg-sky-700 text-white"
                      disabled={phoneSearchLoading}
                    >
                      {phoneSearchLoading ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin mr-1.5" />
                      ) : (
                        <Search className="w-3.5 h-3.5 mr-1.5" />
                      )}
                      Search Orders
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-9 text-xs"
                      onClick={() => {
                        const nextReveal = !phoneSearchReveal;
                        setPhoneSearchReveal(nextReveal);
                        if (phoneQuery.replace(/\D/g, "").length >= 4 && phoneSearchResult) {
                          void executePhoneOrderSearch({ page: phoneSearchPage, reveal: nextReveal });
                        }
                      }}
                    >
                      <Eye className="w-3.5 h-3.5 mr-1.5" />
                      {phoneSearchReveal ? "Mask Phones" : "Reveal Full Phone"}
                    </Button>
                    {phoneSearchResult && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-9 text-xs"
                        onClick={() => {
                          setPhoneQuery("");
                          setPhoneSearchResult(null);
                          setPhoneSearchError(null);
                        }}
                      >
                        <X className="w-3.5 h-3.5 mr-1" /> Clear
                      </Button>
                    )}
                  </form>

                  {/* Optional Filters */}
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={phoneSearchMode}
                      onChange={(e) => setPhoneSearchMode(e.target.value as typeof phoneSearchMode)}
                      className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    >
                      <option value="all">All Modes</option>
                      <option value="room_service">Room Service</option>
                      <option value="dine_in">Dine In</option>
                      <option value="takeaway">Takeaway</option>
                    </select>

                    <select
                      value={phoneSearchPayment}
                      onChange={(e) => setPhoneSearchPayment(e.target.value as typeof phoneSearchPayment)}
                      className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    >
                      <option value="all">All Payment Statuses</option>
                      <option value="paid">Paid</option>
                      <option value="unpaid">Unpaid</option>
                      <option value="awaiting_verification">Awaiting Verification</option>
                    </select>

                    <select
                      value={phoneSearchStatus}
                      onChange={(e) => setPhoneSearchStatus(e.target.value)}
                      className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    >
                      <option value="all">All Order Statuses</option>
                      <option value="ordered">Ordered</option>
                      <option value="preparing">Preparing</option>
                      <option value="ready">Ready</option>
                      <option value="completed">Completed</option>
                      <option value="cancelled">Cancelled</option>
                    </select>

                    {hotelFloors.length > 0 && (
                      <select
                        value={phoneSearchFloorId}
                        onChange={(e) => {
                          setPhoneSearchFloorId(e.target.value);
                          setPhoneSearchRoomId("all");
                        }}
                        className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                      >
                        <option value="all">All Floors</option>
                        {hotelFloors.map((f) => (
                          <option key={f.id} value={String(f.id)}>
                            {f.name}
                          </option>
                        ))}
                      </select>
                    )}

                    {hotelRooms.length > 0 && (
                      <select
                        value={phoneSearchRoomId}
                        onChange={(e) => setPhoneSearchRoomId(e.target.value)}
                        className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                      >
                        <option value="all">All Rooms</option>
                        {hotelRooms
                          .filter((r) => phoneSearchFloorId === "all" || String(r.floorId) === phoneSearchFloorId)
                          .map((r) => (
                            <option key={r.id} value={String(r.id)}>
                              Room {r.roomNumber}
                            </option>
                          ))}
                      </select>
                    )}

                    <Input
                      type="date"
                      value={phoneSearchFrom}
                      onChange={(e) => setPhoneSearchFrom(e.target.value)}
                      className="h-8 text-xs w-34"
                      title="From Date"
                    />
                    <Input
                      type="date"
                      value={phoneSearchTo}
                      onChange={(e) => setPhoneSearchTo(e.target.value)}
                      className="h-8 text-xs w-34"
                      title="To Date"
                    />
                  </div>

                  {phoneSearchError && (
                    <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2 flex items-center gap-1.5">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      {phoneSearchError}
                    </div>
                  )}

                  {phoneSearchResult && (
                    <div className="space-y-3">
                      {/* Read-only Summary Strip */}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 bg-muted/40 border border-border rounded-lg p-3 text-xs">
                        <div>
                          <p className="text-[11px] text-muted-foreground">Matched Orders</p>
                          <p className="font-bold text-sm">{phoneSearchResult.summary.totalOrders}</p>
                        </div>
                        <div>
                          <p className="text-[11px] text-muted-foreground">Paid</p>
                          <p className="font-bold text-sm text-emerald-700">{phoneSearchResult.summary.paidOrders}</p>
                        </div>
                        <div>
                          <p className="text-[11px] text-muted-foreground">Unpaid / Pending</p>
                          <p className="font-bold text-sm text-amber-700">{phoneSearchResult.summary.unpaidOrders}</p>
                        </div>
                        <div>
                          <p className="text-[11px] text-muted-foreground">Total Value (Non-Cancelled)</p>
                          <p className="font-bold text-sm">₹{phoneSearchResult.summary.totalRevenue}</p>
                        </div>
                      </div>

                      {phoneSearchResult.orders.length === 0 ? (
                        <p className="text-xs text-muted-foreground text-center py-6 border border-dashed border-border rounded-lg">
                          No orders found matching phone digits "{phoneSearchResult.queryDigits}".
                        </p>
                      ) : (
                        <div className="divide-y divide-border border border-border rounded-lg">
                          {phoneSearchResult.orders.map((ord) => (
                            <div
                              key={ord.id}
                              className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-muted/20 text-xs"
                            >
                              <div className="space-y-1 min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="font-bold">#{ord.id}</span>
                                  <span className="px-2 py-0.5 rounded-full border text-[11px] font-medium bg-muted">
                                    {ord.orderMode === "room_service"
                                      ? `Room Service${ord.roomNumber ? ` · Room ${ord.roomNumber}` : ""}`
                                      : ord.orderMode === "takeaway"
                                        ? "Takeaway"
                                        : `Dine In${ord.tableNumber ? ` · ${ord.tableNumber}` : ""}`}
                                  </span>
                                  {ord.hotelStaySessionId && ord.orderMode !== "room_service" && (
                                    <span className="px-2 py-0.5 rounded-full border text-[11px] bg-sky-50 text-sky-700 border-sky-200 font-medium">
                                      Stay{ord.roomNumber ? ` · Room ${ord.roomNumber}` : ""}
                                    </span>
                                  )}
                                  <span
                                    className={cn(
                                      "px-2 py-0.5 rounded-full border text-[11px] font-medium",
                                      ord.paymentStatus === "paid"
                                        ? "bg-green-50 text-green-700 border-green-200"
                                        : "bg-amber-50 text-amber-700 border-amber-200",
                                    )}
                                  >
                                    {ord.paymentStatus === "paid" ? "Paid" : ord.paymentStatus.replace(/_/g, " ")}
                                  </span>
                                  <span className="px-2 py-0.5 rounded-full border text-[11px] capitalize">
                                    {ord.status.replace(/_/g, " ")}
                                  </span>
                                  {ord.hasScreenshot && (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] bg-violet-50 text-violet-700 border-violet-200 font-medium">
                                      <Camera className="w-3 h-3" />
                                      Screenshot
                                    </span>
                                  )}
                                  {ord.sessionBill && (
                                    <span className="font-mono text-[10px] text-muted-foreground">
                                      Bill {ord.sessionBill.billNumber} ({ord.sessionBill.status})
                                    </span>
                                  )}
                                </div>
                                <p className="text-muted-foreground truncate">
                                  <strong className="text-foreground">{ord.customerName}</strong> ·{" "}
                                  <span className="font-mono">
                                    {ord.customerPhone ? `+${ord.customerPhone}` : ord.customerPhoneMasked}
                                  </span>
                                  {" · "}
                                  {ord.items.map((it) => `${it.quantity}× ${it.name}`).join(", ")}
                                </p>
                              </div>
                              <div className="flex items-center gap-3 shrink-0">
                                <div className="text-right">
                                  <p className="font-bold text-sm">₹{ord.total}</p>
                                  <p className="text-[10px] text-muted-foreground">
                                    {new Date(ord.createdAt).toLocaleString("en-IN", {
                                      day: "numeric",
                                      month: "short",
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })}
                                  </p>
                                </div>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-7 text-xs"
                                  onClick={() => setInspectedPhoneOrder(ord)}
                                >
                                  <Eye className="w-3 h-3 mr-1" /> Inspect
                                </Button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      {phoneSearchResult.totalPages > 1 && (
                        <div className="flex items-center justify-between pt-1 text-xs">
                          <span className="text-muted-foreground">
                            Page {phoneSearchResult.page} of {phoneSearchResult.totalPages} ({phoneSearchResult.total} orders)
                          </span>
                          <div className="flex gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              disabled={phoneSearchResult.page <= 1 || phoneSearchLoading}
                              onClick={() => void executePhoneOrderSearch({ page: phoneSearchResult.page - 1 })}
                            >
                              Previous
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              disabled={phoneSearchResult.page >= phoneSearchResult.totalPages || phoneSearchLoading}
                              onClick={() => void executePhoneOrderSearch({ page: phoneSearchResult.page + 1 })}
                            >
                              Next
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* ── Table Sessions (active + awaiting payment) ─────────────────── */}
            <div className="bg-card rounded-xl border border-border overflow-hidden">
              <div className="px-4 py-3 border-b border-border flex items-center gap-2">
                <UtensilsCrossed className="w-4 h-4 text-orange-500 shrink-0" />
                <h2 className="text-base font-semibold">
                  {(stats?.businessType ?? user?.businessType) === "hotel"
                    ? "Room Service & Table Sessions"
                    : "Table Sessions"}
                </h2>
                {!loading && displaySessions.length > 0 && (
                  <span className="ml-2 text-xs bg-orange-100 text-orange-700 rounded-full px-2 py-0.5 font-semibold">
                    {displaySessions.length}{" "}
                    {(stats?.businessType ?? user?.businessType) === "hotel"
                      ? displaySessions.length === 1
                        ? "session"
                        : "sessions"
                      : displaySessions.length === 1
                        ? "table"
                        : "tables"}
                  </span>
                )}
              </div>

              {loading ? (
                <div className="py-12 flex justify-center">
                  <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
                </div>
              ) : displaySessions.length === 0 ? (
                <div className="py-12 text-center text-sm text-muted-foreground">
                  <UtensilsCrossed className="w-8 h-8 text-muted-foreground/40 mx-auto mb-2" />
                  <p className="font-medium text-foreground">
                    No active table sessions right now.
                  </p>
                  <p className="text-xs text-muted-foreground mt-1">
                    Active tables and takeaway orders will appear here.
                  </p>
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {displaySessions.map((session) => {
                        const isExpanded = expandedSessions.has(session.id);

                        return (
                          <div key={session.id}>
                            {/* Session header: click left area to expand, Generate Bill on right */}
                            <div className="flex items-stretch w-full hover:bg-muted/30 transition-colors">
                              <button
                                className="flex-1 p-4 flex items-center gap-3 text-left min-w-0"
                                onClick={() =>
                                  setExpandedSessions((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(session.id))
                                      next.delete(session.id);
                                    else next.add(session.id);
                                    return next;
                                  })
                                }
                              >
                                <div
                                  className={cn(
                                    "w-10 h-10 rounded-xl flex items-center justify-center shrink-0",
                                    session.sessionType === "takeaway"
                                      ? "bg-blue-100"
                                      : session.sessionType === "room_service"
                                        ? "bg-sky-100"
                                        : "bg-orange-100",
                                  )}
                                >
                                  {session.sessionType === "takeaway" ? (
                                    <ShoppingBag className="w-5 h-5 text-blue-600" />
                                  ) : session.sessionType === "room_service" ? (
                                    <BedDouble className="w-5 h-5 text-sky-600" />
                                  ) : (
                                    <UtensilsCrossed className="w-5 h-5 text-orange-600" />
                                  )}
                                </div>
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2 mb-0.5 flex-wrap">
                                    {session.sessionType === "takeaway" ? (
                                      <span className="font-bold text-sm">
                                        Takeaway
                                      </span>
                                    ) : (
                                      <span className="font-bold text-sm">
                                        {formatTableSessionCardLabel(session)}
                                      </span>
                                    )}
                                    {session.sessionType !== "room_service" && session.hotelStaySessionId && (
                                      <span className="text-xs bg-sky-50 text-sky-700 border border-sky-200 px-2 py-0.5 rounded-full font-medium">
                                        Stay{session.roomNumber ? ` · Room ${session.roomNumber}` : ""}
                                      </span>
                                    )}
                                    {session.isPaidSession && (
                                      <span className="text-xs bg-green-50 text-green-700 border border-green-200 px-2 py-0.5 rounded-full font-medium">
                                        Paid
                                      </span>
                                    )}
                                    {session.sessionType === "takeaway" &&
                                      session.customerPhone && (
                                        <span className="text-xs text-muted-foreground font-mono">
                                          +{session.customerPhone}
                                        </span>
                                      )}
                                    {newOrderSessionIds.has(session.id) && (
                                      <span className="text-xs bg-red-500 text-white px-2 py-0.5 rounded-full font-bold animate-pulse">
                                        NEW
                                      </span>
                                    )}
                                    {session.bill &&
                                      session.bill.status === "generated" && (
                                        <span className="text-xs bg-emerald-100 text-emerald-700 border border-emerald-200 px-2 py-0.5 rounded-full font-medium">
                                          Bill Ready
                                        </span>
                                      )}
                                    {session.bill &&
                                      session.bill.status === "sent" && (
                                        <span className="text-xs bg-sky-100 text-sky-700 border border-sky-200 px-2 py-0.5 rounded-full font-medium flex items-center gap-1">
                                          <Send className="w-3 h-3" />
                                          Bill Sent
                                        </span>
                                      )}
                                    {session.bill &&
                                      session.bill.hasScreenshot &&
                                      session.bill.status !== "paid" && (
                                        <span className="text-xs bg-violet-100 text-violet-700 border border-violet-200 px-2 py-0.5 rounded-full font-medium flex items-center gap-1">
                                          <Camera className="w-3 h-3" />
                                          Proof Received
                                        </span>
                                      )}
                                  </div>
                                  <div className="flex items-center gap-2 text-xs text-muted-foreground flex-wrap">
                                    <span>
                                      {session.orderCount}{" "}
                                      {session.orderCount === 1
                                        ? "order"
                                        : "orders"}
                                    </span>
                                    <span>·</span>
                                    <span>
                                      {session.itemCount}{" "}
                                      {session.itemCount === 1
                                        ? "item"
                                        : "items"}
                                    </span>
                                    <span>·</span>
                                    {session.bill ? (
                                      <>
                                        <span className="font-semibold text-foreground">
                                          ₹{session.bill.total}
                                        </span>
                                        <span>·</span>
                                        <span className="font-mono text-[10px]">
                                          {session.bill.billNumber}
                                        </span>
                                        <span>·</span>
                                        <span>
                                          {new Date(
                                            session.bill.createdAt,
                                          ).toLocaleTimeString("en-IN", {
                                            hour: "2-digit",
                                            minute: "2-digit",
                                          })}
                                        </span>
                                      </>
                                    ) : (
                                      <>
                                        <span className="font-semibold text-foreground">
                                          ₹{session.totalAmount}
                                        </span>
                                        <span>·</span>
                                        <span>
                                          Since{" "}
                                          {new Date(
                                            session.createdAt,
                                          ).toLocaleTimeString("en-IN", {
                                            hour: "2-digit",
                                            minute: "2-digit",
                                          })}
                                        </span>
                                      </>
                                    )}
                                  </div>

                                  {/* Primary Waiter Selector */}
                                  <div
                                    className="flex items-center gap-1.5 mt-2"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <span className="text-[11px] font-medium text-muted-foreground flex items-center gap-1">
                                      <User className="w-3 h-3 text-slate-400" />
                                      Primary Waiter:
                                    </span>
                                    <select
                                      value={session.assignedWaiterId ?? ""}
                                      disabled={assigningSessionId === session.id}
                                      onChange={(e) => {
                                        e.stopPropagation();
                                        const val = e.target.value;
                                        handleAssignSessionWaiter(session.id, val ? parseInt(val, 10) : null);
                                      }}
                                      className={cn(
                                        "text-xs rounded px-2 py-0.5 border font-medium cursor-pointer transition-colors focus:ring-1 focus:ring-blue-500",
                                        session.isWaiterInactive
                                          ? "bg-amber-50 text-amber-800 border-amber-300"
                                          : session.assignedWaiterId
                                            ? "bg-blue-50 text-blue-800 border-blue-200"
                                            : "bg-slate-100 text-slate-600 border-slate-300",
                                      )}
                                    >
                                      <option value="">— Unassigned —</option>
                                      {activeWaiters.map((w) => (
                                        <option key={w.id} value={w.id}>
                                          {w.name}
                                        </option>
                                      ))}
                                      {session.isWaiterInactive && session.assignedWaiterName && (
                                        <option value={session.assignedWaiterId!} disabled>
                                          {session.assignedWaiterName} (Deactivated)
                                        </option>
                                      )}
                                    </select>
                                    {session.isWaiterInactive && (
                                      <span className="text-[10px] bg-amber-100 text-amber-800 border border-amber-300 px-1.5 py-0.5 rounded font-semibold">
                                        Inactive Staff
                                      </span>
                                    )}
                                  </div>
                                </div>
                                <div className="shrink-0 text-muted-foreground ml-2">
                                  {isExpanded ? (
                                    <ChevronUp className="w-4 h-4" />
                                  ) : (
                                    <ChevronDown className="w-4 h-4" />
                                  )}
                                </div>
                              </button>

                              {/* Right-side action panel */}
                              <div className="flex items-center gap-2 px-4 shrink-0 border-l border-border/50">
                                {/* Generate Bill — only for ordinary non-stay active sessions without a bill */}
                                {session.status === "active" &&
                                  !session.bill &&
                                  session.sessionType !== "room_service" &&
                                  !session.hotelStaySessionId && (
                                    <Button
                                      size="sm"
                                      className="h-8 text-xs whitespace-nowrap"
                                      onClick={() =>
                                        handleGenerateBill(session.id)
                                      }
                                      disabled={generatingBillId === session.id}
                                    >
                                      {generatingBillId === session.id ? (
                                        <Loader2 className="w-3 h-3 mr-1.5 animate-spin" />
                                      ) : (
                                        <Receipt className="w-3 h-3 mr-1.5" />
                                      )}
                                      Generate Bill
                                    </Button>
                                  )}
                                {!session.bill &&
                                  (session.sessionType === "room_service" ||
                                    Boolean(session.hotelStaySessionId)) && (
                                    <span className="text-[11px] font-medium text-sky-700 whitespace-nowrap">
                                      Hotel Stay Billing
                                    </span>
                                  )}

                                {/* View Bill — always shown once a bill exists */}
                                {session.bill && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    className="h-8 text-xs whitespace-nowrap"
                                    onClick={() =>
                                      setViewingBillSessionId(session.id)
                                    }
                                  >
                                    <Eye className="w-3 h-3 mr-1.5" />
                                    View Bill
                                  </Button>
                                )}

                                {/* Send Bill — bill is generated; Resend after already sent */}
                                {session.bill &&
                                  (session.bill.status === "generated" ||
                                    session.bill.status === "sent") && (
                                    <Button
                                      size="sm"
                                      className="h-8 text-xs whitespace-nowrap bg-green-600 hover:bg-green-700 text-white"
                                      onClick={() =>
                                        void handleSendSessionBill(session.id)
                                      }
                                      disabled={
                                        sendingBillSessionId === session.id
                                      }
                                    >
                                      {sendingBillSessionId === session.id ? (
                                        <Loader2 className="w-3 h-3 mr-1.5 animate-spin" />
                                      ) : (
                                        <Send className="w-3 h-3 mr-1.5" />
                                      )}
                                      {session.bill.status === "sent"
                                        ? "Resend Bill"
                                        : "Send Bill"}
                                    </Button>
                                  )}

                                {/* Verify Payment — screenshot received, awaiting staff review */}
                                {session.bill?.status ===
                                  "awaiting_verification" && (
                                  <Button
                                    size="sm"
                                    className="h-8 text-xs whitespace-nowrap bg-violet-600 hover:bg-violet-700 text-white"
                                    onClick={() =>
                                      void loadSessionScreenshot(session.id)
                                    }
                                    disabled={
                                      loadingScreenshotSessionId === session.id
                                    }
                                  >
                                    {loadingScreenshotSessionId ===
                                    session.id ? (
                                      <Loader2 className="w-3 h-3 mr-1.5 animate-spin" />
                                    ) : (
                                      <ShieldCheck className="w-3 h-3 mr-1.5" />
                                    )}
                                    Verify Payment
                                  </Button>
                                )}

                                {/* View Proof — preserved screenshot on non-awaiting bill (e.g. after reject) */}
                                {session.bill?.hasScreenshot &&
                                  session.bill.status !== "awaiting_verification" &&
                                  session.bill.status !== "paid" && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    className="h-8 text-xs whitespace-nowrap text-violet-700 border-violet-300 hover:bg-violet-50"
                                    onClick={() =>
                                      void loadSessionScreenshot(session.id)
                                    }
                                    disabled={
                                      loadingScreenshotSessionId === session.id
                                    }
                                  >
                                    {loadingScreenshotSessionId ===
                                    session.id ? (
                                      <Loader2 className="w-3 h-3 mr-1.5 animate-spin" />
                                    ) : (
                                      <Camera className="w-3 h-3 mr-1.5" />
                                    )}
                                    View Proof
                                  </Button>
                                )}

                                {/* Mark Paid — cash / manual payment confirmation */}
                                {session.bill &&
                                  (session.bill.status === "generated" ||
                                    session.bill.status === "sent" ||
                                    session.bill.status ===
                                      "awaiting_verification") && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      className="h-8 text-xs whitespace-nowrap text-green-700 border-green-300 hover:bg-green-50"
                                      onClick={() =>
                                        void handleMarkSessionPaid(session.id)
                                      }
                                      disabled={
                                        markingPaidSessionId === session.id
                                      }
                                    >
                                      {markingPaidSessionId === session.id ? (
                                        <Loader2 className="w-3 h-3 mr-1.5 animate-spin" />
                                      ) : (
                                        <CheckCircle2 className="w-3 h-3 mr-1.5" />
                                      )}
                                      Mark Paid
                                    </Button>
                                  )}
                              </div>
                            </div>

                            {/* Expanded order list — payment actions handled at session level above */}
                            {isExpanded && (
                              <div className="border-t border-border">
                                {session.orders.length === 0 ? (
                                  <div className="py-6 text-center text-xs text-muted-foreground">
                                    No orders in this session
                                  </div>
                                ) : (
                                  <div className="divide-y divide-border">
                                    {session.orders.map((order, i) =>
                                      renderOrderCard(order as Order, i),
                                    )}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            )}
      {/* ── Payment Inbox Screenshot Modal ───────────────────────────── */}
      {(() => {
        const inboxEntry =
          viewingInboxId !== null
            ? (screenshotInbox.find((entry) => entry.id === viewingInboxId) ??
              paymentInbox.find((entry) => entry.id === viewingInboxId) ??
              null)
            : null;
        const inboxSrc =
          viewingInboxId !== null ? inboxImages.get(viewingInboxId) : undefined;
        const isInboxLoading =
          viewingInboxId !== null && loadingInboxImageId === viewingInboxId;
        const activeInboxError =
          viewingInboxId !== null && inboxImageError?.inboxId === viewingInboxId
            ? inboxImageError.message
            : null;
        return (
          <Dialog
            open={viewingInboxId !== null}
            onOpenChange={(open) => {
              if (!open) {
                setViewingInboxId(null);
                setInboxImageError(null);
              }
            }}
          >
            <DialogContent className="sm:max-w-[620px] max-h-[92vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  <Camera className="w-5 h-5 text-violet-600" />
                  Payment Screenshot #{viewingInboxId ?? ""}
                </DialogTitle>
              </DialogHeader>
              <div className="space-y-3 py-2">
                {inboxEntry && (
                  <div className="rounded-lg border bg-muted/40 px-3 py-2 text-xs space-y-1">
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Sender</span>
                      <span className="font-medium">
                        {inboxEntry.senderPhone ??
                          inboxEntry.senderJid ??
                          "Unknown"}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Received</span>
                      <span className="font-medium">
                        {new Date(inboxEntry.receivedAt).toLocaleString(
                          "en-IN",
                          { dateStyle: "medium", timeStyle: "short" },
                        )}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Match</span>
                      <span className="font-medium capitalize">
                        {inboxEntry.matchStatus}
                      </span>
                    </div>
                  </div>
                )}
                {isInboxLoading ? (
                  <div className="flex items-center justify-center py-10 text-muted-foreground">
                    <Loader2 className="w-5 h-5 animate-spin mr-2" />
                    Loading screenshot…
                  </div>
                ) : activeInboxError ? (
                  <div className="rounded-lg border border-destructive/30 bg-destructive/5 py-8 px-4 text-center space-y-3">
                    <p className="text-sm text-destructive">{activeInboxError}</p>
                    {viewingInboxId !== null && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void loadInboxImage(viewingInboxId, true)}
                      >
                        <RotateCcw className="w-3.5 h-3.5 mr-1.5" />
                        Retry
                      </Button>
                    )}
                  </div>
                ) : inboxSrc ? (
                  <div className="rounded-lg border overflow-hidden bg-black">
                    <img
                      src={inboxSrc}
                      alt="Payment screenshot from WhatsApp"
                      className="w-full max-h-[65vh] object-contain"
                      onError={() => {
                        if (viewingInboxId !== null) {
                          setInboxImages((prev) => {
                            const next = new Map(prev);
                            next.delete(viewingInboxId);
                            return next;
                          });
                          setInboxImageError({
                            inboxId: viewingInboxId,
                            message: "Failed to render screenshot image",
                          });
                        }
                      }}
                    />
                  </div>
                ) : (
                  <div className="py-10 text-center text-sm text-muted-foreground space-y-3">
                    <p>Screenshot data is unavailable.</p>
                    {viewingInboxId !== null && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void loadInboxImage(viewingInboxId, true)}
                      >
                        <RotateCcw className="w-3.5 h-3.5 mr-1.5" />
                        Retry
                      </Button>
                    )}
                  </div>
                )}
              </div>
              <DialogFooter>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setViewingInboxId(null);
                    setInboxImageError(null);
                  }}
                >
                  Close
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      })()}

      {/* ── Session Bill Payment Proof Modal ─────────────────────────── */}
      {(() => {
        const activeSession =
          viewingScreenshotSessionId !== null
            ? (sessions.find((s) => s.id === viewingScreenshotSessionId) ??
              null)
            : null;
        const activeBill = activeSession?.bill ?? null;
        const sessionScreenshotSrc =
          viewingScreenshotSessionId !== null
            ? sessionScreenshots.get(viewingScreenshotSessionId)
            : undefined;

        return (
          <Dialog
            open={viewingScreenshotSessionId !== null}
            onOpenChange={(open) => {
              if (!open) setViewingScreenshotSessionId(null);
            }}
          >
            <DialogContent className="sm:max-w-[500px] max-h-[90vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  <Camera className="w-5 h-5 text-violet-600" />
                  Payment Proof —{" "}
                  {activeSession
                    ? (() => {
                        const { prefix, label } =
                          deriveSessionTableLabel(activeSession);
                        return [prefix, label].filter(Boolean).join(" ");
                      })()
                    : ""}
                </DialogTitle>
              </DialogHeader>

              <div className="space-y-4 py-2">
                {/* Bill summary */}
                {activeBill && (
                  <div className="rounded-lg border bg-muted/40 px-3 py-2.5 text-xs space-y-1">
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Bill</span>
                      <span className="font-mono font-bold">
                        {activeBill.billNumber}
                      </span>
                    </div>
                    {activeBill.customerPhone && (
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">
                          Customer Phone
                        </span>
                        <span className="font-medium">
                          {activeBill.customerPhone}
                        </span>
                      </div>
                    )}
                    {activeBill.screenshotReceivedAt && (
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Received</span>
                        <span className="font-medium">
                          {new Date(
                            activeBill.screenshotReceivedAt,
                          ).toLocaleTimeString("en-IN", {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                          {" · "}
                          {new Date(
                            activeBill.screenshotReceivedAt,
                          ).toLocaleDateString("en-IN", {
                            day: "numeric",
                            month: "short",
                          })}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between border-t pt-1 mt-1">
                      <span className="text-muted-foreground font-semibold">
                        Total
                      </span>
                      <span className="font-bold text-foreground">
                        ₹{Number(activeBill.total).toFixed(2)}
                      </span>
                    </div>
                  </div>
                )}

                {/* Phone mismatch warning */}
                {activeBill?.phoneMismatch && (
                  <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-3 text-xs space-y-2">
                    <div className="flex items-center gap-1.5 font-bold text-amber-800">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>⚠ Phone Number Mismatch</span>
                    </div>
                    <div className="space-y-1 text-amber-700">
                      <div className="flex justify-between">
                        <span className="text-amber-600">Order Phone</span>
                        <span className="font-semibold font-mono">
                          {activeBill.customerPhone ?? "—"}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-amber-600">
                          Screenshot Sender
                        </span>
                        <span className="font-semibold font-mono">
                          {activeBill.senderPhone ?? "—"}
                        </span>
                      </div>
                    </div>
                    <p className="text-amber-700 leading-snug">
                      Please ask the customer to resend the payment proof from
                      the phone number used to place the order.
                    </p>
                  </div>
                )}

                {/* Screenshot */}
                {loadingScreenshotSessionId === viewingScreenshotSessionId ? (
                  <div className="flex items-center justify-center py-6 text-muted-foreground">
                    <Loader2 className="w-5 h-5 animate-spin mr-2" />
                    Loading screenshot…
                  </div>
                ) : viewingScreenshotSessionId !== null &&
                  sessionScreenshotError?.sessionId === viewingScreenshotSessionId ? (
                  <div className="rounded-lg border border-destructive/30 bg-destructive/5 py-6 px-4 text-center space-y-3">
                    <p className="text-xs text-destructive">
                      {sessionScreenshotError.message}
                    </p>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        void loadSessionScreenshot(viewingScreenshotSessionId, true)
                      }
                    >
                      <RotateCcw className="w-3.5 h-3.5 mr-1.5" />
                      Retry
                    </Button>
                  </div>
                ) : sessionScreenshotSrc ? (
                  <div className="rounded-lg border overflow-hidden">
                    <div className="flex items-center justify-between px-3 py-2 bg-muted border-b">
                      <p className="text-xs font-semibold text-muted-foreground">
                        Payment Screenshot (via WhatsApp)
                      </p>
                      <div className="flex items-center gap-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs gap-1"
                          onClick={() => setSessionBillImageZoomed((z) => !z)}
                        >
                          {sessionBillImageZoomed ? (
                            <>
                              <ZoomOut className="w-3 h-3" /> Zoom Out
                            </>
                          ) : (
                            <>
                              <ZoomIn className="w-3 h-3" /> Zoom In
                            </>
                          )}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 px-2 text-xs gap-1"
                          onClick={() => {
                            const win = window.open("", "_blank");
                            if (win) {
                              win.document.write(
                                `<!DOCTYPE html><html><body style="margin:0;background:#000;display:flex;justify-content:center"><img src="${sessionScreenshotSrc}" style="max-width:100%;height:auto"></body></html>`,
                              );
                            }
                          }}
                        >
                          <ExternalLink className="w-3 h-3" /> Full Screen
                        </Button>
                      </div>
                    </div>
                    <div
                      className={
                        sessionBillImageZoomed
                          ? "overflow-auto cursor-zoom-out"
                          : "overflow-hidden cursor-zoom-in"
                      }
                    >
                      <img
                        src={sessionScreenshotSrc}
                        alt="Payment screenshot"
                        className="w-full object-contain transition-transform duration-200"
                        style={
                          sessionBillImageZoomed
                            ? {
                                maxHeight: "none",
                                transform: "scale(2)",
                                transformOrigin: "top center",
                                marginBottom: "100%",
                              }
                            : { maxHeight: "320px" }
                        }
                        onClick={() => setSessionBillImageZoomed((z) => !z)}
                        onError={() => {
                          if (viewingScreenshotSessionId !== null) {
                            setSessionScreenshots((prev) => {
                              const next = new Map(prev);
                              next.delete(viewingScreenshotSessionId);
                              return next;
                            });
                            setSessionScreenshotError({
                              sessionId: viewingScreenshotSessionId,
                              message: "Failed to render payment screenshot image",
                            });
                          }
                        }}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="rounded-lg border py-6 px-4 text-center space-y-3 text-muted-foreground">
                    <p className="text-xs">Screenshot unavailable.</p>
                    {viewingScreenshotSessionId !== null && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          void loadSessionScreenshot(viewingScreenshotSessionId, true)
                        }
                      >
                        <RotateCcw className="w-3.5 h-3.5 mr-1.5" />
                        Retry
                      </Button>
                    )}
                  </div>
                )}
              </div>

              <DialogFooter className="flex-col sm:flex-row gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  className="text-red-600 border-red-300 hover:bg-red-50 sm:mr-auto"
                  onClick={() =>
                    activeSession &&
                    void handleRejectSessionBill(activeSession.id)
                  }
                  disabled={
                    approvingBillSessionId !== null ||
                    rejectingBillSessionId !== null
                  }
                >
                  {rejectingBillSessionId === viewingScreenshotSessionId ? (
                    <>
                      <Loader2 className="w-3 h-3 animate-spin mr-1" />{" "}
                      Rejecting...
                    </>
                  ) : (
                    <>
                      <XCircle className="w-3 h-3 mr-1" /> Reject
                    </>
                  )}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setViewingScreenshotSessionId(null)}
                  disabled={
                    approvingBillSessionId !== null ||
                    rejectingBillSessionId !== null
                  }
                >
                  Close
                </Button>
                {!activeBill?.phoneMismatch && (
                  <Button
                    size="sm"
                    className="bg-green-600 hover:bg-green-700 text-white"
                    onClick={() =>
                      activeSession &&
                      void handleApproveSessionBill(activeSession.id)
                    }
                    disabled={
                      approvingBillSessionId !== null ||
                      rejectingBillSessionId !== null
                    }
                  >
                    {approvingBillSessionId === viewingScreenshotSessionId ? (
                      <>
                        <Loader2 className="w-3 h-3 animate-spin mr-1" />{" "}
                        Approving...
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-3 h-3 mr-1" /> Approve
                        Payment
                      </>
                    )}
                  </Button>
                )}
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      })()}

      {/* ── View Bill Modal ────────────────────────────────────────────────── */}
      {(() => {
        const billSession =
          viewingBillSessionId !== null
            ? (sessions.find((s) => s.id === viewingBillSessionId) ?? null)
            : null;
        const bill = billSession?.bill ?? null;

        const allItems = (billSession?.orders ?? []).flatMap((o) =>
          (o.items ?? []).map((item) => ({ ...item, orderId: o.id })),
        );

        const statusLabel: Record<string, { label: string; color: string }> = {
          generated: {
            label: "Bill Ready",
            color: "bg-emerald-100 text-emerald-700 border-emerald-200",
          },
          sent: {
            label: "Bill Sent",
            color: "bg-sky-100 text-sky-700 border-sky-200",
          },
          awaiting_verification: {
            label: "Awaiting Verification",
            color: "bg-violet-100 text-violet-700 border-violet-200",
          },
          paid: {
            label: "Paid",
            color: "bg-green-100 text-green-700 border-green-200",
          },
          cancelled: {
            label: "Cancelled",
            color: "bg-red-100 text-red-700 border-red-200",
          },
        };
        const statusInfo = bill
          ? (statusLabel[bill.status] ?? statusLabel.generated)
          : null;

        return (
          <Dialog
            open={!!billSession}
            onOpenChange={(open) => {
              if (!open) setViewingBillSessionId(null);
            }}
          >
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  <FileText className="w-4 h-4 shrink-0 text-muted-foreground" />
                  {bill ? `Bill ${bill.billNumber}` : "Bill"}
                </DialogTitle>
              </DialogHeader>

              {billSession && bill && (
                <div className="space-y-4 py-1">
                  {/* Session + status row */}
                  <div className="flex items-center justify-between">
                    <div className="text-sm text-muted-foreground">
                      {billSession.sessionType === "takeaway" ? (
                        <span className="flex items-center gap-1.5">
                          <ShoppingBag className="w-3.5 h-3.5" />
                          Takeaway
                          {billSession.customerPhone && (
                            <span className="font-mono text-xs">
                              · +{billSession.customerPhone}
                            </span>
                          )}
                        </span>
                      ) : (
                        <span className="flex items-center gap-1.5">
                          <UtensilsCrossed className="w-3.5 h-3.5" />
                          {(() => {
                            const { prefix, label } =
                              deriveSessionTableLabel(billSession);
                            return [prefix, label].filter(Boolean).join(" ");
                          })()}
                        </span>
                      )}
                    </div>
                    {statusInfo && (
                      <span
                        className={cn(
                          "text-xs px-2 py-0.5 rounded-full border font-medium",
                          statusInfo.color,
                        )}
                      >
                        {statusInfo.label}
                      </span>
                    )}
                  </div>

                  {/* Timestamps */}
                  <div className="text-xs text-muted-foreground space-y-0.5">
                    <div>
                      Generated:{" "}
                      {new Date(bill.createdAt).toLocaleString("en-IN", {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </div>
                    {bill.sentAt && (
                      <div>
                        Sent:{" "}
                        {new Date(bill.sentAt).toLocaleString("en-IN", {
                          dateStyle: "medium",
                          timeStyle: "short",
                        })}
                      </div>
                    )}
                  </div>

                  {/* Itemized list */}
                  <div className="rounded-lg border border-border overflow-hidden">
                    <div className="bg-muted/40 px-3 py-2 flex items-center justify-between">
                      <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                        Item
                      </span>
                      <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                        Amount
                      </span>
                    </div>
                    <div className="divide-y divide-border">
                      {allItems.length === 0 ? (
                        <div className="px-3 py-3 text-xs text-muted-foreground text-center">
                          No items found
                        </div>
                      ) : (
                        allItems.map((item, i) => (
                          <div
                            key={i}
                            className="px-3 py-2 flex items-center justify-between gap-2"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <div
                                className={cn(
                                  "w-2.5 h-2.5 rounded-sm border shrink-0",
                                  item.isVeg
                                    ? "border-green-600 bg-green-50"
                                    : "border-red-600 bg-red-50",
                                )}
                              />
                              <span className="text-sm truncate">
                                {item.name}
                              </span>
                              {item.quantity > 1 && (
                                <span className="text-xs text-muted-foreground shrink-0">
                                  × {item.quantity}
                                </span>
                              )}
                            </div>
                            <span className="text-sm font-medium shrink-0">
                              ₹
                              {(Number(item.unitPrice) * item.quantity).toFixed(
                                2,
                              )}
                            </span>
                          </div>
                        ))
                      )}
                    </div>

                    {/* Subtotals */}
                    <div className="border-t border-border bg-muted/20 divide-y divide-border/60">
                      <div className="px-3 py-1.5 flex justify-between text-xs text-muted-foreground">
                        <span>Subtotal</span>
                        <span>₹{Number(bill.subtotal).toFixed(2)}</span>
                      </div>
                      {Number(bill.tax) > 0 && (
                        <div className="px-3 py-1.5 flex justify-between text-xs text-muted-foreground">
                          <span>Tax</span>
                          <span>₹{Number(bill.tax).toFixed(2)}</span>
                        </div>
                      )}
                      <div className="px-3 py-2 flex justify-between font-semibold text-sm">
                        <span>Total</span>
                        <span>₹{Number(bill.total).toFixed(2)}</span>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <DialogFooter>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setViewingBillSessionId(null)}
                >
                  Close
                </Button>
                {bill &&
                  (bill.status === "generated" || bill.status === "sent") && (
                    <Button
                      size="sm"
                      className="bg-green-600 hover:bg-green-700 text-white"
                      onClick={() => {
                        setViewingBillSessionId(null);
                        void handleSendSessionBill(billSession!.id);
                      }}
                      disabled={sendingBillSessionId === billSession?.id}
                    >
                      {sendingBillSessionId === billSession?.id ? (
                        <Loader2 className="w-3 h-3 mr-1.5 animate-spin" />
                      ) : (
                        <Send className="w-3 h-3 mr-1.5" />
                      )}
                      {bill.status === "sent" ? "Resend Bill" : "Send Bill"}
                    </Button>
                  )}
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      })()}

      {/* ── Incomplete Orders Modal ────────────────────────────────────────── */}
      {/* Shown when Generate Bill is clicked before all session orders are completed */}
      <Dialog
        open={!!incompleteOrdersModal}
        onOpenChange={(open) => {
          if (!open) setIncompleteOrdersModal(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-amber-700">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              Cannot Generate Bill
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-1">
            <p className="text-sm text-muted-foreground">
              All orders in this session must be marked{" "}
              <span className="font-semibold text-foreground">Completed</span>{" "}
              before generating a bill.
            </p>
            {incompleteOrdersModal && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 divide-y divide-amber-200">
                <div className="px-3 py-2">
                  <p className="text-xs font-semibold text-amber-800">
                    Incomplete Orders
                  </p>
                </div>
                {incompleteOrdersModal.orders.map((o) => {
                  const cfg = STATUS_CONFIG[o.status] ?? STATUS_CONFIG.ordered;
                  return (
                    <div
                      key={o.id}
                      className="px-3 py-2 flex items-center justify-between"
                    >
                      <span className="text-sm font-medium text-amber-900">
                        Order #{o.id}
                      </span>
                      <span
                        className={cn(
                          "text-xs px-2 py-0.5 rounded-full border font-medium",
                          cfg.color,
                        )}
                      >
                        {cfg.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button size="sm" onClick={() => setIncompleteOrdersModal(null)}>
              Got it
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Manual Attach Screenshot ──────────────────────────────────── */}
      <Dialog
        open={attachEntry !== null}
        onOpenChange={(open) => {
          if (!open) { setAttachEntry(null); setAttachBillId(null); setAttachConfirmReplace(false); }
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Link2 className="w-4 h-4 text-violet-600 shrink-0" />
              Manually Attach Screenshot
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-4 py-1">
            {attachConfirmReplace && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 flex gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>This session already has a payment screenshot. Attaching will replace it — this is irreversible.</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label className="text-sm font-medium">Select Session Bill</label>
              {availableBillsForAttach.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No open session bills available. Bills must be in <span className="font-medium">Sent</span> or <span className="font-medium">Awaiting Verification</span> status.
                </p>
              ) : (
                <select
                  className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                  value={attachBillId ?? ""}
                  onChange={(e) => {
                    setAttachBillId(e.target.value ? parseInt(e.target.value, 10) : null);
                    setAttachConfirmReplace(false);
                  }}
                >
                  <option value="">Select a session…</option>
                  {availableBillsForAttach.map((b) => (
                    <option key={b.billId} value={b.billId}>
                      {[b.tableLabel.prefix, b.tableLabel.label].filter(Boolean).join(" ")} — {b.billNumber} — ₹{Number(b.total).toFixed(2)}
                      {b.billStatus === "awaiting_verification" ? " (has screenshot)" : ""}
                    </option>
                  ))}
                </select>
              )}
            </div>

            {attachEntry && (
              <div className="rounded-lg bg-muted/50 border border-border px-3 py-2 text-xs text-muted-foreground space-y-0.5">
                <div>Screenshot from: {new Date(attachEntry.receivedAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</div>
                {attachEntry.senderPhone && <div>Sender phone: <span className="font-mono">{attachEntry.senderPhone}</span></div>}
              </div>
            )}
          </div>

          <DialogFooter className="gap-2">
            <Button
              size="sm" variant="outline"
              onClick={() => { setAttachEntry(null); setAttachBillId(null); setAttachConfirmReplace(false); }}
            >
              Cancel
            </Button>
            {attachBillId && (
              <Button
                size="sm"
                className="bg-violet-600 hover:bg-violet-700 text-white"
                onClick={() => void handleManualAttach()}
                disabled={attachLoading}
              >
                {attachLoading
                  ? <><Loader2 className="w-3 h-3 animate-spin mr-1" /> Attaching…</>
                  : attachConfirmReplace
                  ? <><AlertTriangle className="w-3 h-3 mr-1" /> Confirm Replace</>
                  : <><Link2 className="w-3 h-3 mr-1" /> Attach Screenshot</>}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Archive Confirmation Modal ─────────────────────────────── */}
      <Dialog
        open={archiveConfirmEntry !== null}
        onOpenChange={(open) => {
          if (!open) setArchiveConfirmEntry(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-foreground">
              <Archive className="w-4 h-4 text-amber-600 shrink-0" />
              Archive Screenshot
            </DialogTitle>
          </DialogHeader>

          <div className="space-y-3 py-1 text-sm text-muted-foreground">
            <p>
              Are you sure you want to archive{" "}
              <strong className="text-foreground">
                Screenshot #{archiveConfirmEntry?.id}
              </strong>
              ?
            </p>
            <p className="text-xs text-muted-foreground bg-muted/50 p-2.5 rounded-lg border border-border">
              This will hide it from the active screenshot list and move it to the <strong>Archived / Removed</strong> tab. The original media file remains stored until the standard 30-day retention window expires. You can restore it at any time.
            </p>
          </div>

          <DialogFooter className="gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => setArchiveConfirmEntry(null)}
              disabled={archivingInboxId !== null}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              className="bg-amber-600 hover:bg-amber-700 text-white"
              onClick={() => {
                if (archiveConfirmEntry) {
                  void handleArchiveScreenshot(archiveConfirmEntry);
                }
              }}
              disabled={archivingInboxId !== null}
            >
              {archivingInboxId !== null ? (
                <>
                  <Loader2 className="w-3 h-3 animate-spin mr-1" />
                  Archiving…
                </>
              ) : (
                <>
                  <Archive className="w-3 h-3 mr-1" />
                  Archive Screenshot
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Read-Only Phone Search Order Inspection Modal ──────────── */}
      <Dialog
        open={inspectedPhoneOrder !== null}
        onOpenChange={(open) => {
          if (!open) setInspectedPhoneOrder(null);
        }}
      >
        <DialogContent className="sm:max-w-[520px] max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FileText className="w-4 h-4 text-sky-600" />
              Order #{inspectedPhoneOrder?.id} (Read-Only)
            </DialogTitle>
          </DialogHeader>
          {inspectedPhoneOrder && (
            <div className="space-y-3 text-xs">
              <div className="bg-muted/40 border border-border rounded-lg p-3 space-y-1">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Customer</span>
                  <span className="font-semibold">
                    {inspectedPhoneOrder.customerName} (
                    <span className="font-mono">
                      {inspectedPhoneOrder.customerPhone
                        ? `+${inspectedPhoneOrder.customerPhone}`
                        : inspectedPhoneOrder.customerPhoneMasked}
                    </span>
                    )
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Mode</span>
                  <span className="font-medium capitalize">
                    {inspectedPhoneOrder.orderMode.replace(/_/g, " ")}
                    {inspectedPhoneOrder.roomNumber ? ` · Room ${inspectedPhoneOrder.roomNumber}` : ""}
                    {inspectedPhoneOrder.tableNumber ? ` · ${inspectedPhoneOrder.tableNumber}` : ""}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Order Status</span>
                  <span className="font-medium capitalize">{inspectedPhoneOrder.status.replace(/_/g, " ")}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Payment</span>
                  <span className="font-medium capitalize">
                    {inspectedPhoneOrder.paymentStatus.replace(/_/g, " ")}
                    {inspectedPhoneOrder.paymentMethod ? ` (${inspectedPhoneOrder.paymentMethod})` : ""}
                  </span>
                </div>
                {inspectedPhoneOrder.sessionBill && (
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Session Bill</span>
                    <span className="font-mono">
                      {inspectedPhoneOrder.sessionBill.billNumber} · {inspectedPhoneOrder.sessionBill.status} · ₹
                      {inspectedPhoneOrder.sessionBill.total}
                    </span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Placed At</span>
                  <span>{new Date(inspectedPhoneOrder.createdAt).toLocaleString("en-IN")}</span>
                </div>
              </div>

              <div className="border border-border rounded-lg divide-y divide-border">
                {inspectedPhoneOrder.items.map((it) => (
                  <div key={it.id} className="px-3 py-2 flex justify-between items-center">
                    <span>
                      {it.quantity}× {it.name}
                    </span>
                    <span className="font-semibold">₹{it.unitPrice * it.quantity}</span>
                  </div>
                ))}
                <div className="px-3 py-2 bg-muted/30 flex justify-between font-bold">
                  <span>
                    Total (Subtotal ₹{inspectedPhoneOrder.subtotal} + Tax ₹{inspectedPhoneOrder.tax})
                  </span>
                  <span>₹{inspectedPhoneOrder.total}</span>
                </div>
              </div>

              {inspectedPhoneOrder.notes && (
                <p className="text-muted-foreground italic">Note: {inspectedPhoneOrder.notes}</p>
              )}

              <div className="border border-border rounded-lg p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold flex items-center gap-1.5">
                    <Camera className="w-3.5 h-3.5 text-violet-600" />
                    Payment Screenshot
                  </span>
                  {phoneOrderScreenshotUrl && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => setPhoneOrderScreenshotZoomed((z) => !z)}
                    >
                      {phoneOrderScreenshotZoomed ? (
                        <>
                          <ZoomOut className="w-3 h-3 mr-1" /> Fit
                        </>
                      ) : (
                        <>
                          <ZoomIn className="w-3 h-3 mr-1" /> Zoom
                        </>
                      )}
                    </Button>
                  )}
                </div>

                {!inspectedPhoneOrder.hasScreenshot ? (
                  <div className="flex items-center gap-2 text-muted-foreground py-2">
                    <ImageOff className="w-4 h-4 shrink-0" />
                    <span>No payment screenshot attached to this order.</span>
                  </div>
                ) : phoneOrderScreenshotLoading ? (
                  <div className="flex items-center justify-center gap-2 py-6 text-muted-foreground">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Loading payment screenshot…</span>
                  </div>
                ) : phoneOrderScreenshotError ? (
                  <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-center space-y-2">
                    <p className="text-destructive">{phoneOrderScreenshotError}</p>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => void fetchPhoneOrderScreenshot(inspectedPhoneOrder.id)}
                    >
                      <RotateCcw className="w-3 h-3 mr-1" /> Retry
                    </Button>
                  </div>
                ) : phoneOrderScreenshotUrl ? (
                  <div className={cn("overflow-auto rounded-md border border-border bg-black/5", phoneOrderScreenshotZoomed ? "max-h-[70vh]" : "max-h-64")}>
                    <img
                      src={phoneOrderScreenshotUrl}
                      alt={`Payment screenshot for order #${inspectedPhoneOrder.id}`}
                      className={cn(
                        "mx-auto cursor-pointer transition-all",
                        phoneOrderScreenshotZoomed ? "w-auto max-w-none" : "w-full object-contain max-h-64",
                      )}
                      onClick={() => setPhoneOrderScreenshotZoomed((z) => !z)}
                      onError={() => {
                        setPhoneOrderScreenshotUrl(null);
                        setPhoneOrderScreenshotError("Failed to decode payment screenshot image.");
                      }}
                    />
                  </div>
                ) : null}
              </div>
            </div>
          )}
          <DialogFooter>
            <Button size="sm" variant="outline" onClick={() => setInspectedPhoneOrder(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      </div>
    </AppShell>
  );
}
