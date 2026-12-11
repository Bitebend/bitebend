import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useLocation } from "wouter";
import { normalizeRestaurantParam } from "@workspace/url-utils";
import {
  ArrowLeft,
  ShoppingCart,
  Loader2,
  AlertCircle,
  ShoppingBag,
  ChevronDown,
  ChevronUp,
  QrCode,
  Upload,
  BadgeCheck,
  AlertTriangle,
  Home,
  UtensilsCrossed,
  Clock,
  Receipt,
  History,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import { fetchWithTimeout, safeJson, extractApiError, TIMEOUTS } from "@/lib/net";
import { PaymentBillView } from "./menu/PaymentBillView";
import type { UploadStage } from "./menu/PaymentBillView";
import type { RestaurantData, PlacedOrderItem, OrderType } from "./menu/types";
import { lsGet, clearOrderContext, formatHotelRoomLabel } from "./menu/utils";
import { SidebarMenuButton } from "@/components/navigation/CustomerSidebar";
import { useOptionalCustomerNavigation } from "@/context/CustomerNavigationContext";

const rawBase: string = import.meta.env.VITE_API_URL ?? "";
const BASE: string = rawBase.includes("api-server-production-78de.up.railway.app") ? "" : rawBase;
const ACCEPTED_TYPES = ["image/jpeg", "image/jpg", "image/png"];
const MAX_SIZE_BYTES = 10 * 1024 * 1024;
const HISTORY_PAGE_SIZE = 20;

export type OrderHistorySection = "current" | "recent" | "history";

interface OrderItem {
  id: number;
  name: string;
  quantity: number;
  unitPrice: number;
  isVeg: boolean;
}

interface SessionBill {
  id: number;
  billNumber: string;
  subtotal: number;
  tax: number;
  total: number;
  status: string;
  generatedAt: string;
  sentAt: string | null;
  verifiedAt?: string | null;
  allItems: Array<{ name: string; quantity: number; unitPrice: number; isVeg: boolean }>;
}

export interface CustomerOrder {
  id: number;
  restaurantId: number;
  restaurantSlug?: string | null;
  restaurantName: string;
  customerName: string;
  tableId?: number | null;
  tableNumber: string | null;
  sessionId: number | null;
  sessionStatus?: string | null;
  sessionType?: string | null;
  sessionUpdatedAt?: string | null;
  status: string;
  paymentStatus: string;
  paymentVerificationStatus: string | null;
  paymentMethod: string | null;
  subtotal: number;
  tax: number;
  total: number;
  createdAt: string;
  updatedAt?: string;
  paidAt?: string | null;
  verifiedAt?: string | null;
  classification?: "current" | "completed" | "cancelled_or_failed";
  completedAt?: string | null;
  items: OrderItem[];
  restaurantUpiId: string | null;
  restaurantUpiName: string | null;
  restaurantPersonalUpiEnabled: boolean;
  restaurantHasPaymentQr: boolean;
  restaurantExtractedUpiId: string | null;
  restaurantExtractedMerchantName: string | null;
  restaurantSeatingLabel: string | null;
  restaurantBusinessType?: string | null;
  restaurantHotelOrderHandlingMode?: string | null;
  orderMode?: string | null;
  hotelStaySessionId?: number | null;
  hotelRoomId?: number | null;
  roomNumber?: string | null;
  floorName?: string | null;
  sessionBill: SessionBill | null;
}

export interface SegmentedOrdersResponse {
  currentOrders: CustomerOrder[];
  recentOrders: CustomerOrder[];
  historyOrders: CustomerOrder[];
  counts: {
    current: number;
    recent: number;
    historyTotal: number;
  };
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasMore: boolean;
  };
}

const EMPTY_SEGMENTED_RESPONSE: SegmentedOrdersResponse = {
  currentOrders: [],
  recentOrders: [],
  historyOrders: [],
  counts: { current: 0, recent: 0, historyTotal: 0 },
  pagination: { page: 1, limit: HISTORY_PAGE_SIZE, total: 0, totalPages: 1, hasMore: false },
};

export function classifyCustomerOrderClient(
  order: Pick<CustomerOrder, "status" | "paymentStatus" | "sessionId" | "sessionStatus" | "sessionBill">,
): "current" | "completed" | "cancelled_or_failed" {
  if (order.status === "cancelled" || order.status === "payment_failed") {
    return "cancelled_or_failed";
  }
  if (order.sessionId !== null) {
    if (
      order.sessionStatus === "closed" ||
      order.sessionStatus === "paid" ||
      order.sessionBill?.status === "paid"
    ) {
      return "completed";
    }
    return "current";
  }
  if (order.status === "completed" && order.paymentStatus === "paid") {
    return "completed";
  }
  return "current";
}

function getClientCompletionTimeMs(order: CustomerOrder): number {
  const candidates = [
    order.completedAt,
    order.sessionBill?.verifiedAt,
    order.paidAt,
    order.verifiedAt,
    order.sessionUpdatedAt,
    order.updatedAt,
    order.createdAt,
  ];
  for (const val of candidates) {
    if (!val) continue;
    const ms = Date.parse(val);
    if (!Number.isNaN(ms)) return ms;
  }
  return 0;
}

function normalizeOrdersPayload(
  raw: SegmentedOrdersResponse | CustomerOrder[],
  requestedPage: number,
): SegmentedOrdersResponse {
  if (!Array.isArray(raw)) {
    return raw;
  }
  const currentOrders: CustomerOrder[] = [];
  const completedOrders: CustomerOrder[] = [];

  for (const order of raw) {
    const cls = order.classification ?? classifyCustomerOrderClient(order);
    if (cls === "current") {
      currentOrders.push(order);
    } else if (cls === "completed") {
      completedOrders.push(order);
    }
  }

  completedOrders.sort((a, b) => {
    const diff = getClientCompletionTimeMs(b) - getClientCompletionTimeMs(a);
    if (diff !== 0) return diff;
    return b.id - a.id;
  });

  const recentOrders = completedOrders.slice(0, 10);
  const total = raw.length;
  const totalPages = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, requestedPage), totalPages);
  const start = (safePage - 1) * HISTORY_PAGE_SIZE;
  const historyOrders = raw.slice(start, start + HISTORY_PAGE_SIZE);

  return {
    currentOrders,
    recentOrders,
    historyOrders,
    counts: {
      current: currentOrders.length,
      recent: recentOrders.length,
      historyTotal: total,
    },
    pagination: {
      page: safePage,
      limit: HISTORY_PAGE_SIZE,
      total,
      totalPages,
      hasMore: safePage < totalPages,
    },
  };
}

export function resolveOrderMenuUrl(
  order: Pick<
    CustomerOrder,
    | "restaurantSlug"
    | "restaurantBusinessType"
    | "tableId"
    | "tableNumber"
    | "sessionStatus"
    | "orderMode"
    | "sessionType"
  >,
): string {
  const slug = order.restaurantSlug?.trim();
  if (!slug) return "/";
  const encodedSlug = encodeURIComponent(slug);
  const isHotelOrder =
    order.restaurantBusinessType === "hotel" ||
    order.orderMode === "room_service" ||
    order.sessionType === "room_service";
  const basePrefix = isHotelOrder ? `/hotel/${encodedSlug}` : `/menu/${encodedSlug}`;
  if (order.sessionStatus === "active") {
    if (order.orderMode === "room_service" || order.sessionType === "room_service") {
      return `${basePrefix}?view=menu&mode=room_service`;
    }
    if (order.tableId && order.tableNumber) {
      return `${basePrefix}/table/${encodeURIComponent(String(order.tableId))}?view=menu&mode=dine_in`;
    }
    if (!order.tableNumber) {
      return `${basePrefix}?view=menu&mode=take_away`;
    }
    return `${basePrefix}?view=menu&mode=dine_in`;
  }
  return basePrefix;
}

interface ProofResult {
  ocrConfigured: boolean;
  matched?: boolean;
  confidence?: number;
  utr?: string | null;
  alreadyHasScreenshot?: boolean;
  error?: string;
}

const C = {
  orange: "#ea580c",
  orangeBg: "#fff7ed",
  orangeBorder: "#fed7aa",
  bg: "#faf9f6",
  card: "#ffffff",
  border: "#ede8e3",
  ink: "#1a0a00",
  muted: "#6b7280",
  mutedBg: "#f5f0eb",
  green: "#16a34a",
  greenBg: "#f0fdf4",
  red: "#dc2626",
  inputBorder: "#d1c9bf",
} as const;

function statusInfo(status: string): { label: string; color: string; bg: string } {
  const map: Record<string, { label: string; color: string; bg: string }> = {
    ordered: { label: "Received", color: "#6b7280", bg: "#f3f4f6" },
    pending: { label: "Pending", color: "#d97706", bg: "#fffbeb" },
    awaiting_confirmation: { label: "Awaiting", color: "#d97706", bg: "#fffbeb" },
    confirmed: { label: "Confirmed", color: "#2563eb", bg: "#eff6ff" },
    preparing: { label: "Preparing", color: "#7c3aed", bg: "#f5f3ff" },
    ready: { label: "Ready!", color: C.green, bg: C.greenBg },
    completed: { label: "Completed", color: C.green, bg: C.greenBg },
    cancelled: { label: "Cancelled", color: "#dc2626", bg: "#fef2f2" },
    payment_failed: { label: "Pay Failed", color: "#dc2626", bg: "#fef2f2" },
    pending_payment: { label: "Pay Pending", color: "#d97706", bg: "#fffbeb" },
  };
  return map[status] ?? { label: status, color: C.muted, bg: C.mutedBg };
}

function paymentBadge(paymentStatus: string, paymentMethod: string | null): string {
  if (paymentStatus === "paid") return "Paid";
  if (paymentMethod === "cash") return "Cash";
  if (paymentStatus === "manual_review") return "Under Review";
  return "Pending";
}

function paymentBadgeStyle(paymentStatus: string): React.CSSProperties {
  if (paymentStatus === "paid") {
    return { color: C.green, backgroundColor: C.greenBg };
  }
  return { color: "#d97706", backgroundColor: "#fffbeb" };
}

interface OrderCardProps {
  order: CustomerOrder;
  expanded: boolean;
  onToggle: () => void;
  onRefresh: () => void;
  onViewMenu: () => void;
}

function OrderCard({ order, expanded, onToggle, onRefresh, onViewMenu }: OrderCardProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);

  const [showBill, setShowBill] = useState(false);
  const [uploadStage, setUploadStage] = useState<UploadStage>("idle");
  const [proofResult, setProofResult] = useState<ProofResult | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  useEffect(() => {
    if (proofResult && previewUrl) {
      URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
    }
  }, [proofResult, previewUrl]);

  useEffect(() => {
    const url = previewUrl;
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [previewUrl]);

  const canViewBill = !!order.sessionBill;
  const canViewPaymentQr = !order.sessionBill && order.paymentMethod === "upi" && order.paymentStatus !== "paid";
  const canUploadScreenshot =
    order.paymentMethod === "upi" &&
    (order.paymentStatus === "awaiting_verification" || order.paymentStatus === "unpaid") &&
    order.paymentVerificationStatus !== "approved" &&
    order.sessionBill?.status !== "paid";

  const isPaymentRejected =
    order.paymentVerificationStatus === "rejected" ||
    (order.sessionBill?.status === "sent" && Boolean(order.sessionBill?.verifiedAt));

  const isUploading = uploadStage !== "idle";

  const handleUploadProof = useCallback(async (file: File, forceReplace = false) => {
    setUploadStage("uploading");
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      setUploadStage("verifying");
      const res = await fetchWithTimeout(
        `${BASE}/api/menu/${order.restaurantId}/orders/${order.id}/payment-proof`,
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
      onRefresh();
    } catch (err) {
      const msg =
        err instanceof Error && err.name === "AbortError"
          ? "Upload timed out. Please check your connection and try again."
          : "Upload failed. Please try again.";
      setProofResult({ ocrConfigured: false, error: msg });
    } finally {
      setUploadStage("idle");
    }
  }, [order.restaurantId, order.id, onRefresh]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>, forceReplace: boolean) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setFileError(null);
    if (!ACCEPTED_TYPES.includes(file.type)) {
      setFileError("Only JPG and PNG files are accepted.");
      return;
    }
    if (file.size > MAX_SIZE_BYTES) {
      setFileError("File size must be under 10 MB.");
      return;
    }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    void handleUploadProof(file, forceReplace);
  };

  const restaurantForBill: RestaurantData = {
    id: order.restaurantId,
    name: order.restaurantName,
    description: null,
    cuisineType: "",
    logoUrl: null,
    address: "",
    city: "",
    phone: "",
    taxPercent: 0,
    upiId: order.restaurantUpiId,
    upiName: order.restaurantUpiName,
    personalUpiEnabled: order.restaurantPersonalUpiEnabled,
    hasPaymentQr: order.restaurantHasPaymentQr,
    extractedUpiId: order.restaurantExtractedUpiId,
    extractedMerchantName: order.restaurantExtractedMerchantName,
    seatingLabel: order.restaurantSeatingLabel,
  };

  const billItems: PlacedOrderItem[] = order.sessionBill
    ? order.sessionBill.allItems.map((i) => ({
        name: i.name,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        isVeg: i.isVeg,
      }))
    : order.items.map((i) => ({
        name: i.name,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        isVeg: i.isVeg,
      }));

  const billTotal = order.sessionBill ? order.sessionBill.total : order.total;
  const billReadOnly = order.sessionBill?.status === "paid";
  const isRoomServiceOrder =
    order.orderMode === "room_service" || order.sessionType === "room_service";
  const inferredOrderType: OrderType = isRoomServiceOrder
    ? "room_service"
    : order.tableNumber
      ? "dine_in"
      : "take_away";

  if (showBill) {
    return (
      <div style={{ position: "fixed", top: 0, left: 0, right: 0, bottom: 0, zIndex: 100 }}>
        <PaymentBillView
          orderId={order.id}
          orderTotal={billTotal}
          restaurant={restaurantForBill}
          orderType={inferredOrderType}
          manualTableNumber={order.tableNumber ?? ""}
          roomNumber={order.roomNumber}
          floorName={order.floorName}
          customerName={order.customerName}
          orderItems={billItems}
          uploadStage={uploadStage}
          proofResult={proofResult}
          onUploadProof={handleUploadProof}
          onPrevious={() => { setShowBill(false); onRefresh(); }}
          onNext={() => { setShowBill(false); onRefresh(); }}
          onCashPayment={() => { setShowBill(false); onRefresh(); }}
          billNumber={order.sessionBill?.billNumber}
          readOnly={billReadOnly}
        />
      </div>
    );
  }

  const { label: statusText, color: statusColor, bg: statusBg } = statusInfo(order.status);
  const displayTimestamp = order.completedAt ?? order.createdAt;
  const date = new Date(displayTimestamp).toLocaleDateString("en-IN", {
    day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: true,
  });

  return (
    <div style={{
      backgroundColor: C.card,
      borderRadius: "16px",
      border: `1px solid ${C.border}`,
      overflow: "hidden",
    }}>
      <button
        onClick={onToggle}
        style={{
          width: "100%",
          padding: "14px 16px",
          display: "flex", flexDirection: "column", gap: "8px",
          textAlign: "left",
          backgroundColor: "transparent",
          cursor: "pointer",
          border: "none",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
          <span style={{ fontWeight: 700, fontSize: "14px", color: C.ink }}>{order.restaurantName}</span>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
            <span style={{
              fontSize: "11px", fontWeight: 700, padding: "2px 8px", borderRadius: "20px",
              color: statusColor, backgroundColor: statusBg,
            }}>
              {statusText}
            </span>
            {expanded
              ? <ChevronUp style={{ width: "16px", height: "16px", color: C.muted }} />
              : <ChevronDown style={{ width: "16px", height: "16px", color: C.muted }} />
            }
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "12px", color: C.muted }}>
          <span>Order #{order.id} · {date}</span>
          <span style={{ fontWeight: 700, fontSize: "14px", color: C.ink }}>₹{order.total}</span>
        </div>

        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
          <span style={{
            fontSize: "11px", padding: "2px 8px", borderRadius: "20px",
            fontWeight: 600,
            ...paymentBadgeStyle(order.paymentStatus),
          }}>
            {paymentBadge(order.paymentStatus, order.paymentMethod)}
          </span>
          {order.paymentMethod && (
            <span style={{
              fontSize: "11px", padding: "2px 8px", borderRadius: "20px",
              color: C.muted, backgroundColor: C.mutedBg,
            }}>
              {order.paymentMethod === "cash" ? "Cash" : order.paymentMethod === "razorpay" ? "QR · Online Payment" : "UPI"}
            </span>
          )}
          {isRoomServiceOrder ? (
            <span style={{
              fontSize: "11px", padding: "2px 8px", borderRadius: "20px",
              color: "#9a3412", backgroundColor: "#fff7ed", fontWeight: 600,
            }}>
              {formatHotelRoomLabel(order.roomNumber, order.floorName)}
            </span>
          ) : (
            <>
              {order.tableNumber && (
                <span style={{
                  fontSize: "11px", padding: "2px 8px", borderRadius: "20px",
                  color: C.muted, backgroundColor: C.mutedBg,
                }}>
                  {order.tableNumber}
                </span>
              )}
              {order.hotelStaySessionId && order.roomNumber && (
                <span style={{
                  fontSize: "11px", padding: "2px 8px", borderRadius: "20px",
                  color: "#9a3412", backgroundColor: "#fff7ed", fontWeight: 600,
                }}>
                  Stay · Room {order.roomNumber}
                </span>
              )}
            </>
          )}
          {isPaymentRejected && (
            <span style={{
              fontSize: "11px", padding: "2px 8px", borderRadius: "20px",
              color: C.red, backgroundColor: "#fef2f2", fontWeight: 700,
            }}>
              Payment Rejected
            </span>
          )}
        </div>
      </button>

      {expanded && (
        <div style={{
          borderTop: `1px solid ${C.border}`,
          padding: "12px 16px",
          backgroundColor: "#faf9f6",
        }}>
          <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginBottom: "12px" }}>
            {order.items.map((item) => (
              <div key={item.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <div style={{
                    width: "7px", height: "7px", borderRadius: "2px", flexShrink: 0,
                    backgroundColor: item.isVeg ? C.green : C.red,
                  }} />
                  <span style={{ fontSize: "13px", color: C.ink }}>
                    {item.quantity}× {item.name}
                  </span>
                </div>
                <span style={{ fontSize: "13px", fontWeight: 600, color: C.ink }}>
                  ₹{item.unitPrice * item.quantity}
                </span>
              </div>
            ))}
          </div>

          <div style={{ borderTop: `1px solid ${C.border}`, paddingTop: "8px", display: "flex", flexDirection: "column", gap: "4px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "12px", color: C.muted }}>
              <span>Subtotal</span>
              <span>₹{order.subtotal}</span>
            </div>
            {order.tax > 0 && (
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: "12px", color: C.muted }}>
                <span>Tax</span>
                <span>₹{order.tax}</span>
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "14px", fontWeight: 700, color: C.ink, marginTop: "2px" }}>
              <span>Total</span>
              <span>₹{order.total}</span>
            </div>
          </div>

          {isPaymentRejected && (
            <div style={{
              marginTop: "10px",
              backgroundColor: "#fef2f2",
              borderRadius: "8px",
              border: "1px solid #fecaca",
              padding: "10px 12px",
              display: "flex",
              alignItems: "flex-start",
              gap: "8px",
            }}>
              <AlertCircle style={{ width: "14px", height: "14px", color: C.red, flexShrink: 0, marginTop: "1px" }} />
              <p style={{ fontSize: "12px", color: "#b91c1c", lineHeight: "1.5", margin: 0 }}>
                Payment proof could not be verified. Please upload a valid payment screenshot or show confirmation to restaurant staff.
              </p>
            </div>
          )}

          {(canViewBill || canViewPaymentQr || canUploadScreenshot) && (
            <div style={{ marginTop: "12px", display: "flex", flexDirection: "column", gap: "8px" }}>
              {canViewBill && (
                <button
                  type="button"
                  onClick={() => { setProofResult(null); setShowBill(true); }}
                  style={{
                    width: "100%", height: "40px",
                    borderRadius: "10px",
                    border: `1.5px solid ${C.orange}`,
                    backgroundColor: C.orange, color: "#fff",
                    fontWeight: 600, fontSize: "13px",
                    display: "flex", alignItems: "center", justifyContent: "center", gap: "6px",
                    cursor: "pointer",
                  }}
                >
                  <QrCode style={{ width: "15px", height: "15px" }} />
                  View Bill
                </button>
              )}

              {canViewPaymentQr && (
                <button
                  type="button"
                  onClick={() => { setProofResult(null); setShowBill(true); }}
                  style={{
                    width: "100%", height: "40px",
                    borderRadius: "10px",
                    border: `1.5px solid ${C.orange}`,
                    backgroundColor: "#fff7ed", color: C.orange,
                    fontWeight: 600, fontSize: "13px",
                    display: "flex", alignItems: "center", justifyContent: "center", gap: "6px",
                    cursor: "pointer",
                  }}
                >
                  <QrCode style={{ width: "15px", height: "15px" }} />
                  View Payment QR
                </button>
              )}

              {canUploadScreenshot && !proofResult && (
                <>
                  {previewUrl && (
                    <div style={{ borderRadius: "8px", overflow: "hidden", border: `1px solid ${C.border}` }}>
                      <img
                        src={previewUrl}
                        alt="Payment screenshot preview"
                        style={{ width: "100%", height: "auto", maxHeight: "160px", objectFit: "contain", display: "block", backgroundColor: C.mutedBg }}
                      />
                    </div>
                  )}
                  {fileError && (
                    <p style={{ fontSize: "12px", color: C.red, margin: 0 }}>{fileError}</p>
                  )}
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".jpg,.jpeg,.png"
                    style={{ display: "none" }}
                    onChange={(e) => handleFileChange(e, false)}
                  />
                  <button
                    type="button"
                    onClick={() => { setFileError(null); fileInputRef.current?.click(); }}
                    disabled={isUploading}
                    style={{
                      width: "100%", height: "40px",
                      borderRadius: "10px",
                      border: `1.5px dashed ${isUploading ? "#d1c9bf" : C.orange}`,
                      backgroundColor: isUploading ? "#faf9f6" : "#fff7ed",
                      color: isUploading ? C.muted : C.orange,
                      fontWeight: 600, fontSize: "13px",
                      display: "flex", alignItems: "center", justifyContent: "center", gap: "6px",
                      cursor: isUploading ? "not-allowed" : "pointer",
                    }}
                  >
                    {uploadStage === "uploading"
                      ? <><Loader2 style={{ width: "14px", height: "14px" }} /> Uploading...</>
                      : uploadStage === "verifying"
                      ? <><Loader2 style={{ width: "14px", height: "14px" }} /> Verifying...</>
                      : <><Upload style={{ width: "14px", height: "14px" }} /> Upload Payment Screenshot</>}
                  </button>
                </>
              )}

              {proofResult?.alreadyHasScreenshot && (
                <>
                  <div style={{
                    padding: "10px 12px", borderRadius: "8px",
                    backgroundColor: "#fffbeb", border: "1px solid #fde68a",
                    fontSize: "12px", color: "#92400e",
                  }}>
                    Screenshot already submitted. You can replace it below.
                  </div>
                  <input
                    ref={replaceInputRef}
                    type="file"
                    accept=".jpg,.jpeg,.png"
                    style={{ display: "none" }}
                    onChange={(e) => handleFileChange(e, true)}
                  />
                  <button
                    type="button"
                    onClick={() => { setFileError(null); replaceInputRef.current?.click(); }}
                    disabled={isUploading}
                    style={{
                      width: "100%", height: "40px",
                      borderRadius: "10px",
                      border: `1.5px dashed ${isUploading ? "#d1c9bf" : "#d97706"}`,
                      backgroundColor: isUploading ? "#faf9f6" : "#fffbeb",
                      color: isUploading ? C.muted : "#92400e",
                      fontWeight: 600, fontSize: "13px",
                      display: "flex", alignItems: "center", justifyContent: "center", gap: "6px",
                      cursor: isUploading ? "not-allowed" : "pointer",
                    }}
                  >
                    {isUploading
                      ? <><Loader2 style={{ width: "14px", height: "14px" }} /> Uploading...</>
                      : <><Upload style={{ width: "14px", height: "14px" }} /> Replace Screenshot</>}
                  </button>
                </>
              )}

              {proofResult && !proofResult.alreadyHasScreenshot && !proofResult.error && (
                <div style={{
                  padding: "10px 12px", borderRadius: "8px",
                  border: `1px solid ${proofResult.matched ? "#bbf7d0" : "#e2e8f0"}`,
                  backgroundColor: proofResult.matched ? "#f0fdf4" : "#f8fafc",
                  display: "flex", alignItems: "flex-start", gap: "8px",
                }}>
                  {proofResult.matched
                    ? <BadgeCheck style={{ width: "15px", height: "15px", color: C.green, flexShrink: 0, marginTop: "1px" }} />
                    : <AlertTriangle style={{ width: "15px", height: "15px", color: "#d97706", flexShrink: 0, marginTop: "1px" }} />}
                  <p style={{ fontSize: "12px", color: proofResult.matched ? "#15803d" : "#92400e", margin: 0, lineHeight: "1.5" }}>
                    {proofResult.matched
                      ? "Payment screenshot uploaded and verified."
                      : "Screenshot uploaded. Staff will verify your payment shortly."}
                  </p>
                </div>
              )}

              {proofResult?.error && (
                <div style={{
                  padding: "10px 12px", borderRadius: "8px",
                  backgroundColor: "#fef2f2", border: "1px solid #fecaca",
                  fontSize: "12px", color: C.red,
                }}>
                  {proofResult.error}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {order.restaurantSlug?.trim() && (
        <div style={{
          borderTop: `1px solid ${C.border}`,
          padding: "10px 16px",
          display: "flex",
          alignItems: "center",
          justifyContent: "flex-end",
          backgroundColor: C.card,
        }}>
          <button
            type="button"
            onClick={onViewMenu}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              padding: "6px 12px",
              borderRadius: "10px",
              border: `1px solid ${C.border}`,
              backgroundColor: C.mutedBg,
              color: C.ink,
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            <UtensilsCrossed style={{ width: "13px", height: "13px", color: C.orange }} />
            <span>View Menu</span>
          </button>
        </div>
      )}
    </div>
  );
}

interface OrderHistoryPageProps {
  routeSection?: OrderHistorySection;
}

export default function OrderHistoryPage({ routeSection }: OrderHistoryPageProps) {
  const [location, navigate] = useLocation();
  const nav = useOptionalCustomerNavigation();
  const setOrderLookupPhone = nav?.setOrderLookupPhone;
  const setOrderLookupCache = nav?.setOrderLookupCache;
  const cachedLookup = nav?.orderLookupCache ?? null;
  const [historyTick, setHistoryTick] = useState(0);

  useEffect(() => {
    const onPop = () => setHistoryTick((t) => t + 1);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const backUrl = useMemo(() => {
    const qIdx = location.indexOf("?");
    const search = qIdx !== -1 ? location.slice(qIdx) : window.location.search;
    const sp = new URLSearchParams(search);
    const rid = sp.get("rid");
    const tid = sp.get("tid");
    const mode = sp.get("mode");
    const btype = sp.get("btype");
    if (!rid) return null;
    const isHotel = btype === "hotel" || mode === "room_service";
    const basePrefix = isHotel ? `/hotel/${encodeURIComponent(rid)}` : `/menu/${encodeURIComponent(rid)}`;
    const q = new URLSearchParams();
    q.set("view", "menu");
    if (mode) q.set("mode", mode);
    const qs = `?${q.toString()}`;
    return tid ? `${basePrefix}/table/${encodeURIComponent(tid)}${qs}` : `${basePrefix}${qs}`;
    // historyTick keeps search reactive on popstate
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location, historyTick]);

  const [activeSection, setActiveSection] = useState<OrderHistorySection>(() => {
    if (routeSection) return routeSection;
    if (cachedLookup?.segmented) {
      if (cachedLookup.segmented.currentOrders.length > 0) return "current";
      if (cachedLookup.segmented.recentOrders.length > 0) return "recent";
      if (cachedLookup.segmented.counts.historyTotal > 0) return "history";
    }
    return "current";
  });
  const autoPickedMyOrdersSectionRef = useRef(Boolean(routeSection || cachedLookup));

  useEffect(() => {
    if (routeSection) {
      setActiveSection(routeSection);
      autoPickedMyOrdersSectionRef.current = true;
    }
  }, [routeSection]);

  const [inputPhone, setInputPhone] = useState(
    () => nav?.orderLookupPhone ?? lsGet("ts_phone") ?? "",
  );
  const [segmented, setSegmented] = useState<SegmentedOrdersResponse>(
    () => cachedLookup?.segmented ?? EMPTY_SEGMENTED_RESPONSE,
  );
  const [historyPage, setHistoryPage] = useState(
    () => cachedLookup?.historyPage ?? 1,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [searched, setSearched] = useState(() => Boolean(cachedLookup));

  const fetchOrders = useCallback(async (phone: string, page = 1) => {
    const trimmed = phone.trim();
    if (!trimmed) return;
    setLoading(true);
    setError("");
    try {
      const res = await fetchWithTimeout(
        `${BASE}/api/menu/customer/orders/segmented?phone=${encodeURIComponent(trimmed)}&page=${page}&limit=${HISTORY_PAGE_SIZE}`,
        { credentials: "include" },
        TIMEOUTS.DEFAULT,
      );
      if (!res.ok) {
        const errMsg = await extractApiError(res, "Failed to fetch orders");
        throw new Error(errMsg);
      }
      const rawData = await safeJson<SegmentedOrdersResponse | CustomerOrder[]>(res);
      const normalized = normalizeOrdersPayload(rawData, page);
      setSegmented(normalized);
      setHistoryPage(normalized.pagination.page);
      setSearched(true);
      setOrderLookupPhone?.(trimmed);
      setOrderLookupCache?.({
        phone: trimmed,
        historyPage: normalized.pagination.page,
        segmented: normalized,
      });

      if (!routeSection && !autoPickedMyOrdersSectionRef.current) {
        autoPickedMyOrdersSectionRef.current = true;
        if (normalized.currentOrders.length > 0) {
          setActiveSection("current");
        } else if (normalized.recentOrders.length > 0) {
          setActiveSection("recent");
        } else if (normalized.counts.historyTotal > 0) {
          setActiveSection("history");
        }
      }
    } catch (err) {
      const msg =
        err instanceof Error && err.name === "AbortError"
          ? "Request timed out. Please check your connection and try again."
          : err instanceof Error ? err.message : "Failed to fetch orders";
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, [routeSection, setOrderLookupPhone, setOrderLookupCache]);

  useEffect(() => {
    if (cachedLookup) {
      return;
    }
    const saved = lsGet("ts_phone");
    if (saved) {
      void fetchOrders(saved, 1);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    autoPickedMyOrdersSectionRef.current = Boolean(routeSection);
    setHistoryPage(1);
    void fetchOrders(inputPhone, 1);
  };

  const handleRefresh = useCallback(() => {
    const phone =
      inputPhone.trim().length >= 10
        ? inputPhone.trim()
        : cachedLookup?.phone || lsGet("ts_phone") || inputPhone.trim();
    if (phone) void fetchOrders(phone, historyPage);
  }, [fetchOrders, inputPhone, historyPage, cachedLookup?.phone]);

  const handlePageChange = (nextPage: number) => {
    const phone =
      inputPhone.trim().length >= 10
        ? inputPhone.trim()
        : cachedLookup?.phone || lsGet("ts_phone") || inputPhone.trim();
    if (!phone || loading) return;
    setExpandedId(null);
    void fetchOrders(phone, nextPage);
  };

  const handleSelectSection = (section: OrderHistorySection) => {
    setActiveSection(section);
    setExpandedId(null);
    const routeBySection: Record<OrderHistorySection, string> = {
      current: "/current-orders",
      recent: "/recent-orders",
      history: "/order-history",
    };
    const cleanLoc = location.split("?")[0];
    if (cleanLoc !== "/my-orders" && cleanLoc !== routeBySection[section]) {
      navigate(routeBySection[section]);
    }
  };

  const visibleOrders =
    activeSection === "current"
      ? segmented.currentOrders
      : activeSection === "recent"
      ? segmented.recentOrders
      : segmented.historyOrders;

  const pageHeading =
    activeSection === "current"
      ? "Current Orders"
      : activeSection === "recent"
      ? "Recent Orders"
      : "Order History";

  const emptyMessage =
    activeSection === "current"
      ? "You have no active orders or open bills right now."
      : activeSection === "recent"
      ? "No completed orders found yet."
      : "No orders found for this number.";

  return (
    <div style={{ minHeight: "100dvh", backgroundColor: C.bg }}>
      <div style={{
        position: "sticky", top: 0, zIndex: 20,
        backgroundColor: C.card,
        borderBottom: `1px solid ${C.border}`,
        paddingTop: "env(safe-area-inset-top, 0px)",
      }}>
        <div style={{ height: "56px", padding: "0 16px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
            <SidebarMenuButton />

            <button
              onClick={() => navigate(backUrl ?? "/")}
              aria-label="View Menu"
              title="View Menu"
              style={{
                height: "36px",
                padding: "0 12px 0 10px",
                borderRadius: "18px",
                backgroundColor: C.mutedBg,
                display: "flex",
                alignItems: "center",
                gap: "6px",
                flexShrink: 0,
                border: "none",
                cursor: "pointer",
                color: C.ink,
                fontSize: "13px",
                fontWeight: 600,
              }}
            >
              <ArrowLeft style={{ width: "16px", height: "16px", color: C.muted }} />
              <span>View Menu</span>
            </button>

            <button
              onClick={() => navigate("/")}
              aria-label="Bitebend Home"
              title="Bitebend Home"
              style={{
                height: "36px",
                padding: "0 10px",
                borderRadius: "18px",
                backgroundColor: C.mutedBg,
                display: "flex",
                alignItems: "center",
                gap: "5px",
                flexShrink: 0,
                border: "none",
                cursor: "pointer",
                color: C.ink,
                fontSize: "13px",
                fontWeight: 600,
              }}
            >
              <Home style={{ width: "15px", height: "15px", color: C.muted }} />
              <span>Home</span>
            </button>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
            <h1 style={{ fontWeight: 700, fontSize: "15px", color: C.ink, margin: 0 }}>
              {pageHeading}
            </h1>
            <ShoppingCart style={{ width: "17px", height: "17px", color: C.muted }} />
          </div>
        </div>
      </div>

      <div style={{ padding: "16px", maxWidth: "540px", margin: "0 auto", display: "flex", flexDirection: "column", gap: "14px" }}>
        {/* Phone lookup (manual 10-digit WhatsApp lookup preserved per Decision 4) */}
        <div style={{
          backgroundColor: C.card, borderRadius: "16px",
          border: `1px solid ${C.border}`, padding: "16px",
        }}>
          <p style={{ fontSize: "13px", fontWeight: 600, color: C.ink, marginBottom: "10px", marginTop: 0 }}>
            Enter your WhatsApp number to view your orders
          </p>
          <form onSubmit={handleSearch} style={{ display: "flex", gap: "8px" }}>
            <input
              type="tel"
              inputMode="numeric"
              maxLength={10}
              placeholder="10-digit number"
              value={inputPhone}
              onChange={(e) => {
                const nextPhone = e.target.value.replace(/\D/g, "").slice(0, 10);
                setInputPhone(nextPhone);
                setOrderLookupPhone?.(nextPhone);
              }}
              style={{
                flex: 1, height: "40px",
                paddingLeft: "12px", paddingRight: "12px",
                borderRadius: "10px",
                border: `1.5px solid ${C.inputBorder}`,
                backgroundColor: "#fff",
                fontSize: "14px", color: C.ink,
                outline: "none",
              }}
            />
            <button
              type="submit"
              disabled={loading || inputPhone.length < 10}
              style={{
                height: "40px", padding: "0 16px",
                borderRadius: "10px",
                backgroundColor: inputPhone.length >= 10 ? C.orange : "#d1c9bf",
                color: "#fff",
                fontWeight: 600, fontSize: "13px",
                display: "flex", alignItems: "center", justifyContent: "center",
                border: "none", cursor: inputPhone.length >= 10 ? "pointer" : "not-allowed",
              }}
            >
              {loading ? <Loader2 style={{ width: "16px", height: "16px" }} /> : "Search"}
            </button>
          </form>
        </div>

        {/* Section Tabs */}
        <div
          role="tablist"
          aria-label="Order sections"
          style={{
            display: "flex",
            gap: "6px",
            backgroundColor: C.mutedBg,
            padding: "4px",
            borderRadius: "14px",
            border: `1px solid ${C.border}`,
          }}
        >
          {(
            [
              { key: "current", label: "Current", count: segmented.counts.current, Icon: Clock },
              { key: "recent", label: "Recent (10)", count: segmented.counts.recent, Icon: Receipt },
              { key: "history", label: "History", count: segmented.counts.historyTotal, Icon: History },
            ] as const
          ).map(({ key, label, count, Icon }) => {
            const active = activeSection === key;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => handleSelectSection(key)}
                style={{
                  flex: 1,
                  height: "36px",
                  borderRadius: "10px",
                  border: active ? `1px solid ${C.orangeBorder}` : "1px solid transparent",
                  backgroundColor: active ? C.card : "transparent",
                  color: active ? C.orange : C.muted,
                  fontSize: "12px",
                  fontWeight: 700,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "5px",
                  cursor: "pointer",
                }}
              >
                <Icon style={{ width: "13px", height: "13px" }} />
                <span>{label}</span>
                {searched && (
                  <span
                    style={{
                      fontSize: "11px",
                      padding: "1px 6px",
                      borderRadius: "10px",
                      backgroundColor: active ? C.orangeBg : "rgba(0,0,0,0.06)",
                      color: active ? C.orange : C.muted,
                    }}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {loading && (
          <div style={{ display: "flex", justifyContent: "center", padding: "32px 0" }}>
            <Loader2 style={{ width: "28px", height: "28px", color: C.orange }} />
          </div>
        )}

        {error && !loading && (
          <div style={{
            backgroundColor: "#fef2f2", border: "1px solid #fecaca",
            borderRadius: "12px", padding: "12px 16px",
            fontSize: "13px", color: C.red,
            display: "flex", alignItems: "center", gap: "8px",
          }}>
            <AlertCircle style={{ width: "16px", height: "16px", flexShrink: 0 }} />
            {error}
          </div>
        )}

        {!loading && searched && visibleOrders.length === 0 && !error && (
          <div style={{
            backgroundColor: C.card, borderRadius: "16px",
            border: `1px solid ${C.border}`,
            padding: "40px 16px", textAlign: "center",
          }}>
            <ShoppingBag style={{ width: "40px", height: "40px", color: C.muted, margin: "0 auto 12px" }} />
            <p style={{ fontWeight: 700, fontSize: "15px", color: C.ink, marginBottom: "4px" }}>No orders found</p>
            <p style={{ fontSize: "13px", color: C.muted }}>{emptyMessage}</p>
          </div>
        )}

        {!loading && visibleOrders.map((order) => (
          <OrderCard
            key={order.id}
            order={order}
            expanded={expandedId === order.id}
            onToggle={() => setExpandedId(expandedId === order.id ? null : order.id)}
            onRefresh={handleRefresh}
            onViewMenu={() => {
              if (order.sessionStatus !== "active" && order.restaurantSlug?.trim()) {
                clearOrderContext(normalizeRestaurantParam(order.restaurantSlug));
              }
              navigate(resolveOrderMenuUrl(order));
            }}
          />
        ))}

        {/* Pagination for Full Order History */}
        {!loading &&
          activeSection === "history" &&
          segmented.pagination.totalPages > 1 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
                backgroundColor: C.card,
                border: `1px solid ${C.border}`,
                borderRadius: "14px",
                padding: "10px 14px",
              }}
            >
              <button
                type="button"
                disabled={segmented.pagination.page <= 1}
                onClick={() => handlePageChange(segmented.pagination.page - 1)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "6px 12px",
                  borderRadius: "10px",
                  border: `1px solid ${C.border}`,
                  backgroundColor: segmented.pagination.page <= 1 ? C.bg : C.mutedBg,
                  color: segmented.pagination.page <= 1 ? "#9ca3af" : C.ink,
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: segmented.pagination.page <= 1 ? "not-allowed" : "pointer",
                }}
              >
                <ChevronLeft style={{ width: "14px", height: "14px" }} />
                <span>Previous</span>
              </button>

              <span style={{ fontSize: "12px", fontWeight: 600, color: C.muted }}>
                Page {segmented.pagination.page} of {segmented.pagination.totalPages} ({segmented.pagination.total})
              </span>

              <button
                type="button"
                disabled={!segmented.pagination.hasMore}
                onClick={() => handlePageChange(segmented.pagination.page + 1)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "6px 12px",
                  borderRadius: "10px",
                  border: `1px solid ${C.border}`,
                  backgroundColor: !segmented.pagination.hasMore ? C.bg : C.mutedBg,
                  color: !segmented.pagination.hasMore ? "#9ca3af" : C.ink,
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: !segmented.pagination.hasMore ? "not-allowed" : "pointer",
                }}
              >
                <span>Next</span>
                <ChevronRight style={{ width: "14px", height: "14px" }} />
              </button>
            </div>
          )}
      </div>
    </div>
  );
}
