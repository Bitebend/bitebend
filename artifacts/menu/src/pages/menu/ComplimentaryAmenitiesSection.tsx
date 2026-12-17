import { useState, useEffect, useCallback, useRef } from "react";
import { Gift, Plus, Minus, CheckCircle2, Clock, RefreshCw, Loader2, Sparkles } from "lucide-react";
import { resolveImageUrl } from "@/lib/image";
import { fetchWithTimeout, safeJson, TIMEOUTS } from "@/lib/net";
import type {
  HotelComplimentaryAmenityPublic,
  HotelAmenityRequestRecord,
} from "./types";

const rawBase: string = import.meta.env.VITE_API_URL ?? "";
const BASE: string = rawBase.includes("api-server-production-78de.up.railway.app") ? "" : rawBase;

interface Props {
  restaurantId: number;
  amenities: HotelComplimentaryAmenityPublic[];
  roomId: number | null;
  roomNumber?: string | null;
  floorName?: string | null;
  guestPhone: string;
  onGuestPhoneChange?: (phone: string) => void;
  verifiedPhoneTenDigit?: string | null;
  hotelPhoneToken?: string;
  otpRequired?: boolean;
  defaultGuestName?: string;
  hidePhoneInput?: boolean;
}

const STATUS_STYLE: Record<
  HotelAmenityRequestRecord["status"],
  { label: string; bg: string; color: string; border: string }
> = {
  pending: { label: "Pending", bg: "#fffbeb", color: "#b45309", border: "#fde68a" },
  processing: { label: "Processing", bg: "#eff6ff", color: "#1d4ed8", border: "#bfdbfe" },
  delivered: { label: "Delivered", bg: "#f0fdf4", color: "#15803d", border: "#bbf7d0" },
  cancelled: { label: "Cancelled", bg: "#f3f4f6", color: "#4b5563", border: "#e5e7eb" },
};

export function ComplimentaryAmenitiesSection({
  restaurantId,
  amenities,
  roomId,
  roomNumber,
  floorName,
  guestPhone,
  onGuestPhoneChange,
  verifiedPhoneTenDigit,
  hotelPhoneToken,
  otpRequired = false,
  defaultGuestName = "",
  hidePhoneInput = false,
}: Props) {
  const [quantities, setQuantities] = useState<Record<number, number>>({});
  const [notesByAmenity, setNotesByAmenity] = useState<Record<number, string>>({});
  const [submittingIds, setSubmittingIds] = useState<Set<number>>(() => new Set());
  const submittingIdsRef = useRef<Set<number>>(new Set());
  const [feedback, setFeedback] = useState<{ type: "ok" | "err"; text: string } | null>(null);
  const [requests, setRequests] = useState<HotelAmenityRequestRecord[]>([]);
  const [loadingRequests, setLoadingRequests] = useState(false);
  const [requestsError, setRequestsError] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<Record<number, boolean>>({});

  const effectivePhone = otpRequired
    ? (verifiedPhoneTenDigit ?? "").trim()
    : guestPhone.trim();

  const fetchRequests = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!roomId) {
        setRequests([]);
        setRequestsError(null);
        return;
      }
      if (otpRequired && !hotelPhoneToken) {
        setRequests([]);
        setRequestsError(null);
        return;
      }
      if (!otpRequired && !/^[6-9]\d{9}$/.test(effectivePhone)) {
        setRequests([]);
        setRequestsError(null);
        return;
      }

      const silent = opts?.silent === true;
      if (!silent) setLoadingRequests(true);
      try {
        const headers: Record<string, string> = {};
        if (hotelPhoneToken) {
          headers["x-customer-phone-token"] = hotelPhoneToken;
        }
        const qs = new URLSearchParams({ roomId: String(roomId) });
        if (!otpRequired && effectivePhone) {
          qs.set("phone", effectivePhone);
        }
        const res = await fetchWithTimeout(
          `${BASE}/api/menu/${restaurantId}/hotel/amenity-requests?${qs.toString()}`,
          { credentials: "include", headers },
          TIMEOUTS.SHORT,
        );
        const data = await safeJson<{ requests?: HotelAmenityRequestRecord[]; error?: string }>(res);
        if (!res.ok) {
          setRequests([]);
          setRequestsError(data.error ?? "Unable to load room service request history.");
          return;
        }
        setRequestsError(null);
        if (Array.isArray(data.requests)) {
          setRequests(data.requests);
        }
      } catch {
        if (!silent) {
          setRequestsError("Could not refresh request status. Please try again.");
        }
      } finally {
        if (!silent) setLoadingRequests(false);
      }
    },
    [restaurantId, roomId, otpRequired, hotelPhoneToken, effectivePhone],
  );

  useEffect(() => {
    void fetchRequests();
  }, [fetchRequests]);

  useEffect(() => {
    if (!roomId) return;
    if (otpRequired && !hotelPhoneToken) return;
    if (!otpRequired && !/^[6-9]\d{9}$/.test(effectivePhone)) return;
    const timer = window.setInterval(() => {
      void fetchRequests({ silent: true });
    }, 10000);
    return () => window.clearInterval(timer);
  }, [roomId, otpRequired, hotelPhoneToken, effectivePhone, fetchRequests]);

  const handleSubmitAmenity = async (amenity: HotelComplimentaryAmenityPublic) => {
    if (submittingIdsRef.current.has(amenity.id)) {
      return;
    }
    if (!roomId) {
      setFeedback({ type: "err", text: "Please select a checked-in room first." });
      return;
    }
    if (!otpRequired && !/^[6-9]\d{9}$/.test(effectivePhone)) {
      setFeedback({
        type: "err",
        text: "Please enter a valid 10-digit mobile number to request room service.",
      });
      return;
    }

    const qty = Math.min(amenity.maxQuantity, Math.max(1, quantities[amenity.id] ?? 1));
    const note = (notesByAmenity[amenity.id] ?? "").trim();

    submittingIdsRef.current.add(amenity.id);
    setSubmittingIds(new Set(submittingIdsRef.current));
    setFeedback(null);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (hotelPhoneToken) {
        headers["x-customer-phone-token"] = hotelPhoneToken;
      }
      const res = await fetchWithTimeout(
        `${BASE}/api/menu/${restaurantId}/hotel/amenity-requests`,
        {
          method: "POST",
          credentials: "include",
          headers,
          body: JSON.stringify({
            roomId,
            amenityId: amenity.id,
            quantity: qty,
            customerPhone: effectivePhone || undefined,
            customerName: defaultGuestName.trim() || undefined,
            notes: note || undefined,
          }),
        },
        TIMEOUTS.DEFAULT,
      );
      const data = await safeJson<HotelAmenityRequestRecord & { error?: string }>(res);
      if (!res.ok) {
        setFeedback({
          type: "err",
          text: data.error ?? "Unable to submit complimentary service request.",
        });
        return;
      }

      setNotesByAmenity((prev) => ({ ...prev, [amenity.id]: "" }));
      setQuantities((prev) => ({ ...prev, [amenity.id]: 1 }));
      setRequestsError(null);
      setRequests((prev) => [data, ...prev.filter((r) => r.id !== data.id)]);
      setFeedback({
        type: "ok",
        text: `Requested ${qty}× ${amenity.name} for Room ${roomNumber ?? ""} (Complimentary · ₹0).`,
      });
    } catch {
      setFeedback({ type: "err", text: "Network error. Please try again." });
    } finally {
      submittingIdsRef.current.delete(amenity.id);
      setSubmittingIds(new Set(submittingIdsRef.current));
    }
  };

  if (amenities.length === 0 && requests.length === 0 && !requestsError) {
    return null;
  }

  return (
    <section
      aria-label="Complimentary Hotel Services"
      style={{
        padding: "16px 14px 0",
        paddingBottom: "calc(104px + env(safe-area-inset-bottom, 0px))",
        maxWidth: "640px",
        margin: "0 auto",
      }}
    >
      {/* Visual divider */}
      <div
        style={{
          borderTop: "2px dashed #e7dfd5",
          paddingTop: "20px",
          marginBottom: "14px",
        }}
      >
        <div
          style={{
            backgroundColor: "#f0fdf4",
            border: "1px solid #bbf7d0",
            borderRadius: "16px",
            padding: "14px 16px",
            display: "flex",
            alignItems: "flex-start",
            gap: "12px",
          }}
        >
          <div
            style={{
              width: "38px",
              height: "38px",
              borderRadius: "12px",
              backgroundColor: "#dcfce7",
              border: "1px solid #86efac",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <Gift style={{ width: "18px", height: "18px", color: "#15803d" }} />
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
              <h2 style={{ fontSize: "15px", fontWeight: 800, color: "#14532d", margin: 0 }}>
                Complimentary Hotel Services (₹0)
              </h2>
              {roomNumber && (
                <span
                  style={{
                    fontSize: "11px",
                    fontWeight: 700,
                    color: "#166534",
                    backgroundColor: "#dcfce7",
                    border: "1px solid #86efac",
                    borderRadius: "8px",
                    padding: "2px 8px",
                  }}
                >
                  {floorName ? `${floorName} · ` : ""}Room {roomNumber}
                </span>
              )}
            </div>
            <p style={{ fontSize: "12px", color: "#166534", margin: "4px 0 0", lineHeight: 1.45 }}>
              Included with your stay — requests go directly to room service staff and never add to your food bill.
            </p>
          </div>
        </div>
      </div>

      {/* Inline phone fallback if OTP is disabled and phone is not filled */}
      {!hidePhoneInput && !otpRequired && !/^[6-9]\d{9}$/.test(effectivePhone) && (
        <div
          style={{
            backgroundColor: "#fff",
            border: "1px solid #ede8e3",
            borderRadius: "14px",
            padding: "12px 14px",
            marginBottom: "12px",
          }}
        >
          <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#1a0a00", marginBottom: "6px" }}>
            Your 10-digit Mobile Number (for complimentary requests)
          </label>
          <input
            type="tel"
            inputMode="numeric"
            maxLength={10}
            placeholder="10-digit mobile number"
            value={guestPhone}
            onChange={(e) => onGuestPhoneChange?.(e.target.value.replace(/\D/g, "").slice(0, 10))}
            style={{
              width: "100%",
              height: "38px",
              padding: "0 12px",
              borderRadius: "10px",
              border: "1.5px solid #d1c9bf",
              fontSize: "13px",
              color: "#1a0a00",
              boxSizing: "border-box",
            }}
          />
        </div>
      )}

      {/* Feedback banner */}
      {feedback && (
        <div
          role={feedback.type === "err" ? "alert" : "status"}
          style={{
            backgroundColor: feedback.type === "ok" ? "#f0fdf4" : "#fef2f2",
            border: `1px solid ${feedback.type === "ok" ? "#bbf7d0" : "#fecaca"}`,
            color: feedback.type === "ok" ? "#166534" : "#dc2626",
            borderRadius: "12px",
            padding: "10px 12px",
            fontSize: "12px",
            fontWeight: 600,
            marginBottom: "12px",
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          {feedback.type === "ok" && <CheckCircle2 style={{ width: "15px", height: "15px", flexShrink: 0 }} />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Amenity Cards */}
      {amenities.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {amenities.map((amenity) => {
            const qty = Math.min(amenity.maxQuantity, Math.max(1, quantities[amenity.id] ?? 1));
            const isSubmitting = submittingIds.has(amenity.id);
            const imgSrc = amenity.imageUrl && !brokenImages[amenity.id] ? resolveImageUrl(amenity.imageUrl) : null;

            return (
              <div
                key={amenity.id}
                data-testid={`amenity-card-${amenity.id}`}
                style={{
                  backgroundColor: "#ffffff",
                  border: "1px solid #ede8e3",
                  borderRadius: "16px",
                  padding: "14px",
                  boxShadow: "0 1px 4px rgba(0,0,0,0.04)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "10px",
                }}
              >
                <div style={{ display: "flex", gap: "12px", alignItems: "flex-start" }}>
                  {imgSrc ? (
                    <img
                      src={imgSrc}
                      alt={amenity.name}
                      onError={() => setBrokenImages((prev) => ({ ...prev, [amenity.id]: true }))}
                      style={{
                        width: "56px",
                        height: "56px",
                        borderRadius: "12px",
                        objectFit: "cover",
                        border: "1px solid #ede8e3",
                        flexShrink: 0,
                      }}
                    />
                  ) : (
                    <div
                      style={{
                        width: "56px",
                        height: "56px",
                        borderRadius: "12px",
                        backgroundColor: "#f0fdf4",
                        border: "1px solid #bbf7d0",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                      }}
                    >
                      <Sparkles style={{ width: "22px", height: "22px", color: "#15803d" }} />
                    </div>
                  )}

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                      <h3 style={{ fontSize: "14px", fontWeight: 700, color: "#1a0a00", margin: 0 }}>
                        {amenity.name}
                      </h3>
                      <span
                        style={{
                          fontSize: "11px",
                          fontWeight: 700,
                          color: "#15803d",
                          backgroundColor: "#dcfce7",
                          border: "1px solid #86efac",
                          borderRadius: "8px",
                          padding: "2px 8px",
                          flexShrink: 0,
                        }}
                      >
                        Complimentary · ₹0
                      </span>
                    </div>
                    {amenity.description && (
                      <p style={{ fontSize: "12px", color: "#6b7280", margin: "4px 0 0", lineHeight: 1.4 }}>
                        {amenity.description}
                      </p>
                    )}
                    <p style={{ fontSize: "11px", color: "#9ca3af", margin: "4px 0 0" }}>
                      Up to {amenity.maxQuantity} per request
                    </p>
                  </div>
                </div>

                {/* Note + Stepper + Request Button */}
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
                  <input
                    type="text"
                    maxLength={120}
                    placeholder="Optional note (e.g. deliver in 10 mins)"
                    value={notesByAmenity[amenity.id] ?? ""}
                    onChange={(e) =>
                      setNotesByAmenity((prev) => ({ ...prev, [amenity.id]: e.target.value }))
                    }
                    style={{
                      flex: "1 1 160px",
                      height: "36px",
                      padding: "0 10px",
                      borderRadius: "10px",
                      border: "1px solid #e5e0d8",
                      backgroundColor: "#faf9f6",
                      fontSize: "12px",
                      color: "#1a0a00",
                      outline: "none",
                      boxSizing: "border-box",
                    }}
                  />

                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      border: "1px solid #e5e0d8",
                      borderRadius: "10px",
                      backgroundColor: "#faf9f6",
                      height: "36px",
                    }}
                  >
                    <button
                      type="button"
                      aria-label={`Decrease ${amenity.name} quantity`}
                      disabled={qty <= 1 || isSubmitting}
                      onClick={() =>
                        setQuantities((prev) => ({
                          ...prev,
                          [amenity.id]: Math.max(1, (prev[amenity.id] ?? 1) - 1),
                        }))
                      }
                      style={{
                        width: "32px",
                        height: "100%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: qty <= 1 ? "#9ca3af" : "#1a0a00",
                        background: "none",
                        border: "none",
                        cursor: qty <= 1 ? "not-allowed" : "pointer",
                      }}
                    >
                      <Minus style={{ width: "13px", height: "13px" }} />
                    </button>
                    <span
                      style={{
                        minWidth: "24px",
                        textAlign: "center",
                        fontSize: "13px",
                        fontWeight: 700,
                        color: "#1a0a00",
                      }}
                    >
                      {qty}
                    </span>
                    <button
                      type="button"
                      aria-label={`Increase ${amenity.name} quantity`}
                      disabled={qty >= amenity.maxQuantity || isSubmitting}
                      onClick={() =>
                        setQuantities((prev) => ({
                          ...prev,
                          [amenity.id]: Math.min(amenity.maxQuantity, (prev[amenity.id] ?? 1) + 1),
                        }))
                      }
                      style={{
                        width: "32px",
                        height: "100%",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: qty >= amenity.maxQuantity ? "#9ca3af" : "#1a0a00",
                        background: "none",
                        border: "none",
                        cursor: qty >= amenity.maxQuantity ? "not-allowed" : "pointer",
                      }}
                    >
                      <Plus style={{ width: "13px", height: "13px" }} />
                    </button>
                  </div>

                  <button
                    type="button"
                    disabled={isSubmitting || !roomId}
                    onClick={() => void handleSubmitAmenity(amenity)}
                    style={{
                      height: "36px",
                      padding: "0 14px",
                      borderRadius: "10px",
                      border: "none",
                      backgroundColor: isSubmitting || !roomId ? "#d1d5db" : "#15803d",
                      color: "#ffffff",
                      fontSize: "12px",
                      fontWeight: 700,
                      cursor: isSubmitting || !roomId ? "not-allowed" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      flexShrink: 0,
                    }}
                  >
                    {isSubmitting && <Loader2 style={{ width: "13px", height: "13px" }} />}
                    <span>{isSubmitting ? "Submitting…" : "Request Service"}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {requestsError && (
        <div
          role="alert"
          style={{
            marginTop: "14px",
            backgroundColor: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#dc2626",
            borderRadius: "12px",
            padding: "10px 12px",
            fontSize: "12px",
            fontWeight: 600,
          }}
        >
          {requestsError}
        </div>
      )}

      {/* Active & Recent Requests for this Room Stay */}
      {requests.length > 0 && (
        <div
          style={{
            marginTop: "18px",
            backgroundColor: "#ffffff",
            border: "1px solid #ede8e3",
            borderRadius: "16px",
            padding: "14px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "10px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <Clock style={{ width: "14px", height: "14px", color: "#15803d" }} />
              <h3 style={{ fontSize: "13px", fontWeight: 700, color: "#1a0a00", margin: 0 }}>
                Your Room Service Requests
              </h3>
            </div>
            <button
              type="button"
              disabled={loadingRequests}
              onClick={() => void fetchRequests()}
              style={{
                fontSize: "11px",
                fontWeight: 600,
                color: "#ea580c",
                background: "none",
                border: "none",
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
              }}
            >
              <RefreshCw style={{ width: "12px", height: "12px" }} />
              <span>{loadingRequests ? "Updating…" : "Refresh"}</span>
            </button>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {requests.map((req) => {
              const st = STATUS_STYLE[req.status] ?? STATUS_STYLE.pending;
              return (
                <div
                  key={req.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    padding: "9px 10px",
                    borderRadius: "10px",
                    backgroundColor: "#faf9f6",
                    border: "1px solid #ede8e3",
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: "12px", fontWeight: 700, color: "#1a0a00" }}>
                      {req.quantity}× {req.amenityName}
                    </div>
                    <div style={{ fontSize: "11px", color: "#6b7280", marginTop: "2px" }}>
                      Complimentary (₹0) · {new Date(req.requestedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                    </div>
                    {req.notes && (
                      <div style={{ fontSize: "11px", color: "#4b5563", marginTop: "2px" }}>
                        Note: {req.notes}
                      </div>
                    )}
                  </div>
                  <span
                    style={{
                      fontSize: "11px",
                      fontWeight: 700,
                      color: st.color,
                      backgroundColor: st.bg,
                      border: `1px solid ${st.border}`,
                      borderRadius: "8px",
                      padding: "3px 8px",
                      flexShrink: 0,
                    }}
                  >
                    {st.label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
