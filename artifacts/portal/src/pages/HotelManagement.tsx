import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { apiFetch, API_BASE, resolveImageUrl } from "@/lib/api";
import { formatSingleTableLabel } from "@/lib/tableLabel";
import { useAuth } from "@/contexts/AuthContext";
import type {
  AmenityRequestStatus,
  HotelAmenityRequest,
  HotelComplimentaryAmenity,
  HotelOverviewResponse,
  HotelStayRecord,
  HotelStayDetailResponse,
  HotelRevenueAnalytics,
  StayCheckoutSummaryResponse,
  ConfirmHotelCheckoutResponse,
  HotelActiveSessionsResponse,
  HotelActivationInviteResponse,
  HotelPinResetDispatchResponse,
  HotelPinStatusResponse,
} from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  BedDouble,
  Plus,
  Trash2,
  Loader2,
  QrCode,
  Copy,
  Check,
  Lock,
  Unlock,
  ArrowRightLeft,
  LogIn,
  LogOut,
  Receipt,
  IndianRupee,
  BarChart3,
  Settings2,
  Eye,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Pencil,
  RefreshCw,
  Sparkles,
  ClipboardList,
  ImagePlus,
  ImageOff,
  KeyRound,
  Search,
  History,
  ExternalLink,
  MessageSquare,
  ShieldCheck,
  ShieldAlert,
  Send,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { QRCodeCanvas } from "qrcode.react";

type HotelTab = "stays" | "history" | "amenities" | "requests" | "analytics" | "settings";
type AnalyticsRange = "today" | "yesterday" | "7days" | "30days" | "all" | "custom";

function formatCurrency(val: number | null | undefined) {
  return `₹${Number(val ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

function formatDateTime(iso: string | null | undefined) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatPinStatusBadge(pinStatus?: string | null): { label: string; className: string } {
  switch (pinStatus) {
    case "linked":
      return { label: "PIN Active", className: "bg-emerald-50 text-emerald-700 border-emerald-200" };
    case "invitation_pending":
      return { label: "Invitation Pending", className: "bg-sky-50 text-sky-700 border-sky-200" };
    case "reset_requested":
      return { label: "Reset Requested", className: "bg-amber-50 text-amber-800 border-amber-200" };
    case "reset_link_sent":
    case "reset_pending":
      return { label: "Reset Link Sent", className: "bg-indigo-50 text-indigo-700 border-indigo-200" };
    case "reset_link_revoked":
      return { label: "Reset Link Revoked", className: "bg-orange-50 text-orange-800 border-orange-200" };
    case "revoked":
      return { label: "PIN Revoked", className: "bg-red-50 text-red-700 border-red-200" };
    case "expired":
      return { label: "PIN Expired", className: "bg-slate-100 text-slate-600 border-slate-200" };
    default:
      return { label: "Not Linked", className: "bg-slate-100 text-slate-700 border-slate-200" };
  }
}

function formatChannelLabel(channel?: string | null): string {
  switch (channel) {
    case "whatsapp_bridge":
      return "WhatsApp Bridge";
    case "whatsapp_share":
      return "WhatsApp Share Link";
    case "bitebend_messaging":
      return "Bitebend Messaging";
    default:
      return channel ?? "—";
  }
}

function formatActionLabel(action: string): string {
  switch (action) {
    case "check_in":
      return "Guest Checked In";
    case "check_out":
      return "Guest Checked Out";
    case "forced_check_out":
      return "Forced Check-Out";
    case "room_phone_locked":
      return "Room Phone Locked";
    case "room_phone_unlocked":
      return "Room Phone Unlocked";
    case "room_reassigned":
      return "Room Reassigned";
    case "combined_food_settlement":
      return "Combined Stay Settlement";
    case "consolidated_checkout_completed":
      return "Consolidated Checkout Completed";
    case "checkout_payment_pending":
      return "Checkout Payment Recorded (Pending)";
    case "checkout_payment_failed":
      return "Checkout Payment Failed";
    case "pin_activation_invite_created":
      return "Room PIN Activation Link Prepared";
    case "pin_activation_invite_revoked":
      return "Room PIN Activation Link Revoked";
    case "room_pin_activated":
      return "Room PIN Activated";
    case "room_pin_forgot_requested":
      return "Forgot Room PIN Requested";
    case "room_pin_reset_link_sent":
      return "Room PIN Reset Link Sent";
    case "room_pin_reset_completed":
      return "Room PIN Reset Completed";
    case "room_pin_changed":
      return "Room PIN Changed by Guest";
    case "room_pin_revoked":
      return "Room PIN Revoked";
    case "room_pin_expired_checkout":
      return "Room PIN Expired at Checkout";
    default:
      return action.replace(/_/g, " ");
  }
}

export default function HotelManagement() {
  const { user, refresh } = useAuth();
  const isHotelOwner = user?.businessType === "hotel";
  const [activeTab, setActiveTab] = useState<HotelTab>("stays");
  const [overview, setOverview] = useState<HotelOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  // Common QR copy state
  const [copiedQr, setCopiedQr] = useState(false);

  // Hotel settings saving
  const [savingSettings, setSavingSettings] = useState(false);

  // Active Room Sessions filters & pagination
  const [staySearchQ, setStaySearchQ] = useState("");
  const [stayFloorFilter, setStayFloorFilter] = useState<string>("all");
  const [stayPaymentFilter, setStayPaymentFilter] = useState<"all" | "paid" | "pending">("all");
  const [stayPinFilter, setStayPinFilter] = useState<string>("all");
  const [activePage, setActivePage] = useState(1);
  const [activeSessionsRes, setActiveSessionsRes] = useState<HotelActiveSessionsResponse | null>(null);
  const [staysLoading, setStaysLoading] = useState(false);

  // Stay History filters & pagination
  const [historySearchQ, setHistorySearchQ] = useState("");
  const [historyFloorFilter, setHistoryFloorFilter] = useState<string>("all");
  const [historyPage, setHistoryPage] = useState(1);
  const [historyRes, setHistoryRes] = useState<HotelActiveSessionsResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);

  // PIN lifecycle actions & modals
  const [pinActionBusyKey, setPinActionBusyKey] = useState<string | null>(null);
  const [inviteShareModal, setInviteShareModal] = useState<HotelActivationInviteResponse | null>(null);
  const [copiedInviteField, setCopiedInviteField] = useState<"url" | "msg" | null>(null);
  const [pinStatusModalData, setPinStatusModalData] = useState<HotelPinStatusResponse | null>(null);
  const [pinStatusLoading, setPinStatusLoading] = useState(false);

  // Check-in dialog
  const [checkInOpen, setCheckInOpen] = useState(false);
  const [checkInRoomId, setCheckInRoomId] = useState<string>("");
  const [checkInPhone, setCheckInPhone] = useState("");
  const [checkInGuestName, setCheckInGuestName] = useState("");
  const [checkInPhoneLock, setCheckInPhoneLock] = useState(true);
  const [checkInNotes, setCheckInNotes] = useState("");
  const [checkingIn, setCheckingIn] = useState(false);

  // Stay detail modal
  const [detailStayId, setDetailStayId] = useState<number | null>(null);
  const [stayDetail, setStayDetail] = useState<HotelStayDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Reassign room modal
  const [reassignStay, setReassignStay] = useState<HotelStayRecord | null>(null);
  const [reassignTargetRoomId, setReassignTargetRoomId] = useState<string>("");
  const [reassigning, setReassigning] = useState(false);

  // Checkout confirmation modal (handles 409 UNSETTLED_STAY_OBLIGATIONS fallback)
  const [checkoutTarget, setCheckoutTarget] = useState<{
    stay: HotelStayRecord;
    conflictMessage?: string;
  } | null>(null);
  const [checkingOut, setCheckingOut] = useState(false);

  // Consolidated Checkout Modal (/checkout-summary + /checkout/confirm)
  const [consolidatedStay, setConsolidatedStay] = useState<HotelStayRecord | null>(null);
  const [checkoutSummary, setCheckoutSummary] = useState<StayCheckoutSummaryResponse | null>(null);
  const [checkoutSummaryLoading, setCheckoutSummaryLoading] = useState(false);
  const [checkoutIdempotencyKey, setCheckoutIdempotencyKey] = useState("");
  const [checkoutPaymentMethod, setCheckoutPaymentMethod] = useState("cash");
  const [checkoutPaymentStatus, setCheckoutPaymentStatus] = useState<
    "paid" | "pending" | "awaiting_verification" | "failed"
  >("paid");
  const [checkoutPaymentRef, setCheckoutPaymentRef] = useState("");
  const [checkoutNotes, setCheckoutNotes] = useState("");
  const [confirmingCheckout, setConfirmingCheckout] = useState(false);

  // Lock busy id
  const [togglingLockId, setTogglingLockId] = useState<number | null>(null);

  // Analytics state
  const [analyticsRange, setAnalyticsRange] = useState<AnalyticsRange>("30days");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [analytics, setAnalytics] = useState<HotelRevenueAnalytics | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);

  // Complimentary amenities & room requests state
  const [amenities, setAmenities] = useState<HotelComplimentaryAmenity[]>([]);
  const [amenitiesLoading, setAmenitiesLoading] = useState(false);
  const [amenityDialogOpen, setAmenityDialogOpen] = useState(false);
  const [editingAmenity, setEditingAmenity] = useState<HotelComplimentaryAmenity | null>(null);
  const [amenityName, setAmenityName] = useState("");
  const [amenityDescription, setAmenityDescription] = useState("");
  const [amenityMaxQty, setAmenityMaxQty] = useState("2");
  const [amenityDisplayOrder, setAmenityDisplayOrder] = useState("0");
  const [amenityIsActive, setAmenityIsActive] = useState(true);
  const [amenityImageUrl, setAmenityImageUrl] = useState<string | null>(null);
  const [amenityUploading, setAmenityUploading] = useState(false);
  const [savingAmenity, setSavingAmenity] = useState(false);
  const amenityFileRef = useRef<HTMLInputElement>(null);

  const [amenityRequests, setAmenityRequests] = useState<HotelAmenityRequest[]>([]);
  const [amenityRequestsLoading, setAmenityRequestsLoading] = useState(false);
  const [requestStatusFilter, setRequestStatusFilter] = useState<AmenityRequestStatus | "all">("all");
  const [updatingRequestIds, setUpdatingRequestIds] = useState<Set<number>>(() => new Set());
  const updatingRequestIdsRef = useRef<Set<number>>(new Set());

  const loadOverview = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    else setRefreshing(true);
    try {
      const data = await apiFetch<HotelOverviewResponse>("/owner/hotel/overview");
      setOverview(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load hotel overview");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  const loadStays = useCallback(async () => {
    setStaysLoading(true);
    try {
      const params = new URLSearchParams();
      params.set("page", String(activePage));
      params.set("pageSize", "12");
      if (stayFloorFilter !== "all") params.set("floorId", stayFloorFilter);
      if (stayPaymentFilter !== "all") params.set("paymentStatus", stayPaymentFilter);
      if (stayPinFilter !== "all") params.set("pinStatus", stayPinFilter);
      if (staySearchQ.trim()) params.set("q", staySearchQ.trim());
      const data = await apiFetch<HotelActiveSessionsResponse>(
        `/owner/hotel/active-sessions?${params.toString()}`,
      );
      setActiveSessionsRes(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load active room sessions");
    } finally {
      setStaysLoading(false);
    }
  }, [activePage, stayFloorFilter, stayPaymentFilter, stayPinFilter, staySearchQ]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const params = new URLSearchParams();
      params.set("page", String(historyPage));
      params.set("pageSize", "12");
      if (historyFloorFilter !== "all") params.set("floorId", historyFloorFilter);
      if (historySearchQ.trim()) params.set("q", historySearchQ.trim());
      const data = await apiFetch<HotelActiveSessionsResponse>(
        `/owner/hotel/stays/history?${params.toString()}`,
      );
      setHistoryRes(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load stay history");
    } finally {
      setHistoryLoading(false);
    }
  }, [historyPage, historyFloorFilter, historySearchQ]);

  const loadAmenities = useCallback(async () => {
    setAmenitiesLoading(true);
    try {
      const data = await apiFetch<HotelComplimentaryAmenity[]>("/owner/hotel/amenities");
      setAmenities(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load complimentary amenities");
    } finally {
      setAmenitiesLoading(false);
    }
  }, []);

  const loadAmenityRequests = useCallback(async (silent = false) => {
    if (!silent) setAmenityRequestsLoading(true);
    try {
      const params = new URLSearchParams();
      if (requestStatusFilter !== "all") params.set("status", requestStatusFilter);
      const data = await apiFetch<HotelAmenityRequest[]>(
        `/owner/hotel/amenity-requests?${params.toString()}`,
      );
      setAmenityRequests(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load room amenity requests");
    } finally {
      if (!silent) setAmenityRequestsLoading(false);
    }
  }, [requestStatusFilter]);

  const loadAnalytics = useCallback(async (range: AnalyticsRange, from?: string, to?: string) => {
    setAnalyticsLoading(true);
    try {
      const params = new URLSearchParams({ dateRange: range });
      if (range === "custom" && from && to) {
        params.set("from", from);
        params.set("to", to);
      }
      const data = await apiFetch<HotelRevenueAnalytics>(`/owner/hotel/analytics?${params.toString()}`);
      setAnalytics(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load hotel analytics");
    } finally {
      setAnalyticsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isHotelOwner) {
      void loadOverview(false);
    } else {
      setLoading(false);
    }
  }, [isHotelOwner, loadOverview]);

  useEffect(() => {
    if (isHotelOwner && overview?.businessType === "hotel") {
      void loadStays();
      void loadAmenities();
      void loadAmenityRequests();
    }
  }, [isHotelOwner, overview?.businessType, loadStays, loadAmenities, loadAmenityRequests]);

  useEffect(() => {
    if (isHotelOwner && overview?.businessType === "hotel" && activeTab === "history") {
      void loadHistory();
    }
  }, [isHotelOwner, overview?.businessType, activeTab, loadHistory]);

  useEffect(() => {
    if (isHotelOwner && activeTab === "analytics" && analyticsRange !== "custom") {
      void loadAnalytics(analyticsRange);
    }
  }, [isHotelOwner, activeTab, analyticsRange, loadAnalytics]);

  const refreshAll = useCallback(async () => {
    await Promise.all([
      loadOverview(true),
      loadStays(),
      loadHistory(),
      loadAmenities(),
      loadAmenityRequests(),
    ]);
    if (activeTab === "analytics" && analyticsRange !== "custom") {
      await loadAnalytics(analyticsRange);
    }
  }, [loadOverview, loadStays, loadHistory, loadAmenities, loadAmenityRequests, activeTab, analyticsRange, loadAnalytics]);

  const openStayDetail = async (stayId: number) => {
    setDetailStayId(stayId);
    setStayDetail(null);
    setDetailLoading(true);
    try {
      const detail = await apiFetch<HotelStayDetailResponse>(`/owner/hotel/stays/${stayId}`);
      setStayDetail(detail);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load stay details");
      setDetailStayId(null);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleUpdateSettings = async (patch: {
    businessType?: "restaurant" | "hotel";
    hotelOrderHandlingMode?: "combined" | "separate";
  }) => {
    setSavingSettings(true);
    try {
      await apiFetch("/owner/hotel/settings", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      if (patch.businessType === "restaurant") {
        setOverview(null);
        await refresh();
      } else {
        await Promise.all([refresh(), loadOverview(true)]);
      }
      toast.success("Hotel settings updated");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update settings");
    } finally {
      setSavingSettings(false);
    }
  };

  const handleCopyCommonQr = async () => {
    if (!overview?.commonQrUrl) return;
    await navigator.clipboard.writeText(overview.commonQrUrl);
    setCopiedQr(true);
    toast.success("Common Hotel QR link copied");
    setTimeout(() => setCopiedQr(false), 2000);
  };

  // Guest Room PIN Lifecycle Actions (never returns raw PINs; separated WhatsApp activation vs Messaging reset)
  const handleSendActivationInvite = async (stayId: number) => {
    setPinActionBusyKey(`invite:${stayId}`);
    try {
      const res = await apiFetch<HotelActivationInviteResponse>(
        `/owner/hotel/stays/${stayId}/pin/activation-invite`,
        { method: "POST" },
      );
      setInviteShareModal(res);
      toast.success(
        res.deliveredViaBridge
          ? `Activation link sent via WhatsApp Bridge for Room ${res.roomNumber}`
          : `WhatsApp activation link prepared for Room ${res.roomNumber}`,
      );
      await loadStays();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to prepare activation invite");
    } finally {
      setPinActionBusyKey(null);
    }
  };

  const handleRevokeActivationInvite = async (stayId: number) => {
    setPinActionBusyKey(`revoke-invite:${stayId}`);
    try {
      await apiFetch(`/owner/hotel/stays/${stayId}/pin/revoke-invite`, { method: "POST" });
      toast.success("Activation invite revoked");
      await loadStays();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to revoke activation invite");
    } finally {
      setPinActionBusyKey(null);
    }
  };

  const handleSendResetLink = async (stayId: number) => {
    setPinActionBusyKey(`send-reset:${stayId}`);
    try {
      const res = await apiFetch<HotelPinResetDispatchResponse>(
        `/owner/hotel/stays/${stayId}/pin/send-reset-link`,
        { method: "POST" },
      );
      toast.success("Secure PIN reset link sent to guest's linked Bitebend Messaging account");
      if (res.pinStatus) {
        await loadStays();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send PIN reset link");
    } finally {
      setPinActionBusyKey(null);
    }
  };

  const handleRevokeResetLink = async (stayId: number) => {
    setPinActionBusyKey(`revoke-reset:${stayId}`);
    try {
      await apiFetch(`/owner/hotel/stays/${stayId}/pin/revoke-reset-link`, { method: "POST" });
      toast.success("PIN reset link revoked");
      await loadStays();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to revoke PIN reset link");
    } finally {
      setPinActionBusyKey(null);
    }
  };

  const handleRevokePin = async (stay: HotelStayRecord) => {
    if (!confirm(`Revoke the active Room PIN for Room ${stay.roomNumber}?`)) return;
    setPinActionBusyKey(`revoke-pin:${stay.id}`);
    try {
      await apiFetch(`/owner/hotel/stays/${stay.id}/pin/revoke`, { method: "POST" });
      toast.success(`Room PIN revoked for Room ${stay.roomNumber}`);
      await loadStays();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to revoke Room PIN");
    } finally {
      setPinActionBusyKey(null);
    }
  };

  const handleOpenPinStatus = async (stayId: number) => {
    setPinStatusLoading(true);
    setPinStatusModalData(null);
    try {
      const data = await apiFetch<HotelPinStatusResponse>(`/owner/hotel/stays/${stayId}/pin/status`);
      setPinStatusModalData(data);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load PIN status");
    } finally {
      setPinStatusLoading(false);
    }
  };

  // Stay lifecycle
  const availableRoomsForCheckIn = useMemo(
    () => (overview?.rooms ?? []).filter((r) => r.isActive && !r.isOccupied),
    [overview?.rooms],
  );

  const openCheckInModal = (preselectRoomId?: number) => {
    const firstRoom = preselectRoomId ?? availableRoomsForCheckIn[0]?.id;
    setCheckInRoomId(firstRoom ? String(firstRoom) : "");
    setCheckInPhone("");
    setCheckInGuestName("");
    setCheckInPhoneLock(true);
    setCheckInNotes("");
    setCheckInOpen(true);
  };

  const handleCheckIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkInRoomId || !checkInPhone.trim()) return;
    setCheckingIn(true);
    try {
      await apiFetch("/owner/hotel/stays/check-in", {
        method: "POST",
        body: JSON.stringify({
          roomId: parseInt(checkInRoomId, 10),
          customerPhone: checkInPhone.trim(),
          guestName: checkInGuestName.trim() || undefined,
          roomPhoneLock: checkInPhoneLock,
          notes: checkInNotes.trim() || undefined,
        }),
      });
      toast.success("Guest checked in");
      setCheckInOpen(false);
      await refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Check-in failed");
    } finally {
      setCheckingIn(false);
    }
  };

  const handleToggleLock = async (stay: HotelStayRecord) => {
    setTogglingLockId(stay.id);
    try {
      await apiFetch(`/owner/hotel/stays/${stay.id}/lock`, {
        method: "PATCH",
        body: JSON.stringify({ roomPhoneLock: !stay.roomPhoneLock }),
      });
      toast.success(
        stay.roomPhoneLock
          ? `Room ${stay.roomNumber} unlocked for any verified phone`
          : `Room ${stay.roomNumber} locked to guest phone`,
      );
      await refreshAll();
      if (detailStayId === stay.id) {
        await openStayDetail(stay.id);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update phone lock");
    } finally {
      setTogglingLockId(null);
    }
  };

  const handleReassignRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reassignStay || !reassignTargetRoomId) return;
    setReassigning(true);
    try {
      await apiFetch(`/owner/hotel/stays/${reassignStay.id}/reassign-room`, {
        method: "PATCH",
        body: JSON.stringify({ targetRoomId: parseInt(reassignTargetRoomId, 10) }),
      });
      toast.success("Guest moved to new room");
      setReassignStay(null);
      await refreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Room reassignment failed");
    } finally {
      setReassigning(false);
    }
  };

  const createIdempotencyKey = (stayId: number) => {
    const suffix =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    return `checkout-${stayId}-${suffix}`;
  };

  const fetchCheckoutSummary = useCallback(async (stayId: number) => {
    setCheckoutSummaryLoading(true);
    try {
      const summary = await apiFetch<StayCheckoutSummaryResponse>(
        `/owner/hotel/stays/${stayId}/checkout-summary`,
      );
      setCheckoutSummary(summary);
      return summary;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load checkout summary");
      return null;
    } finally {
      setCheckoutSummaryLoading(false);
    }
  }, []);

  const openConsolidatedCheckout = async (stay: HotelStayRecord) => {
    setConsolidatedStay(stay);
    setCheckoutSummary(null);
    setCheckoutPaymentMethod("cash");
    setCheckoutPaymentStatus("paid");
    setCheckoutPaymentRef("");
    setCheckoutNotes("");
    setCheckoutIdempotencyKey(createIdempotencyKey(stay.id));
    await fetchCheckoutSummary(stay.id);
  };

  const handleConfirmConsolidatedCheckout = async () => {
    if (!consolidatedStay || !checkoutSummary) return;
    setConfirmingCheckout(true);
    try {
      const res = await apiFetch<ConfirmHotelCheckoutResponse>(
        `/owner/hotel/stays/${consolidatedStay.id}/checkout/confirm`,
        {
          method: "POST",
          body: JSON.stringify({
            idempotencyKey: checkoutIdempotencyKey || createIdempotencyKey(consolidatedStay.id),
            paymentMethod: checkoutPaymentMethod,
            paymentStatus: checkoutPaymentStatus,
            expectedTotal: checkoutSummary.totalOutstandingAmount,
            paymentReference: checkoutPaymentRef.trim() || undefined,
            notes: checkoutNotes.trim() || undefined,
          }),
        },
      );

      if (res.checkedOut) {
        const billTag = res.finalBillNumber ? ` (${res.finalBillNumber})` : "";
        toast.success(
          res.idempotentReplay
            ? `Room ${consolidatedStay.roomNumber} checkout already confirmed${billTag}`
            : `Room ${consolidatedStay.roomNumber} checked out${billTag} · Settled ${formatCurrency(res.settlement.settledAmount)}`,
        );
        setConsolidatedStay(null);
        if (detailStayId === consolidatedStay.id) setDetailStayId(null);
        await refreshAll();
      } else {
        toast.info(
          `Checkout payment recorded as '${res.settlement.status}'. Stay remains active until payment is paid.`,
        );
        // Prepare fresh key for subsequent paid confirmation
        setCheckoutIdempotencyKey(createIdempotencyKey(consolidatedStay.id));
        await Promise.all([fetchCheckoutSummary(consolidatedStay.id), refreshAll()]);
      }
    } catch (err: unknown) {
      const apiErr = err as { code?: string; message?: string };
      if (apiErr?.code === "STALE_CHECKOUT_SUMMARY") {
        toast.warning("Stay bills changed since opening checkout. Refreshed latest summary.");
        setCheckoutIdempotencyKey(createIdempotencyKey(consolidatedStay.id));
        await fetchCheckoutSummary(consolidatedStay.id);
      } else if (apiErr?.code === "IDEMPOTENCY_KEY_CONFLICT") {
        setCheckoutIdempotencyKey(createIdempotencyKey(consolidatedStay.id));
        toast.error(apiErr.message ?? "Payment attempt conflict. Please confirm again.");
      } else {
        toast.error(err instanceof Error ? err.message : "Checkout confirmation failed");
      }
    } finally {
      setConfirmingCheckout(false);
    }
  };

  const handleCheckout = async (stay: HotelStayRecord, force = false) => {
    setCheckingOut(true);
    try {
      await apiFetch(`/owner/hotel/stays/${stay.id}/checkout`, {
        method: "PATCH",
        body: JSON.stringify({ force }),
      });
      toast.success(
        force ? `Room ${stay.roomNumber} force checked out` : `Room ${stay.roomNumber} checked out`,
      );
      setCheckoutTarget(null);
      setConsolidatedStay(null);
      if (detailStayId === stay.id) setDetailStayId(null);
      await refreshAll();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Checkout failed";
      if (!force && (msg.includes("unsettled") || msg.includes("open food session"))) {
        setCheckoutTarget({ stay, conflictMessage: msg });
      } else {
        toast.error(msg);
      }
    } finally {
      setCheckingOut(false);
    }
  };

  // Complimentary Amenity Handlers
  const openAddAmenity = () => {
    setEditingAmenity(null);
    setAmenityName("");
    setAmenityDescription("");
    setAmenityMaxQty("2");
    setAmenityDisplayOrder(String(amenities.length));
    setAmenityIsActive(true);
    setAmenityImageUrl(null);
    setAmenityDialogOpen(true);
  };

  const openEditAmenity = (item: HotelComplimentaryAmenity) => {
    setEditingAmenity(item);
    setAmenityName(item.name);
    setAmenityDescription(item.description ?? "");
    setAmenityMaxQty(String(item.maxQuantity));
    setAmenityDisplayOrder(String(item.displayOrder));
    setAmenityIsActive(item.isActive);
    setAmenityImageUrl(item.imageUrl ?? null);
    setAmenityDialogOpen(true);
  };

  const handleUploadAmenityImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setAmenityUploading(true);
    try {
      const formData = new FormData();
      formData.append("image", file, file.name);
      const res = await fetch(`${API_BASE}/owner/upload-image`, {
        method: "POST",
        credentials: "include",
        body: formData,
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body as { error?: string }).error ?? "Image upload failed");
      }
      const data = (await res.json()) as { imageUrl: string };
      setAmenityImageUrl(data.imageUrl);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to upload image");
    } finally {
      setAmenityUploading(false);
    }
  };

  const handleSaveAmenity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!amenityName.trim()) return;
    const parsedMax = parseInt(amenityMaxQty, 10);
    const parsedOrder = parseInt(amenityDisplayOrder, 10);
    setSavingAmenity(true);
    try {
      const payload = {
        name: amenityName.trim(),
        description: amenityDescription.trim() || null,
        imageUrl: amenityImageUrl,
        maxQuantity: Number.isNaN(parsedMax) ? 2 : Math.min(20, Math.max(1, parsedMax)),
        displayOrder: Number.isNaN(parsedOrder) ? 0 : parsedOrder,
        isActive: amenityIsActive,
      };
      if (editingAmenity) {
        await apiFetch(`/owner/hotel/amenities/${editingAmenity.id}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        toast.success("Complimentary amenity updated");
      } else {
        await apiFetch("/owner/hotel/amenities", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        toast.success("Complimentary amenity added");
      }
      setAmenityDialogOpen(false);
      await loadAmenities();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save amenity");
    } finally {
      setSavingAmenity(false);
    }
  };

  const handleToggleAmenityActive = async (item: HotelComplimentaryAmenity) => {
    try {
      await apiFetch(`/owner/hotel/amenities/${item.id}`, {
        method: "PATCH",
        body: JSON.stringify({ isActive: !item.isActive }),
      });
      toast.success(item.isActive ? `${item.name} hidden from Room Service` : `${item.name} enabled for Room Service`);
      await loadAmenities();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update amenity");
    }
  };

  const handleDeleteAmenity = async (item: HotelComplimentaryAmenity) => {
    if (!confirm(`Delete "${item.name}"?`)) return;
    try {
      await apiFetch(`/owner/hotel/amenities/${item.id}`, { method: "DELETE" });
      toast.success("Amenity deleted");
      await loadAmenities();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Cannot delete amenity");
    }
  };

  const handleUpdateRequestStatus = async (reqId: number, status: AmenityRequestStatus) => {
    if (updatingRequestIdsRef.current.has(reqId)) return;
    updatingRequestIdsRef.current.add(reqId);
    setUpdatingRequestIds(new Set(updatingRequestIdsRef.current));
    try {
      const updated = await apiFetch<HotelAmenityRequest>(`/owner/hotel/amenity-requests/${reqId}/status`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      setAmenityRequests((prev) =>
        prev
          .map((item) => (item.id === reqId ? { ...item, ...updated, status: updated?.status ?? status } : item))
          .filter((item) => requestStatusFilter === "all" || item.status === requestStatusFilter),
      );
      toast.success(`Request marked ${status}`);
      await loadAmenityRequests(true);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update request status");
    } finally {
      updatingRequestIdsRef.current.delete(reqId);
      setUpdatingRequestIds(new Set(updatingRequestIdsRef.current));
    }
  };

  if (!isHotelOwner) {
    return (
      <AppShell>
        <div className="p-6 max-w-xl mx-auto mt-10 bg-card border border-border rounded-2xl text-center space-y-3">
          <BedDouble className="w-10 h-10 text-muted-foreground mx-auto" />
          <h1 className="text-xl font-bold text-foreground">Hotel Management Access Restricted</h1>
          <p className="text-sm text-muted-foreground">
            Hotel floors, rooms, check-ins, and consolidated stay billing are available only for hotel properties.
          </p>
        </div>
      </AppShell>
    );
  }

  if (loading) {
    return (
      <AppShell>
        <div className="flex items-center justify-center h-64">
          <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
        </div>
      </AppShell>
    );
  }

  const isHotel = overview?.businessType === "hotel";
  const isCombined = overview?.hotelOrderHandlingMode === "combined";

  return (
    <AppShell>
      <div className="p-4 md:p-6 lg:p-8 max-w-6xl mx-auto space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <BedDouble className="w-6 h-6 text-sky-600" />
              <h1 className="text-2xl font-bold">Hotel & Rooms</h1>
              <span
                className={cn(
                  "text-xs font-semibold px-2.5 py-0.5 rounded-full border",
                  isHotel
                    ? "bg-sky-50 text-sky-700 border-sky-200"
                    : "bg-slate-100 text-slate-600 border-slate-200",
                )}
              >
                {isHotel ? "Hotel Mode Active" : "Restaurant Mode"}
              </span>
            </div>
            <p className="text-sm text-muted-foreground mt-0.5">
              Manage floors, rooms, guest check-ins, room phone lock, combined settlement, and hotel revenue.
            </p>
          </div>

          <div className="flex items-center gap-2">
            {isHotel && (
              <Button
                size="sm"
                className="bg-sky-600 hover:bg-sky-700 text-white"
                onClick={() => openCheckInModal()}
                disabled={availableRoomsForCheckIn.length === 0}
              >
                <LogIn className="w-4 h-4 mr-1.5" />
                Check In Guest
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              onClick={() => void refreshAll()}
              disabled={refreshing}
            >
              <RefreshCw className={cn("w-4 h-4 mr-1.5", refreshing && "animate-spin")} />
              Refresh
            </Button>
          </div>
        </div>

        {/* If currently in Restaurant mode, show clear activation banner */}
        {!isHotel && (
          <div className="bg-sky-50 border border-sky-200 rounded-2xl p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-base font-bold text-sky-950">Enable Hotel Mode for This Property</h2>
              <p className="text-sm text-sky-800">
                Turn on Hotel Mode to configure floors, rooms, guest stay check-ins, room service ordering via your single common QR code, and combined stay settlement.
              </p>
            </div>
            <Button
              onClick={() => void handleUpdateSettings({ businessType: "hotel" })}
              disabled={savingSettings}
              className="bg-sky-600 hover:bg-sky-700 text-white shrink-0"
            >
              {savingSettings && <Loader2 className="w-4 h-4 animate-spin mr-1.5" />}
              Enable Hotel Mode
            </Button>
          </div>
        )}

        {isHotel && overview && (
          <>
            {/* Quick Summary KPI Row */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="bg-card border border-border rounded-xl p-4">
                <p className="text-xs text-muted-foreground font-medium">Active Room Sessions</p>
                <p className="text-2xl font-bold mt-1 text-sky-700">
                  {activeSessionsRes?.summaryCounts?.totalActive ?? overview.activeStays.length}
                </p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  {availableRoomsForCheckIn.length} of {overview.rooms.length} room{overview.rooms.length === 1 ? "" : "s"} vacant
                </p>
              </div>
              <div className="bg-card border border-border rounded-xl p-4">
                <p className="text-xs text-muted-foreground font-medium">Room PIN Active</p>
                <p className="text-2xl font-bold mt-1 text-emerald-700">
                  {activeSessionsRes?.summaryCounts?.pinLinkedCount ?? 0}
                </p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  {activeSessionsRes?.summaryCounts?.invitationPendingCount ?? 0} invite pending ·{" "}
                  {activeSessionsRes?.summaryCounts?.resetPendingCount ?? 0} reset pending
                </p>
              </div>
              <div className="bg-card border border-border rounded-xl p-4">
                <p className="text-xs text-muted-foreground font-medium">Order Handling</p>
                <p className="text-base font-bold mt-1.5 capitalize">
                  {overview.hotelOrderHandlingMode === "combined" ? "Combined Stay Bill" : "Separate Per-Order"}
                </p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  {isCombined ? "Front-desk settle & checkout" : "Immediate per-session billing"}
                </p>
              </div>
              <div className="bg-card border border-border rounded-xl p-4">
                <p className="text-xs text-muted-foreground font-medium">Pending Stay Dues</p>
                <p className="text-2xl font-bold mt-1 text-amber-700">
                  {formatCurrency(
                    overview.activeStays.reduce((sum, s) => sum + (s.summary?.pendingTotal ?? 0), 0),
                  )}
                </p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  {activeSessionsRes?.summaryCounts?.unsettledStaysCount ?? 0} stay(s) with balance due
                </p>
              </div>
            </div>

            {/* Section Tabs (Floors & Rooms inventory lives in Spaces & QR) */}
            <div className="flex flex-wrap gap-1.5 bg-muted p-1 rounded-xl w-fit">
              {(
                [
                  {
                    key: "stays",
                    label: (() => {
                      const count = activeSessionsRes?.summaryCounts?.totalActive ?? overview.activeStays.length;
                      return count > 0 ? `Active Room Sessions (${count})` : "Active Room Sessions";
                    })(),
                    icon: BedDouble,
                  },
                  { key: "history", label: "Stay History", icon: History },
                  { key: "amenities", label: "Complimentary Amenities", icon: Sparkles },
                  {
                    key: "requests",
                    label: (() => {
                      const openCount = amenityRequests.filter(
                        (r) => r.status === "pending" || r.status === "processing",
                      ).length;
                      return openCount > 0 ? `Room Requests (${openCount})` : "Room Requests";
                    })(),
                    icon: ClipboardList,
                  },
                  { key: "analytics", label: "Hotel Analytics", icon: BarChart3 },
                  { key: "settings", label: "Settings & Common QR", icon: Settings2 },
                ] as const
              ).map(({ key, label, icon: Icon }) => (
                <button
                  key={key}
                  onClick={() => setActiveTab(key)}
                  className={cn(
                    "flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold transition-all",
                    activeTab === key
                      ? "bg-background text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {label}
                </button>
              ))}
            </div>

            {/* ── TAB 1: ACTIVE ROOM SESSIONS ─────────────────────────────────── */}
            {activeTab === "stays" && (() => {
              const items = activeSessionsRes?.items ?? [];
              const totalPages = activeSessionsRes?.totalPages ?? 1;
              const currentPage = activeSessionsRes?.page ?? 1;
              const totalCount = activeSessionsRes?.totalCount ?? items.length;
              return (
                <div className="space-y-4">
                  {/* Search & Filter bar */}
                  <div className="bg-card border border-border rounded-xl p-3 flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 min-w-[200px]">
                      <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <Input
                        value={staySearchQ}
                        onChange={(e) => {
                          setStaySearchQ(e.target.value);
                          setActivePage(1);
                        }}
                        placeholder="Search room #, floor, guest name, or mobile…"
                        className="h-8 pl-8 text-xs"
                      />
                    </div>

                    <select
                      value={stayFloorFilter}
                      onChange={(e) => {
                        setStayFloorFilter(e.target.value);
                        setActivePage(1);
                      }}
                      className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    >
                      <option value="all">All Floors</option>
                      {overview.floors.map((f) => (
                        <option key={f.id} value={String(f.id)}>
                          {f.name}
                        </option>
                      ))}
                    </select>

                    <select
                      value={stayPinFilter}
                      onChange={(e) => {
                        setStayPinFilter(e.target.value);
                        setActivePage(1);
                      }}
                      className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    >
                      <option value="all">All PIN States</option>
                      <option value="not_linked">Not Linked</option>
                      <option value="invitation_pending">Invitation Pending</option>
                      <option value="linked">PIN Active</option>
                      <option value="reset_any">Reset Requested / Sent</option>
                      <option value="revoked">PIN Revoked</option>
                    </select>

                    <select
                      value={stayPaymentFilter}
                      onChange={(e) => {
                        setStayPaymentFilter(e.target.value as "all" | "paid" | "pending");
                        setActivePage(1);
                      }}
                      className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    >
                      <option value="all">All Payments</option>
                      <option value="pending">Pending Dues</option>
                      <option value="paid">Fully Paid</option>
                    </select>
                  </div>

                  {staysLoading ? (
                    <div className="py-12 flex justify-center">
                      <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
                    </div>
                  ) : items.length === 0 ? (
                    <div className="bg-card border border-dashed border-border rounded-xl py-14 text-center text-muted-foreground">
                      <BedDouble className="w-10 h-10 mx-auto mb-2 opacity-30" />
                      <p className="font-medium text-foreground text-sm">No active room sessions matching filters</p>
                      <p className="text-xs mt-1">
                        {overview.rooms.length === 0
                          ? "Manage your floors and rooms in Spaces & QR, then check in your first guest."
                          : "Use Check In Guest above to register an active room stay."}
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                        {items.map((stay) => {
                          const summary = stay.summary;
                          const hasPending =
                            (summary?.pendingTotal ?? 0) > 0 || (summary?.openFoodSessionsCount ?? 0) > 0;
                          const pinBadge = formatPinStatusBadge(stay.pinStatus);
                          const isMessagingLinked = Boolean(stay.messagingLinked);
                          const canSendActivation =
                            !isMessagingLinked && stay.pinStatus !== "linked";
                          const hasOpenActivation =
                            stay.latestActivationInvite &&
                            (stay.latestActivationInvite.status === "pending" ||
                              stay.latestActivationInvite.status === "sent");
                          const canSendReset =
                            isMessagingLinked &&
                            (stay.pinStatus === "linked" ||
                              stay.pinStatus === "reset_requested" ||
                              stay.pinStatus === "reset_link_sent" ||
                              stay.pinStatus === "reset_pending" ||
                              stay.pinStatus === "reset_link_revoked" ||
                              stay.pinStatus === "revoked");
                          const hasOpenReset =
                            stay.latestResetInvite &&
                            (stay.latestResetInvite.status === "pending" ||
                              stay.latestResetInvite.status === "sent");
                          const canRevokePin =
                            stay.pinStatus === "linked" ||
                            stay.pinStatus === "reset_link_sent" ||
                            stay.pinStatus === "reset_pending";

                          return (
                            <div
                              key={stay.id}
                              className="bg-card border border-sky-200 rounded-xl p-4 space-y-3"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-bold text-base">
                                      {stay.floorName} · Room {stay.roomNumber}
                                    </span>
                                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full border bg-emerald-50 text-emerald-700 border-emerald-200">
                                      Checked In
                                    </span>
                                    <span
                                      className={cn(
                                        "text-[11px] font-semibold px-2 py-0.5 rounded-full border inline-flex items-center gap-1",
                                        pinBadge.className,
                                      )}
                                    >
                                      <KeyRound className="w-3 h-3" />
                                      {pinBadge.label}
                                    </span>
                                    <span
                                      className={cn(
                                        "text-[11px] font-medium px-2 py-0.5 rounded-full border inline-flex items-center gap-1",
                                        isMessagingLinked
                                          ? "bg-blue-50 text-blue-700 border-blue-200"
                                          : "bg-slate-50 text-slate-600 border-slate-200",
                                      )}
                                    >
                                      <MessageSquare className="w-3 h-3" />
                                      {isMessagingLinked ? "Messaging Linked" : "Unlinked"}
                                    </span>
                                    <span
                                      className={cn(
                                        "text-[11px] font-medium px-2 py-0.5 rounded-full border inline-flex items-center gap-1",
                                        stay.roomPhoneLock
                                          ? "bg-amber-50 text-amber-800 border-amber-200"
                                          : "bg-slate-50 text-slate-600 border-slate-200",
                                      )}
                                    >
                                      {stay.roomPhoneLock ? (
                                        <>
                                          <Lock className="w-3 h-3" /> Phone Locked
                                        </>
                                      ) : (
                                        <>
                                          <Unlock className="w-3 h-3" /> Unlocked
                                        </>
                                      )}
                                    </span>
                                  </div>
                                  <p className="text-xs text-muted-foreground mt-1">
                                    {stay.guestName ? `${stay.guestName} · ` : ""}
                                    <span className="font-mono">
                                      {stay.customerPhoneMasked ?? stay.customerPhone}
                                    </span>
                                    {" · In "}
                                    {formatDateTime(stay.checkedInAt)}
                                  </p>
                                  {(stay.lastPinActionAt ||
                                    stay.latestActivationInvite ||
                                    stay.latestResetInvite) && (
                                    <p className="text-[11px] text-muted-foreground mt-0.5">
                                      {stay.latestResetInvite &&
                                      (stay.pinStatus === "reset_link_sent" ||
                                        stay.pinStatus === "reset_pending")
                                        ? `Reset invite: ${stay.latestResetInvite.status} via ${formatChannelLabel(stay.latestResetInvite.deliveryChannel)}`
                                        : stay.latestActivationInvite
                                          ? `Activation invite: ${stay.latestActivationInvite.status} via ${formatChannelLabel(stay.latestActivationInvite.deliveryChannel)}`
                                          : null}
                                      {stay.lastPinActionAt
                                        ? ` · Updated ${formatDateTime(stay.lastPinActionAt)}`
                                        : ""}
                                    </p>
                                  )}
                                </div>
                              </div>

                              {/* Financial summary strip */}
                              {summary && (
                                <div className="grid grid-cols-3 gap-2 bg-muted/40 rounded-lg p-2.5 text-xs">
                                  <div>
                                    <p className="text-[11px] text-muted-foreground">Combined Total</p>
                                    <p className="font-bold text-sm">{formatCurrency(summary.combinedTotal)}</p>
                                  </div>
                                  <div>
                                    <p className="text-[11px] text-muted-foreground">Paid</p>
                                    <p className="font-bold text-sm text-emerald-700">
                                      {formatCurrency(summary.paidTotal)}
                                    </p>
                                  </div>
                                  <div>
                                    <p className="text-[11px] text-muted-foreground">Pending</p>
                                    <p
                                      className={cn(
                                        "font-bold text-sm",
                                        summary.pendingTotal > 0 ? "text-amber-700" : "text-muted-foreground",
                                      )}
                                    >
                                      {formatCurrency(summary.pendingTotal)}
                                    </p>
                                  </div>
                                </div>
                              )}

                              {/* PIN Lifecycle Actions */}
                              <div className="flex flex-wrap items-center gap-1.5 bg-slate-50/70 border border-border rounded-lg p-2">
                                {canSendActivation && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    className="h-7 text-xs border-emerald-200 text-emerald-700 hover:bg-emerald-50"
                                    disabled={pinActionBusyKey === `invite:${stay.id}`}
                                    onClick={() => void handleSendActivationInvite(stay.id)}
                                  >
                                    {pinActionBusyKey === `invite:${stay.id}` ? (
                                      <Loader2 className="w-3 h-3 animate-spin mr-1" />
                                    ) : (
                                      <Send className="w-3 h-3 mr-1" />
                                    )}
                                    {stay.pinStatus === "invitation_pending"
                                      ? "Resend Activation Link (WhatsApp)"
                                      : "Send PIN Activation Link (WhatsApp)"}
                                  </Button>
                                )}

                                {hasOpenActivation && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 text-xs text-destructive hover:text-destructive"
                                    disabled={pinActionBusyKey === `revoke-invite:${stay.id}`}
                                    onClick={() => void handleRevokeActivationInvite(stay.id)}
                                  >
                                    Revoke Activation Link
                                  </Button>
                                )}

                                {canSendReset && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    className="h-7 text-xs border-blue-200 text-blue-700 hover:bg-blue-50"
                                    disabled={pinActionBusyKey === `send-reset:${stay.id}`}
                                    onClick={() => void handleSendResetLink(stay.id)}
                                  >
                                    {pinActionBusyKey === `send-reset:${stay.id}` ? (
                                      <Loader2 className="w-3 h-3 animate-spin mr-1" />
                                    ) : (
                                      <KeyRound className="w-3 h-3 mr-1" />
                                    )}
                                    Send PIN Reset Link (Messaging)
                                  </Button>
                                )}

                                {hasOpenReset && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 text-xs text-destructive hover:text-destructive"
                                    disabled={pinActionBusyKey === `revoke-reset:${stay.id}`}
                                    onClick={() => void handleRevokeResetLink(stay.id)}
                                  >
                                    Revoke Reset Link
                                  </Button>
                                )}

                                {canRevokePin && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    className="h-7 text-xs text-destructive hover:text-destructive"
                                    disabled={pinActionBusyKey === `revoke-pin:${stay.id}`}
                                    onClick={() => void handleRevokePin(stay)}
                                  >
                                    Revoke PIN
                                  </Button>
                                )}

                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 text-xs ml-auto"
                                  onClick={() => void handleOpenPinStatus(stay.id)}
                                >
                                  PIN Status
                                </Button>
                              </div>

                              {/* Stay Actions */}
                              <div className="flex flex-wrap gap-2 pt-1">
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-8 text-xs"
                                  onClick={() => void openStayDetail(stay.id)}
                                >
                                  <Eye className="w-3.5 h-3.5 mr-1" />
                                  Inspect Orders
                                </Button>

                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-8 text-xs"
                                  disabled={togglingLockId === stay.id}
                                  onClick={() => void handleToggleLock(stay)}
                                >
                                  {togglingLockId === stay.id ? (
                                    <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                                  ) : stay.roomPhoneLock ? (
                                    <Unlock className="w-3.5 h-3.5 mr-1" />
                                  ) : (
                                    <Lock className="w-3.5 h-3.5 mr-1" />
                                  )}
                                  {stay.roomPhoneLock ? "Unlock Phone" : "Lock Phone"}
                                </Button>

                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-8 text-xs"
                                  onClick={() => {
                                    setReassignStay(stay);
                                    const firstVacant = availableRoomsForCheckIn[0]?.id;
                                    setReassignTargetRoomId(firstVacant ? String(firstVacant) : "");
                                  }}
                                  disabled={availableRoomsForCheckIn.length === 0}
                                >
                                  <ArrowRightLeft className="w-3.5 h-3.5 mr-1" />
                                  Move Room
                                </Button>

                                <Button
                                  size="sm"
                                  className="h-8 text-xs bg-sky-600 hover:bg-sky-700 text-white ml-auto"
                                  onClick={() => void openConsolidatedCheckout(stay)}
                                >
                                  <LogOut className="w-3.5 h-3.5 mr-1" />
                                  {hasPending ? "Settle & Check Out" : "Check Out"}
                                </Button>
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {totalPages > 1 && (
                        <div className="flex items-center justify-between bg-card border border-border rounded-xl px-4 py-2.5 text-xs">
                          <span className="text-muted-foreground">
                            Page {currentPage} of {totalPages} · {totalCount} active room session(s)
                          </span>
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2.5 text-xs"
                              disabled={currentPage <= 1}
                              onClick={() => setActivePage((p) => Math.max(1, p - 1))}
                            >
                              <ChevronLeft className="w-3.5 h-3.5 mr-1" /> Prev
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2.5 text-xs"
                              disabled={currentPage >= totalPages}
                              onClick={() => setActivePage((p) => Math.min(totalPages, p + 1))}
                            >
                              Next <ChevronRight className="w-3.5 h-3.5 ml-1" />
                            </Button>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })()}

            {/* ── TAB 2: STAY HISTORY ──────────────────────────────────────────── */}
            {activeTab === "history" && (() => {
              const items = historyRes?.items ?? [];
              const totalPages = historyRes?.totalPages ?? 1;
              const currentPage = historyRes?.page ?? 1;
              const totalCount = historyRes?.totalCount ?? items.length;
              return (
                <div className="space-y-4">
                  <div className="bg-card border border-border rounded-xl p-3 flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 min-w-[200px]">
                      <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <Input
                        value={historySearchQ}
                        onChange={(e) => {
                          setHistorySearchQ(e.target.value);
                          setHistoryPage(1);
                        }}
                        placeholder="Search past stays by room, guest, or mobile…"
                        className="h-8 pl-8 text-xs"
                      />
                    </div>
                    <select
                      value={historyFloorFilter}
                      onChange={(e) => {
                        setHistoryFloorFilter(e.target.value);
                        setHistoryPage(1);
                      }}
                      className="h-8 rounded-md border border-input bg-background px-2.5 text-xs"
                    >
                      <option value="all">All Floors</option>
                      {overview.floors.map((f) => (
                        <option key={f.id} value={String(f.id)}>
                          {f.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  {historyLoading ? (
                    <div className="py-12 flex justify-center">
                      <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
                    </div>
                  ) : items.length === 0 ? (
                    <div className="bg-card border border-dashed border-border rounded-xl py-14 text-center text-muted-foreground">
                      <History className="w-10 h-10 mx-auto mb-2 opacity-30" />
                      <p className="font-medium text-foreground text-sm">No checked-out stays found</p>
                    </div>
                  ) : (
                    <>
                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                        {items.map((stay) => {
                          const summary = stay.summary;
                          const pinBadge = formatPinStatusBadge(stay.pinStatus ?? "expired");
                          return (
                            <div
                              key={stay.id}
                              className="bg-card border border-border rounded-xl p-4 space-y-3 opacity-90"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div>
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="font-bold text-base">
                                      {stay.floorName} · Room {stay.roomNumber}
                                    </span>
                                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full border bg-slate-100 text-slate-600 border-slate-200">
                                      Checked Out
                                    </span>
                                    <span
                                      className={cn(
                                        "text-[11px] font-semibold px-2 py-0.5 rounded-full border",
                                        pinBadge.className,
                                      )}
                                    >
                                      {pinBadge.label}
                                    </span>
                                  </div>
                                  <p className="text-xs text-muted-foreground mt-1">
                                    {stay.guestName ? `${stay.guestName} · ` : ""}
                                    <span className="font-mono">
                                      {stay.customerPhoneMasked ?? stay.customerPhone}
                                    </span>
                                    {" · In "}
                                    {formatDateTime(stay.checkedInAt)}
                                    {" · Out "}
                                    {formatDateTime(stay.checkedOutAt)}
                                  </p>
                                </div>
                              </div>

                              {summary && (
                                <div className="grid grid-cols-3 gap-2 bg-muted/40 rounded-lg p-2.5 text-xs">
                                  <div>
                                    <p className="text-[11px] text-muted-foreground">Combined Total</p>
                                    <p className="font-bold text-sm">{formatCurrency(summary.combinedTotal)}</p>
                                  </div>
                                  <div>
                                    <p className="text-[11px] text-muted-foreground">Paid</p>
                                    <p className="font-bold text-sm text-emerald-700">
                                      {formatCurrency(summary.paidTotal)}
                                    </p>
                                  </div>
                                  <div>
                                    <p className="text-[11px] text-muted-foreground">Pending</p>
                                    <p className="font-bold text-sm text-muted-foreground">
                                      {formatCurrency(summary.pendingTotal)}
                                    </p>
                                  </div>
                                </div>
                              )}

                              <div className="flex flex-wrap gap-2 pt-1">
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-8 text-xs"
                                  onClick={() => void openStayDetail(stay.id)}
                                >
                                  <Eye className="w-3.5 h-3.5 mr-1" />
                                  Inspect Orders
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-8 text-xs ml-auto"
                                  onClick={() => void handleOpenPinStatus(stay.id)}
                                >
                                  PIN Audit
                                </Button>
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {totalPages > 1 && (
                        <div className="flex items-center justify-between bg-card border border-border rounded-xl px-4 py-2.5 text-xs">
                          <span className="text-muted-foreground">
                            Page {currentPage} of {totalPages} · {totalCount} historical stay(s)
                          </span>
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2.5 text-xs"
                              disabled={currentPage <= 1}
                              onClick={() => setHistoryPage((p) => Math.max(1, p - 1))}
                            >
                              <ChevronLeft className="w-3.5 h-3.5 mr-1" /> Prev
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2.5 text-xs"
                              disabled={currentPage >= totalPages}
                              onClick={() => setHistoryPage((p) => Math.min(totalPages, p + 1))}
                            >
                              Next <ChevronRight className="w-3.5 h-3.5 ml-1" />
                            </Button>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })()}

            {/* ── TAB: COMPLIMENTARY AMENITIES ────────────────────────────────── */}
            {activeTab === "amenities" && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="font-bold text-base">Complimentary Hotel Amenities</h2>
                    <p className="text-xs text-muted-foreground">
                      Visible exclusively under Room Service (₹0 non-billable). Examples: Towel, Soap, Shampoo, Water Bottle, Additional Pillow.
                    </p>
                  </div>
                  <Button
                    size="sm"
                    className="bg-sky-600 hover:bg-sky-700 text-white"
                    onClick={openAddAmenity}
                  >
                    <Plus className="w-4 h-4 mr-1.5" /> Add Complimentary Item
                  </Button>
                </div>

                {amenitiesLoading ? (
                  <div className="py-12 flex justify-center">
                    <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
                  </div>
                ) : amenities.length === 0 ? (
                  <div className="bg-card border border-dashed border-border rounded-xl py-12 text-center text-muted-foreground">
                    <Sparkles className="w-9 h-9 mx-auto mb-2 opacity-30" />
                    <p className="font-medium text-sm text-foreground">No complimentary amenities configured yet</p>
                    <p className="text-xs mt-1">
                      Add complimentary services like Towel, Soap, or Water Bottle for checked-in Room Service guests.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {amenities.map((item) => (
                      <div
                        key={item.id}
                        className={cn(
                          "bg-card border rounded-xl p-4 flex flex-col justify-between gap-3",
                          item.isActive ? "border-border" : "border-border bg-muted/40 opacity-75",
                        )}
                      >
                        <div className="flex items-start gap-3">
                          {item.imageUrl ? (
                            <img
                              src={resolveImageUrl(item.imageUrl)!}
                              alt={item.name}
                              className="w-14 h-14 rounded-lg object-cover border border-border shrink-0"
                            />
                          ) : (
                            <div className="w-14 h-14 rounded-lg bg-sky-50 border border-sky-200 text-sky-600 flex items-center justify-center shrink-0">
                              <Sparkles className="w-5 h-5" />
                            </div>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <p className="font-semibold text-sm truncate">{item.name}</p>
                              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700">
                                Complimentary ₹0
                              </span>
                            </div>
                            {item.description && (
                              <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">{item.description}</p>
                            )}
                            <p className="text-[11px] text-muted-foreground mt-1">
                              Max {item.maxQuantity} per request · Order #{item.displayOrder}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-2 border-t border-border">
                          <div className="flex items-center gap-2">
                            <Switch
                              checked={item.isActive}
                              onCheckedChange={() => void handleToggleAmenityActive(item)}
                            />
                            <span className="text-xs text-muted-foreground">
                              {item.isActive ? "Active" : "Hidden"}
                            </span>
                          </div>
                          <div className="flex items-center gap-1">
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 w-7 p-0"
                              onClick={() => openEditAmenity(item)}
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 w-7 p-0 text-destructive hover:text-destructive"
                              onClick={() => void handleDeleteAmenity(item)}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </Button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* ── TAB: ROOM AMENITY REQUESTS ─────────────────────────────────── */}
            {activeTab === "requests" && (
              <div className="space-y-4">
                <div className="bg-card border border-border rounded-xl p-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1 bg-muted p-0.5 rounded-lg">
                    {(
                      [
                        { key: "all", label: "All" },
                        { key: "pending", label: "Pending" },
                        { key: "processing", label: "Processing" },
                        { key: "delivered", label: "Delivered" },
                        { key: "cancelled", label: "Cancelled" },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.key}
                        onClick={() => setRequestStatusFilter(f.key)}
                        className={cn(
                          "text-xs px-2.5 py-1 rounded-md font-medium transition-all",
                          requestStatusFilter === f.key
                            ? "bg-background text-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs"
                    onClick={() => void loadAmenityRequests()}
                    disabled={amenityRequestsLoading}
                  >
                    <RefreshCw className={cn("w-3.5 h-3.5 mr-1", amenityRequestsLoading && "animate-spin")} />
                    Refresh
                  </Button>
                </div>

                {amenityRequestsLoading ? (
                  <div className="py-12 flex justify-center">
                    <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
                  </div>
                ) : amenityRequests.length === 0 ? (
                  <div className="bg-card border border-dashed border-border rounded-xl py-12 text-center text-muted-foreground">
                    <ClipboardList className="w-9 h-9 mx-auto mb-2 opacity-30" />
                    <p className="font-medium text-sm text-foreground">No room service requests found</p>
                    <p className="text-xs mt-1">
                      Complimentary room service requests placed by checked-in guests appear here and in Waiter dashboards.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {amenityRequests.map((reqItem) => {
                      const isFinal = reqItem.status === "delivered" || reqItem.status === "cancelled";
                      const isUpdating = updatingRequestIds.has(reqItem.id);
                      return (
                        <div key={reqItem.id} className="bg-card border border-border rounded-xl p-4 space-y-3">
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-bold text-sm">
                                  Room {reqItem.roomNumber}
                                </span>
                                <span className="text-xs text-muted-foreground">
                                  ({reqItem.floorName})
                                </span>
                                <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-100 text-emerald-700">
                                  Complimentary ₹0
                                </span>
                              </div>
                              <p className="text-sm font-medium mt-1">
                                {reqItem.quantity}× {reqItem.amenityName}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                Guest: {reqItem.customerName} · {formatDateTime(reqItem.requestedAt)}
                              </p>
                              {reqItem.notes && (
                                <p className="text-xs text-sky-900 bg-sky-50 border border-sky-100 rounded px-2 py-1 mt-1.5">
                                  Note: {reqItem.notes}
                                </p>
                              )}
                              {reqItem.handledByStaffName && (
                                <p className="text-[11px] text-muted-foreground mt-1">
                                  Staff: {reqItem.handledByStaffName}
                                </p>
                              )}
                            </div>

                            <span
                              className={cn(
                                "text-[11px] font-semibold px-2.5 py-0.5 rounded-full capitalize shrink-0",
                                reqItem.status === "pending" && "bg-amber-100 text-amber-800",
                                reqItem.status === "processing" && "bg-sky-100 text-sky-800",
                                reqItem.status === "delivered" && "bg-emerald-100 text-emerald-800",
                                reqItem.status === "cancelled" && "bg-slate-100 text-slate-600",
                              )}
                            >
                              {reqItem.status}
                            </span>
                          </div>

                          {!isFinal && (
                            <div className="flex flex-wrap gap-2 pt-2 border-t border-border">
                              {reqItem.status === "pending" && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-7 text-xs border-sky-200 text-sky-700 hover:bg-sky-50"
                                  disabled={isUpdating}
                                  onClick={() => void handleUpdateRequestStatus(reqItem.id, "processing")}
                                >
                                  {isUpdating && <Loader2 className="w-3 h-3 mr-1 animate-spin" />}
                                  Start Processing
                                </Button>
                              )}
                              <Button
                                size="sm"
                                className="h-7 text-xs bg-emerald-600 hover:bg-emerald-700 text-white"
                                disabled={isUpdating}
                                onClick={() => void handleUpdateRequestStatus(reqItem.id, "delivered")}
                              >
                                {isUpdating && <Loader2 className="w-3 h-3 mr-1 animate-spin" />}
                                Mark Delivered
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 text-xs text-destructive hover:text-destructive ml-auto"
                                disabled={isUpdating}
                                onClick={() => void handleUpdateRequestStatus(reqItem.id, "cancelled")}
                              >
                                Cancel
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* ── TAB 3: HOTEL ANALYTICS ───────────────────────────────────────── */}
            {activeTab === "analytics" && (
              <div className="space-y-4">
                <div className="bg-card border border-border rounded-xl p-4 flex flex-wrap items-center gap-2">
                  {(
                    [
                      { key: "today", label: "Today" },
                      { key: "yesterday", label: "Yesterday" },
                      { key: "7days", label: "Last 7 Days" },
                      { key: "30days", label: "Last 30 Days" },
                      { key: "all", label: "All Time" },
                      { key: "custom", label: "Custom" },
                    ] as const
                  ).map((r) => (
                    <button
                      key={r.key}
                      onClick={() => setAnalyticsRange(r.key)}
                      className={cn(
                        "text-xs px-3 py-1.5 rounded-full font-medium border transition-all",
                        analyticsRange === r.key
                          ? "bg-orange-500 text-white border-orange-500"
                          : "bg-muted text-muted-foreground border-transparent hover:bg-muted/80",
                      )}
                    >
                      {r.label}
                    </button>
                  ))}

                  {analyticsRange === "custom" && (
                    <div className="flex items-center gap-2 ml-auto">
                      <Input
                        type="date"
                        className="h-8 text-xs w-36"
                        value={customFrom}
                        onChange={(e) => setCustomFrom(e.target.value)}
                      />
                      <span className="text-xs text-muted-foreground">to</span>
                      <Input
                        type="date"
                        className="h-8 text-xs w-36"
                        value={customTo}
                        onChange={(e) => setCustomTo(e.target.value)}
                      />
                      <Button
                        size="sm"
                        className="h-8 text-xs bg-orange-500 hover:bg-orange-600 text-white"
                        disabled={!customFrom || !customTo}
                        onClick={() => void loadAnalytics("custom", customFrom, customTo)}
                      >
                        Apply
                      </Button>
                    </div>
                  )}
                </div>

                {analyticsLoading || !analytics ? (
                  <div className="py-12 flex justify-center">
                    <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                      <div className="bg-card border border-border rounded-xl p-4 space-y-1">
                        <p className="text-xs font-medium text-muted-foreground">Room Service Revenue (Paid)</p>
                        <p className="text-2xl font-bold text-sky-700">{formatCurrency(analytics.roomServiceRevenue)}</p>
                        <p className="text-xs text-muted-foreground">
                          Paid: {formatCurrency(analytics.roomServicePaidRevenue)} · Pending: {formatCurrency(analytics.roomServicePendingRevenue)}
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          {analytics.roomServiceOrderCount} orders · {analytics.roomServiceSessionCount} sessions
                        </p>
                      </div>

                      <div className="bg-card border border-border rounded-xl p-4 space-y-1">
                        <p className="text-xs font-medium text-muted-foreground">Table Dine-In Revenue (Paid)</p>
                        <p className="text-2xl font-bold text-orange-600">{formatCurrency(analytics.tableDineInRevenue)}</p>
                        <p className="text-xs text-muted-foreground">
                          Stay-linked Paid: {formatCurrency(analytics.stayLinkedDineInRevenue)} · Walk-in Paid: {formatCurrency(analytics.walkInDineInRevenue)}
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          Paid: {formatCurrency(analytics.tableDineInPaidRevenue)} · Pending: {formatCurrency(analytics.tableDineInPendingRevenue)}
                        </p>
                      </div>

                      <div className="bg-card border border-border rounded-xl p-4 space-y-1">
                        <p className="text-xs font-medium text-muted-foreground">Combined Hotel Revenue (Paid)</p>
                        <p className="text-2xl font-bold text-emerald-700">{formatCurrency(analytics.combinedHotelRevenue)}</p>
                        <p className="text-xs text-muted-foreground">
                          Stay-linked paid total: {formatCurrency(analytics.combinedStayRevenue)}
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          Takeaway Paid: {formatCurrency(analytics.takeawayRevenue)} · Property Total: {formatCurrency(analytics.totalPropertyRevenue)}
                        </p>
                      </div>
                    </div>

                    <div className="bg-card border border-border rounded-xl p-4 grid grid-cols-3 gap-4 text-center">
                      <div>
                        <p className="text-xs text-muted-foreground">Active Stays</p>
                        <p className="text-xl font-bold">{analytics.activeStaysCount}</p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">Checked Out Stays</p>
                        <p className="text-xl font-bold">{analytics.checkedOutStaysCount}</p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">Configured Rooms</p>
                        <p className="text-xl font-bold">{analytics.totalRoomsCount}</p>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* ── TAB 4: SETTINGS & COMMON QR ─────────────────────────────────── */}
            {activeTab === "settings" && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* Single Common Hotel QR */}
                <div className="bg-card border border-border rounded-2xl overflow-hidden">
                  <div className="bg-gradient-to-r from-sky-600 to-blue-600 px-5 py-4 text-white">
                    <div className="flex items-center gap-2">
                      <QrCode className="w-5 h-5" />
                      <h2 className="font-bold text-base">Common Hotel QR Code</h2>
                    </div>
                    <p className="text-sky-100 text-xs mt-0.5">
                      One shared QR code for all rooms and tables — no room-specific QR codes needed.
                    </p>
                  </div>
                  <div className="p-5 flex flex-col sm:flex-row gap-5 items-center">
                    <div className="bg-white p-3 rounded-xl border border-border shadow-sm shrink-0">
                      <QRCodeCanvas
                        value={overview.commonQrUrl}
                        size={156}
                        level="H"
                        marginSize={3}
                        fgColor="#0f172a"
                      />
                    </div>
                    <div className="flex-1 min-w-0 space-y-3 w-full">
                      <div>
                        <Label className="text-xs text-muted-foreground">Common Ordering Link</Label>
                        <div className="flex items-center gap-2 mt-1">
                          <code className="flex-1 text-xs bg-muted px-3 py-2 rounded-lg truncate font-mono border border-border">
                            {overview.commonQrUrl}
                          </code>
                          <Button size="sm" variant="outline" onClick={() => void handleCopyCommonQr()}>
                            {copiedQr ? <Check className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5" />}
                          </Button>
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        Guests scan this single QR code from any room or dining table, choose Room Service or Table Dine-in using their checked-in phone number for room-locked rooms, and place orders directly.
                      </p>
                    </div>
                  </div>
                </div>

                {/* Handling Mode + Property Type */}
                <div className="bg-card border border-border rounded-2xl p-5 space-y-5">
                  <div>
                    <h2 className="font-bold text-base">Hotel Order Handling Mode</h2>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Choose whether room service and stay-linked dining bills settle together at checkout or per order.
                    </p>
                  </div>

                  <div className="space-y-2.5">
                    <button
                      type="button"
                      disabled={savingSettings}
                      onClick={() => void handleUpdateSettings({ hotelOrderHandlingMode: "combined" })}
                      className={cn(
                        "w-full text-left p-3.5 rounded-xl border-2 transition-all",
                        isCombined
                          ? "border-sky-600 bg-sky-50/50"
                          : "border-border hover:border-sky-300",
                      )}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-sm">Combined Stay Billing (Recommended)</span>
                        {isCombined && <CheckCircle2 className="w-4 h-4 text-sky-600" />}
                      </div>
                      <p className="text-xs text-muted-foreground mt-1">
                        Orders link to the guest stay and settle together in one final consolidated bill at checkout ("Settle &amp; Check Out").
                      </p>
                    </button>

                    <button
                      type="button"
                      disabled={savingSettings}
                      onClick={() => void handleUpdateSettings({ hotelOrderHandlingMode: "separate" })}
                      className={cn(
                        "w-full text-left p-3.5 rounded-xl border-2 transition-all",
                        !isCombined
                          ? "border-sky-600 bg-sky-50/50"
                          : "border-border hover:border-sky-300",
                      )}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-sm">Separate Per-Order Billing</span>
                        {!isCombined && <CheckCircle2 className="w-4 h-4 text-sky-600" />}
                      </div>
                      <p className="text-xs text-muted-foreground mt-1">
                        Each room service or table session is billed and paid independently right away.
                      </p>
                    </button>
                  </div>

                  <div className="border-t border-border pt-4 flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold">Switch to Ordinary Restaurant</p>
                      <p className="text-xs text-muted-foreground">
                        Only allowed when all active hotel stays are checked out.
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={savingSettings}
                      onClick={() => void handleUpdateSettings({ businessType: "restaurant" })}
                    >
                      Switch Mode
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* ── Activation Invite WhatsApp Share Modal ───────────────────────── */}
      <Dialog
        open={Boolean(inviteShareModal)}
        onOpenChange={(o) => {
          if (!o) {
            setInviteShareModal(null);
            setCopiedInviteField(null);
          }
        }}
      >
        <DialogContent className="w-[calc(100vw-1.5rem)] max-w-[520px] max-h-[90dvh] overflow-y-auto overflow-x-hidden p-4 sm:p-6">
          <DialogHeader className="min-w-0 pr-6 text-left">
            <DialogTitle className="flex items-start sm:items-center gap-2 text-base sm:text-lg leading-snug break-words">
              <KeyRound className="w-5 h-5 text-emerald-600 shrink-0 mt-0.5 sm:mt-0" />
              <span className="min-w-0 break-words">
                Room PIN Activation Invite — Room {inviteShareModal?.roomNumber}
              </span>
            </DialogTitle>
          </DialogHeader>

          {inviteShareModal && (
            <div className="min-w-0 w-full space-y-4 text-xs">
              <div
                className={cn(
                  "min-w-0 w-full rounded-xl border p-3.5 flex items-start gap-2.5",
                  inviteShareModal.deliveredViaBridge
                    ? "bg-emerald-50 border-emerald-200 text-emerald-900"
                    : "bg-amber-50 border-amber-200 text-amber-900",
                )}
              >
                {inviteShareModal.deliveredViaBridge ? (
                  <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="font-bold leading-snug break-words">
                    {inviteShareModal.deliveredViaBridge
                      ? "Delivered automatically via connected WhatsApp Bridge"
                      : "Prepared for manual WhatsApp share — NOT automatically delivered"}
                  </p>
                  <p className="opacity-90 leading-relaxed break-words [overflow-wrap:anywhere]">
                    {inviteShareModal.deliveredViaBridge
                      ? `Sent to ${inviteShareModal.maskedPhone}. You can also copy or re-share the link below if needed.`
                      : `WhatsApp Bridge is not active for auto-send. Click "Open WhatsApp Share" below or copy the message to send to ${inviteShareModal.maskedPhone}.`}
                  </p>
                </div>
              </div>

              <div className="min-w-0 w-full space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <Label className="text-xs leading-snug">Activation Link (Single-Use · No PIN Inside)</Label>
                  <span className="text-[11px] text-muted-foreground shrink-0">
                    Expires {formatDateTime(inviteShareModal.expiresAt)}
                  </span>
                </div>
                <div className="flex items-start gap-2 min-w-0 w-full">
                  <code
                    data-testid="invite-activation-url"
                    className="min-w-0 flex-1 block bg-muted px-3 py-2 rounded-lg border border-border font-mono text-[11px] sm:text-xs leading-relaxed whitespace-normal break-all [overflow-wrap:anywhere]"
                  >
                    {inviteShareModal.inviteUrl}
                  </code>
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    aria-label="Copy activation link"
                    className="shrink-0 h-9 w-9 p-0"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(inviteShareModal.inviteUrl);
                        setCopiedInviteField("url");
                        toast.success("Activation link copied");
                        setTimeout(() => setCopiedInviteField(null), 2000);
                      } catch {
                        toast.error("Could not copy activation link");
                      }
                    }}
                  >
                    {copiedInviteField === "url" ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </Button>
                </div>
              </div>

              <div className="min-w-0 w-full space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <Label className="text-xs">WhatsApp Message Preview</Label>
                  <Button
                    size="sm"
                    variant="ghost"
                    type="button"
                    className="h-7 px-2 text-[11px] shrink-0"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(inviteShareModal.whatsappMessage);
                        setCopiedInviteField("msg");
                        toast.success("WhatsApp message copied");
                        setTimeout(() => setCopiedInviteField(null), 2000);
                      } catch {
                        toast.error("Could not copy WhatsApp message");
                      }
                    }}
                  >
                    {copiedInviteField === "msg" ? "Copied Message" : "Copy Message"}
                  </Button>
                </div>
                <pre
                  data-testid="invite-whatsapp-message"
                  className="w-full max-w-full overflow-x-hidden whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-xl border border-border bg-muted/40 p-3 font-sans text-xs text-foreground leading-relaxed"
                >
                  {inviteShareModal.whatsappMessage}
                </pre>
                <p className="text-[11px] text-muted-foreground leading-relaxed break-words">
                  Security note: Hotel staff never choose or see the guest&apos;s PIN. The guest sets their own 4-digit PIN inside Bitebend Messaging.
                </p>
              </div>
            </div>
          )}

          <DialogFooter className="gap-2 flex-wrap sm:flex-row sm:justify-end">
            <Button variant="outline" className="w-full sm:w-auto" onClick={() => setInviteShareModal(null)}>
              Close
            </Button>
            {inviteShareModal && (
              <a
                href={inviteShareModal.whatsappShareUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-2 text-xs font-semibold"
              >
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                <span>Open WhatsApp Share</span>
              </a>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Room PIN Status & Audit Modal ────────────────────────────────── */}
      <Dialog
        open={pinStatusLoading || Boolean(pinStatusModalData)}
        onOpenChange={(o) => {
          if (!o) {
            setPinStatusModalData(null);
            setPinStatusLoading(false);
          }
        }}
      >
        <DialogContent className="sm:max-w-[540px] max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyRound className="w-5 h-5 text-sky-600" />
              Room PIN Security Status
              {pinStatusModalData ? ` — Room ${pinStatusModalData.roomNumber}` : ""}
            </DialogTitle>
          </DialogHeader>

          {pinStatusLoading || !pinStatusModalData ? (
            <div className="py-10 flex justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <div className="space-y-4 text-xs">
              <div className="bg-muted/40 border border-border rounded-xl p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">PIN Status</span>
                  <span
                    className={cn(
                      "px-2 py-0.5 rounded-full border font-semibold",
                      formatPinStatusBadge(pinStatusModalData.pinStatus).className,
                    )}
                  >
                    {formatPinStatusBadge(pinStatusModalData.pinStatus).label}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Bitebend Messaging Account</span>
                  <span className="font-semibold">
                    {pinStatusModalData.messagingLinked ? "Linked (Private)" : "Not Linked"}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">PIN Security Version</span>
                  <span className="font-mono font-semibold">v{pinStatusModalData.pinVersion}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">First Linked</span>
                  <span>{formatDateTime(pinStatusModalData.pinLinkedAt)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Last PIN Updated</span>
                  <span>{formatDateTime(pinStatusModalData.pinSetAt)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Last Reset Requested</span>
                  <span>{formatDateTime(pinStatusModalData.pinResetRequestedAt)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Last PIN Action</span>
                  <span>{formatDateTime(pinStatusModalData.lastPinActionAt)}</span>
                </div>
              </div>

              <div className="space-y-2">
                <p className="font-semibold uppercase tracking-wide text-muted-foreground">
                  Invitation &amp; Reset Audit Trail ({pinStatusModalData.invitations.length})
                </p>
                {pinStatusModalData.invitations.length === 0 ? (
                  <p className="text-muted-foreground italic">No activation or reset links issued for this stay.</p>
                ) : (
                  <div className="divide-y divide-border border border-border rounded-xl max-h-56 overflow-y-auto">
                    {pinStatusModalData.invitations.map((inv) => (
                      <div key={inv.id} className="p-2.5 flex items-center justify-between gap-2">
                        <div>
                          <p className="font-semibold capitalize">
                            {inv.invitationType} Link ·{" "}
                            <span className="text-sky-700">{inv.status}</span>
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            Channel: {formatChannelLabel(inv.deliveryChannel)} · Created{" "}
                            {formatDateTime(inv.createdAt)}
                          </p>
                        </div>
                        <div className="text-right text-[11px] text-muted-foreground shrink-0">
                          {inv.consumedAt ? (
                            <span className="text-emerald-700 font-medium">
                              Used {formatDateTime(inv.consumedAt)}
                            </span>
                          ) : inv.revokedAt ? (
                            <span className="text-red-700 font-medium">
                              Revoked {formatDateTime(inv.revokedAt)}
                            </span>
                          ) : (
                            <span>Exp {formatDateTime(inv.expiresAt)}</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ── Check-In Modal ───────────────────────────────────────────────── */}
      <Dialog open={checkInOpen} onOpenChange={setCheckInOpen}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <LogIn className="w-4 h-4 text-sky-600" />
              Check In Guest
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleCheckIn} className="space-y-4">
            <div className="space-y-1.5">
              <Label>Select Room</Label>
              <select
                value={checkInRoomId}
                onChange={(e) => setCheckInRoomId(e.target.value)}
                required
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              >
                {availableRoomsForCheckIn.map((r) => (
                  <option key={r.id} value={String(r.id)}>
                    {r.floorName ? `${r.floorName} · ` : ""}Room {r.roomNumber}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label>Guest Mobile Number</Label>
              <Input
                type="tel"
                placeholder="10-digit mobile number"
                value={checkInPhone}
                onChange={(e) => setCheckInPhone(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label>Guest Name (Optional)</Label>
              <Input
                placeholder="e.g. Aarav Mehta"
                value={checkInGuestName}
                onChange={(e) => setCheckInGuestName(e.target.value)}
              />
            </div>
            <div className="flex items-center justify-between gap-3 rounded-xl border border-border p-3 bg-muted/30">
              <div>
                <p className="text-sm font-medium">Room Phone Lock</p>
                <p className="text-xs text-muted-foreground">
                  Restrict room service ordering to this checked-in mobile number
                </p>
              </div>
              <Switch checked={checkInPhoneLock} onCheckedChange={setCheckInPhoneLock} />
            </div>
            <div className="space-y-1.5">
              <Label>Notes (Optional)</Label>
              <Input
                placeholder="Special requests or ID ref"
                value={checkInNotes}
                onChange={(e) => setCheckInNotes(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCheckInOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={checkingIn} className="bg-sky-600 hover:bg-sky-700 text-white">
                {checkingIn && <Loader2 className="w-4 h-4 animate-spin mr-1.5" />}
                Confirm Check-In
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ── Reassign Room Modal ──────────────────────────────────────────── */}
      <Dialog open={Boolean(reassignStay)} onOpenChange={(o) => { if (!o) setReassignStay(null); }}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>Move Room — {reassignStay ? `Room ${reassignStay.roomNumber}` : ""}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleReassignRoom} className="space-y-4">
            <div className="space-y-1.5">
              <Label>New Vacant Room</Label>
              <select
                value={reassignTargetRoomId}
                onChange={(e) => setReassignTargetRoomId(e.target.value)}
                required
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              >
                {availableRoomsForCheckIn.map((r) => (
                  <option key={r.id} value={String(r.id)}>
                    {r.floorName ? `${r.floorName} · ` : ""}Room {r.roomNumber}
                  </option>
                ))}
              </select>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setReassignStay(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={reassigning} className="bg-sky-600 hover:bg-sky-700 text-white">
                {reassigning && <Loader2 className="w-4 h-4 animate-spin mr-1.5" />}
                Move Guest
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* ── Checkout Conflict / Force Modal ──────────────────────────────── */}
      <Dialog open={Boolean(checkoutTarget)} onOpenChange={(o) => { if (!o) setCheckoutTarget(null); }}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-amber-700">
              <AlertTriangle className="w-5 h-5" />
              Unsettled Stay Obligations
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">{checkoutTarget?.conflictMessage}</p>
            <p className="text-xs text-muted-foreground bg-amber-50 border border-amber-200 rounded-lg p-3">
              You can settle all unpaid orders first, or force check-out now (which closes any open food sessions linked to this stay).
            </p>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setCheckoutTarget(null)} disabled={checkingOut}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={checkingOut}
              onClick={() => checkoutTarget && void handleCheckout(checkoutTarget.stay, true)}
            >
              {checkingOut && <Loader2 className="w-4 h-4 animate-spin mr-1.5" />}
              Force Check-Out
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Stay Detail Modal ────────────────────────────────────────────── */}
      <Dialog open={detailStayId !== null} onOpenChange={(o) => { if (!o) setDetailStayId(null); }}>
        <DialogContent className="sm:max-w-[620px] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <BedDouble className="w-5 h-5 text-sky-600" />
              {stayDetail
                ? `${stayDetail.stay.floorName} · Room ${stayDetail.stay.roomNumber}`
                : "Stay Details"}
            </DialogTitle>
          </DialogHeader>

          {detailLoading ? (
            <div className="py-12 flex justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
            </div>
          ) : stayDetail ? (
            <div className="space-y-4 text-xs">
              <div className="bg-muted/40 border border-border rounded-xl p-3 space-y-1">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Guest</span>
                  <span className="font-semibold">
                    {stayDetail.stay.guestName || "Guest"} (+{stayDetail.stay.customerPhone})
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Checked In</span>
                  <span>{formatDateTime(stayDetail.stay.checkedInAt)}</span>
                </div>
                {stayDetail.summary && (
                  <div className="flex justify-between border-t border-border pt-1.5 mt-1.5 font-semibold">
                    <span>Paid: {formatCurrency(stayDetail.summary.paidTotal)}</span>
                    <span className="text-amber-700">Pending: {formatCurrency(stayDetail.summary.pendingTotal)}</span>
                    <span>Combined: {formatCurrency(stayDetail.summary.combinedTotal)}</span>
                  </div>
                )}
              </div>

              {/* Pending Orders */}
              <div className="space-y-2">
                <p className="font-semibold text-xs uppercase tracking-wide text-amber-700 flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5" /> Pending Orders ({stayDetail.pendingOrders.length})
                </p>
                {stayDetail.pendingOrders.length === 0 ? (
                  <p className="text-muted-foreground italic">No pending orders.</p>
                ) : (
                  <div className="divide-y divide-border border border-border rounded-lg">
                    {stayDetail.pendingOrders.map((o) => (
                      <div key={o.id} className="p-2.5 flex justify-between items-center">
                        <div>
                          <p className="font-semibold">
                            Order #{o.id} · {o.orderMode === "room_service" ? "Room Service" : "Dine In"}
                          </p>
                          <p className="text-muted-foreground">
                            {o.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")}
                          </p>
                        </div>
                        <div className="text-right">
                          <p className="font-bold">{formatCurrency(o.total)}</p>
                          <p className="text-[10px] uppercase text-amber-700">{o.status}</p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Paid Orders */}
              <div className="space-y-2">
                <p className="font-semibold text-xs uppercase tracking-wide text-emerald-700 flex items-center gap-1">
                  <IndianRupee className="w-3.5 h-3.5" /> Paid Orders ({stayDetail.paidOrders.length})
                </p>
                {stayDetail.paidOrders.length === 0 ? (
                  <p className="text-muted-foreground italic">No paid orders yet.</p>
                ) : (
                  <div className="divide-y divide-border border border-border rounded-lg">
                    {stayDetail.paidOrders.map((o) => (
                      <div key={o.id} className="p-2.5 flex justify-between items-center">
                        <div>
                          <p className="font-semibold">
                            Order #{o.id} · {o.orderMode === "room_service" ? "Room Service" : "Dine In"}
                          </p>
                          <p className="text-muted-foreground">
                            {o.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")}
                          </p>
                        </div>
                        <div className="text-right">
                          <p className="font-bold text-emerald-700">{formatCurrency(o.total)}</p>
                          <p className="text-[10px] uppercase text-emerald-600">Paid</p>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Activity Logs */}
              {stayDetail.logs.length > 0 && (
                <div className="space-y-2">
                  <p className="font-semibold text-xs uppercase tracking-wide text-muted-foreground">
                    Stay Activity Log
                  </p>
                  <div className="divide-y divide-border border border-border rounded-lg max-h-40 overflow-y-auto">
                    {stayDetail.logs.map((log) => (
                      <div key={log.id} className="px-3 py-2 flex justify-between">
                        <span className="font-medium">{formatActionLabel(log.action)}</span>
                        <span className="text-muted-foreground">{formatDateTime(log.createdAt)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* ── Consolidated Hotel Checkout Modal ─────────────────────────────── */}
      <Dialog
        open={Boolean(consolidatedStay)}
        onOpenChange={(o) => {
          if (!o && !confirmingCheckout) setConsolidatedStay(null);
        }}
      >
        <DialogContent className="sm:max-w-[680px] max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Receipt className="w-5 h-5 text-sky-600" />
              Consolidated Stay Checkout —{" "}
              {consolidatedStay
                ? `${consolidatedStay.floorName} · Room ${consolidatedStay.roomNumber}`
                : ""}
            </DialogTitle>
          </DialogHeader>

          {checkoutSummaryLoading || !checkoutSummary ? (
            <div className="py-12 flex flex-col items-center justify-center gap-2 text-muted-foreground">
              <Loader2 className="w-6 h-6 animate-spin" />
              <span className="text-xs">Loading stay bills and balances…</span>
            </div>
          ) : (
            <div className="space-y-4 text-xs">
              {/* Guest banner & financial breakdown */}
              <div className="bg-muted/40 border border-border rounded-xl p-3.5 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold text-sm">
                        {checkoutSummary.stay.guestName || "Guest"} · +{checkoutSummary.stay.customerPhone}
                      </p>
                      {checkoutSummary.finalBillNumber && (
                        <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200">
                          Final Bill #{checkoutSummary.finalBillNumber}
                        </span>
                      )}
                    </div>
                    <p className="text-muted-foreground">
                      Checked in {formatDateTime(checkoutSummary.stay.checkedInAt)}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    onClick={() => consolidatedStay && void fetchCheckoutSummary(consolidatedStay.id)}
                    disabled={checkoutSummaryLoading || confirmingCheckout}
                  >
                    <RefreshCw className={cn("w-3 h-3 mr-1", checkoutSummaryLoading && "animate-spin")} />
                    Refresh
                  </Button>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 pt-2 border-t border-border">
                  <div>
                    <p className="text-[11px] text-muted-foreground">Subtotal</p>
                    <p className="font-semibold text-sm">{formatCurrency(checkoutSummary.combinedSubtotal)}</p>
                  </div>
                  <div>
                    <p className="text-[11px] text-muted-foreground">Tax &amp; Charges</p>
                    <p className="font-semibold text-sm">{formatCurrency(checkoutSummary.combinedTax)}</p>
                  </div>
                  <div>
                    <p className="text-[11px] text-muted-foreground">Total Payable</p>
                    <p className="font-bold text-sm">{formatCurrency(checkoutSummary.totalPayableAmount)}</p>
                  </div>
                  <div>
                    <p className="text-[11px] text-muted-foreground">Already Paid</p>
                    <p className="font-bold text-sm text-emerald-700">
                      {formatCurrency(checkoutSummary.totalAlreadyPaidAmount)}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-muted-foreground">Final Balance Due</p>
                    <p className="font-bold text-base text-sky-700">
                      {formatCurrency(checkoutSummary.totalOutstandingAmount)}
                    </p>
                  </div>
                </div>
              </div>

              {/* Incomplete Orders Blocker */}
              {checkoutSummary.incompleteOrders.length > 0 && (
                <div className="bg-red-50 border border-red-200 rounded-xl p-3 space-y-1.5">
                  <p className="font-semibold text-red-800 flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    Incomplete Food Orders Must Be Completed First ({checkoutSummary.incompleteOrders.length})
                  </p>
                  <p className="text-red-700">
                    The following stay orders must be marked Completed before consolidated checkout can be settled:
                  </p>
                  <ul className="list-disc pl-5 text-red-800 space-y-0.5">
                    {checkoutSummary.incompleteOrders.map((ord) => (
                      <li key={ord.id}>
                        Order #{ord.id} ·{" "}
                        {ord.orderMode === "room_service"
                          ? "Room Service"
                          : `Hotel Restaurant Dine-in (${ord.tableNumber ?? "Table"})`}{" "}
                        · Status: {ord.status} · {formatCurrency(ord.total)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Section A: Room Service + Section B: Hotel Restaurant Dine-in */}
              {[
                { prefix: "A", section: checkoutSummary.roomServiceSection },
                { prefix: "B", section: checkoutSummary.dineInSection },
              ].map(({ prefix, section }) => {
                const payableOrders = section.orders.filter(
                  (o) => o.status !== "cancelled" && o.status !== "payment_failed",
                );
                return (
                  <div key={section.category} className="border border-border rounded-xl overflow-hidden">
                    <div className="bg-muted/30 px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-border">
                      <div>
                        <p className="font-semibold text-xs uppercase tracking-wide text-sky-900">
                          {prefix}. {section.label} ({payableOrders.length} order{payableOrders.length === 1 ? "" : "s"})
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          Subtotal {formatCurrency(section.subtotal)} + Tax {formatCurrency(section.tax)} ={" "}
                          {formatCurrency(section.total)}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="text-[11px] text-emerald-700 font-medium">
                          Paid: {formatCurrency(section.paidAmount)}
                        </p>
                        <p className="text-xs font-bold text-foreground">
                          Due: {formatCurrency(section.outstandingAmount)}
                        </p>
                      </div>
                    </div>

                    {payableOrders.length === 0 ? (
                      <p className="p-3 text-muted-foreground italic">
                        No {section.label.toLowerCase()} orders recorded for this stay.
                      </p>
                    ) : (
                      <div className="divide-y divide-border">
                        {payableOrders.map((ord) => {
                          const isPaid = ord.paymentStatus === "paid";
                          return (
                            <div key={ord.id} className="p-2.5 flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <p className="font-semibold">
                                  Order #{ord.id}
                                  {section.category === "dine_in" && ord.tableNumber
                                    ? ` · ${formatSingleTableLabel(ord.tableNumber)}`
                                    : section.category === "room_service" && ord.roomNumber
                                      ? ` · Room ${ord.roomNumber}`
                                      : ""}
                                </p>
                                {ord.items.length > 0 && (
                                  <p className="text-muted-foreground truncate">
                                    {ord.items.map((i) => `${i.quantity}× ${i.name}`).join(", ")}
                                  </p>
                                )}
                                <p className="text-[11px] text-muted-foreground">
                                  Status: {ord.status} · Subtotal {formatCurrency(ord.subtotal)} + Tax{" "}
                                  {formatCurrency(ord.tax)}
                                </p>
                              </div>
                              <div className="text-right shrink-0">
                                <p className="font-bold text-sm">{formatCurrency(ord.total)}</p>
                                <span
                                  className={cn(
                                    "inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase",
                                    isPaid
                                      ? "bg-emerald-100 text-emerald-800"
                                      : "bg-amber-100 text-amber-800",
                                  )}
                                >
                                  {isPaid ? "Paid (₹0 due)" : "Unpaid"}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Previous Settlement Attempts */}
              {checkoutSummary.settlements.length > 0 && (
                <div className="space-y-1.5">
                  <p className="font-semibold uppercase tracking-wide text-muted-foreground">
                    Settlement History ({checkoutSummary.settlements.length})
                  </p>
                  <div className="divide-y divide-border border border-border rounded-lg max-h-32 overflow-y-auto">
                    {checkoutSummary.settlements.map((st) => (
                      <div key={st.id} className="px-3 py-2 flex items-center justify-between gap-2">
                        <div>
                          <span className="font-semibold capitalize">{st.status.replace(/_/g, " ")}</span>
                          {st.finalBillNumber && (
                            <span className="ml-1.5 font-mono text-[11px] text-emerald-700">
                              #{st.finalBillNumber}
                            </span>
                          )}
                          <span className="text-muted-foreground">
                            {" "}
                            · {st.paymentMethod || "—"} · {formatDateTime(st.createdAt)}
                          </span>
                        </div>
                        <span className="font-bold">{formatCurrency(st.settledAmount)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Payment Confirmation Controls */}
              {checkoutSummary.canConfirmCheckout && (
                <div className="border border-sky-200 bg-sky-50/40 rounded-xl p-3.5 space-y-3">
                  <p className="font-semibold text-sky-900 text-xs uppercase tracking-wide">
                    Confirm Consolidated Payment & Check Out
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label className="text-xs">Payment Method</Label>
                      <select
                        value={checkoutPaymentMethod}
                        onChange={(e) => setCheckoutPaymentMethod(e.target.value)}
                        className="flex h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs"
                      >
                        <option value="cash">Cash</option>
                        <option value="upi">UPI / QR</option>
                        <option value="card">Card</option>
                        <option value="bank_transfer">Bank Transfer / Other</option>
                      </select>
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Payment Status</Label>
                      <select
                        value={checkoutPaymentStatus}
                        onChange={(e) =>
                          setCheckoutPaymentStatus(
                            e.target.value as "paid" | "pending" | "awaiting_verification" | "failed",
                          )
                        }
                        className="flex h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs"
                      >
                        <option value="paid">Paid (Complete Checkout)</option>
                        <option value="pending">Pending (Keep Stay Open)</option>
                        <option value="awaiting_verification">Awaiting Verification (Keep Stay Open)</option>
                        <option value="failed">Failed (Keep Stay Open)</option>
                      </select>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label className="text-xs">Payment Reference (Optional)</Label>
                      <Input
                        className="h-8 text-xs"
                        placeholder="UTR / Receipt / Ref #"
                        value={checkoutPaymentRef}
                        onChange={(e) => setCheckoutPaymentRef(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-xs">Notes (Optional)</Label>
                      <Input
                        className="h-8 text-xs"
                        placeholder="Front desk note"
                        value={checkoutNotes}
                        onChange={(e) => setCheckoutNotes(e.target.value)}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          <DialogFooter className="gap-2 flex-wrap">
            {consolidatedStay && checkoutSummary && !checkoutSummary.canConfirmCheckout && checkoutSummary.stay.status === "active" && (
              <Button
                variant="outline"
                className="text-red-700 border-red-200 hover:bg-red-50 mr-auto"
                onClick={() =>
                  setCheckoutTarget({
                    stay: consolidatedStay,
                    conflictMessage:
                      checkoutSummary.incompleteOrders.length > 0
                        ? "This stay has incomplete food orders that are not yet marked Completed."
                        : "This stay cannot be checked out cleanly.",
                  })
                }
              >
                Force Check-Out Override…
              </Button>
            )}
            <Button
              variant="outline"
              onClick={() => setConsolidatedStay(null)}
              disabled={confirmingCheckout}
            >
              Close
            </Button>
            {checkoutSummary?.canConfirmCheckout && (
              <Button
                className="bg-emerald-600 hover:bg-emerald-700 text-white"
                disabled={confirmingCheckout || checkoutSummaryLoading}
                onClick={() => void handleConfirmConsolidatedCheckout()}
              >
                {confirmingCheckout && <Loader2 className="w-4 h-4 animate-spin mr-1.5" />}
                {checkoutPaymentStatus === "paid"
                  ? checkoutSummary.totalOutstandingAmount === 0
                    ? "Confirm Zero-Balance Check-Out"
                    : `Confirm Payment (${formatCurrency(checkoutSummary.totalOutstandingAmount)}) & Check Out`
                  : `Record ${checkoutPaymentStatus.replace(/_/g, " ")} Attempt`}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Complimentary Amenity Modal ──────────────────────────────────── */}
      <Dialog open={amenityDialogOpen} onOpenChange={setAmenityDialogOpen}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-sky-600" />
              {editingAmenity ? "Edit Complimentary Amenity" : "Add Complimentary Amenity"}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSaveAmenity} className="space-y-4">
            <div className="space-y-1.5">
              <Label>Amenity Name *</Label>
              <Input
                placeholder="e.g. Towel, Soap, Shampoo, Water Bottle, Pillow"
                value={amenityName}
                onChange={(e) => setAmenityName(e.target.value)}
                required
              />
            </div>

            <div className="space-y-1.5">
              <Label>Description (Optional)</Label>
              <Input
                placeholder="e.g. Fresh bath towel delivered to your room"
                value={amenityDescription}
                onChange={(e) => setAmenityDescription(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Max Qty / Request</Label>
                <Input
                  type="number"
                  min={1}
                  max={20}
                  value={amenityMaxQty}
                  onChange={(e) => setAmenityMaxQty(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label>Display Order</Label>
                <Input
                  type="number"
                  value={amenityDisplayOrder}
                  onChange={(e) => setAmenityDisplayOrder(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-2">
              <Label>Photo (Optional)</Label>
              <div className="flex items-center gap-3">
                <div className="w-16 h-16 rounded-lg border border-border bg-muted/30 flex items-center justify-center overflow-hidden shrink-0">
                  {amenityImageUrl ? (
                    <img
                      src={resolveImageUrl(amenityImageUrl)!}
                      alt="Amenity"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <ImagePlus className="w-5 h-5 text-muted-foreground" />
                  )}
                </div>
                <div className="flex-1 flex flex-wrap gap-2">
                  <input
                    ref={amenityFileRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={handleUploadAmenityImage}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={amenityUploading}
                    onClick={() => amenityFileRef.current?.click()}
                  >
                    {amenityUploading ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" /> : <ImagePlus className="w-3.5 h-3.5 mr-1" />}
                    {amenityImageUrl ? "Change Image" : "Upload Image"}
                  </Button>
                  {amenityImageUrl && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="text-destructive"
                      onClick={() => setAmenityImageUrl(null)}
                    >
                      <ImageOff className="w-3.5 h-3.5 mr-1" /> Remove
                    </Button>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between rounded-xl border border-border p-3 bg-muted/30">
              <div>
                <p className="text-sm font-medium">Available for Room Service</p>
                <p className="text-xs text-muted-foreground">Always ₹0 complimentary — never billed</p>
              </div>
              <Switch checked={amenityIsActive} onCheckedChange={setAmenityIsActive} />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setAmenityDialogOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={savingAmenity || amenityUploading} className="bg-sky-600 hover:bg-sky-700 text-white">
                {savingAmenity && <Loader2 className="w-4 h-4 animate-spin mr-1.5" />}
                Save Amenity
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </AppShell>
  );
}
