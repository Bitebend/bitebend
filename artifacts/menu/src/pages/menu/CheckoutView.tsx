import { type FormEvent } from "react";
import {
  ArrowLeft,
  ShoppingBag,
  UtensilsCrossed,
  User,
  Phone,
  Loader2,
  CheckCircle2,
  BedDouble,
  ShieldCheck,
  KeyRound,
  Lock,
} from "lucide-react";
import type { RestaurantData, CartItem, OrderType, HotelVerifiedStay } from "./types";

interface Props {
  restaurant: RestaurantData;
  cart: CartItem[];
  orderType: OrderType | null;
  manualTableNumber: string;
  roomNumber?: string | null;
  floorName?: string | null;
  otpRequired?: boolean;
  roomPhoneLock?: boolean;
  verifiedPhoneTenDigit?: string | null;
  verifiedActiveStay?: HotelVerifiedStay | null;
  linkToHotelStay?: boolean;
  onLinkToHotelStayChange?: (linked: boolean) => void;
  onSwitchVerifiedPhone?: () => void;
  roomPinRequired?: boolean;
  roomPinVerified?: boolean;
  roomPinResetPending?: boolean;
  roomPinRevoked?: boolean;
  roomPinInput?: string;
  onRoomPinInputChange?: (pin: string) => void;
  roomPinVerifying?: boolean;
  roomPinError?: string;
  roomPinForgotSubmitting?: boolean;
  roomPinForgotNotice?: string;
  onVerifyRoomPin?: () => Promise<void> | void;
  onForgotRoomPin?: () => Promise<void> | void;
  customerName: string;
  onCustomerNameChange: (name: string) => void;
  customerPhone: string;
  onCustomerPhoneChange: (phone: string) => void;
  notes: string;
  onNotesChange: (notes: string) => void;
  subtotal: number;
  tax: number;
  total: number;
  placing: boolean;
  placeError: string;
  onSubmit: (e: FormEvent) => void;
  onBack: () => void;
}

const C = {
  orange: "#ea580c",
  bg: "#faf9f6",
  card: "#ffffff",
  border: "#ede8e3",
  ink: "#1a0a00",
  muted: "#6b7280",
  mutedBg: "#f5f0eb",
  green: "#16a34a",
  red: "#dc2626",
  inputBorder: "#d1c9bf",
} as const;

function SectionCard({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      backgroundColor: C.card,
      borderRadius: "16px",
      border: `1px solid ${C.border}`,
      overflow: "hidden",
    }}>
      {children}
    </div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div style={{
      padding: "12px 16px 0",
      fontSize: "10px", fontWeight: 700,
      letterSpacing: "0.08em", textTransform: "uppercase" as const,
      color: C.muted,
    }}>
      {children}
    </div>
  );
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return (
    <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: C.ink, marginBottom: "6px" }}>
      {children}
    </label>
  );
}

export function CheckoutView({
  restaurant,
  cart,
  orderType,
  manualTableNumber,
  roomNumber,
  floorName,
  otpRequired = false,
  roomPhoneLock = false,
  verifiedPhoneTenDigit,
  verifiedActiveStay,
  linkToHotelStay = false,
  onLinkToHotelStayChange,
  onSwitchVerifiedPhone,
  roomPinRequired = false,
  roomPinVerified = false,
  roomPinResetPending = false,
  roomPinRevoked = false,
  roomPinInput = "",
  onRoomPinInputChange,
  roomPinVerifying = false,
  roomPinError = "",
  roomPinForgotSubmitting = false,
  roomPinForgotNotice = "",
  onVerifyRoomPin,
  onForgotRoomPin,
  customerName,
  onCustomerNameChange,
  customerPhone,
  onCustomerPhoneChange,
  notes,
  onNotesChange,
  subtotal,
  tax,
  total,
  placing,
  placeError,
  onSubmit,
  onBack,
}: Props) {
  const isPhoneLockedToVerified =
    Boolean(otpRequired && verifiedPhoneTenDigit) &&
    (orderType === "room_service" || (orderType === "dine_in" && linkToHotelStay));
  const inputStyle: React.CSSProperties = {
    width: "100%", height: "44px",
    paddingLeft: "40px", paddingRight: "12px",
    borderRadius: "10px",
    border: `1.5px solid ${C.inputBorder}`,
    backgroundColor: "#fff",
    fontSize: "14px", color: C.ink,
    outline: "none",
    boxSizing: "border-box",
  };

  return (
    <div style={{ minHeight: "100dvh", backgroundColor: C.bg }}>

      {/* ── Sticky header ──────────────────────────────────────── */}
      <div style={{
        position: "sticky", top: 0, zIndex: 20,
        backgroundColor: C.card,
        borderBottom: `1px solid ${C.border}`,
        paddingTop: "env(safe-area-inset-top, 0px)",
      }}>
        <div style={{
          height: "56px",
          padding: "0 16px",
          display: "flex", alignItems: "center", gap: "12px",
        }}>
          <button
            onClick={onBack}
            aria-label="Back to cart"
            style={{
              width: "36px", height: "36px", borderRadius: "50%",
              backgroundColor: C.mutedBg,
              display: "flex", alignItems: "center", justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <ArrowLeft style={{ width: "18px", height: "18px", color: C.muted }} />
          </button>

          <h1 style={{ flex: 1, fontWeight: 700, fontSize: "17px", color: C.ink }}>
            Checkout
          </h1>

          <div style={{
            display: "flex", alignItems: "center", gap: "5px",
            backgroundColor: C.mutedBg,
            borderRadius: "9999px",
            padding: "4px 10px",
            fontSize: "12px", fontWeight: 600, color: C.muted,
            flexShrink: 0,
          }}>
            {orderType === "take_away" ? (
              <>
                <ShoppingBag style={{ width: "12px", height: "12px" }} />
                Take Away
              </>
            ) : orderType === "room_service" ? (
              <>
                <BedDouble style={{ width: "12px", height: "12px" }} />
                {roomNumber ? `Room ${roomNumber}` : "Room Service"}
              </>
            ) : (
              <>
                <UtensilsCrossed style={{ width: "12px", height: "12px" }} />
                {restaurant.seatingLabel} {manualTableNumber}
              </>
            )}
          </div>
        </div>
      </div>

      <form onSubmit={onSubmit} style={{ padding: "16px", paddingBottom: "24px", maxWidth: "512px", margin: "0 auto", display: "flex", flexDirection: "column", gap: "14px" }}>

        {/* ── Contact Info ──────────────────────────────────────── */}
        <SectionCard>
          <SectionLabel>Contact Info</SectionLabel>
          <div style={{ padding: "12px 16px 16px", display: "flex", flexDirection: "column", gap: "12px" }}>

            <div>
              <FieldLabel>Your Name *</FieldLabel>
              <div style={{ position: "relative" }}>
                <User style={{
                  position: "absolute", left: "12px", top: "50%",
                  transform: "translateY(-50%)",
                  width: "16px", height: "16px", color: C.muted,
                }} />
                <input
                  style={inputStyle}
                  placeholder="Rahul Sharma"
                  value={customerName}
                  onChange={(e) => onCustomerNameChange(e.target.value)}
                  required
                  autoFocus={!customerName}
                />
              </div>
            </div>

            <div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px" }}>
                <label style={{ fontSize: "12px", fontWeight: 600, color: C.ink }}>
                  WhatsApp Number *
                </label>
                {isPhoneLockedToVerified ? (
                  <span style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    fontSize: "11px",
                    fontWeight: 600,
                    color: C.green,
                  }}>
                    <ShieldCheck style={{ width: "12px", height: "12px" }} />
                    OTP Verified
                  </span>
                ) : !otpRequired && orderType === "room_service" && roomPhoneLock ? (
                  <span style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    fontSize: "11px",
                    fontWeight: 600,
                    color: "#9a3412",
                  }}>
                    Room-Locked Phone
                  </span>
                ) : null}
              </div>
              <div style={{ position: "relative" }}>
                <Phone style={{
                  position: "absolute", left: "12px", top: "50%",
                  transform: "translateY(-50%)",
                  width: "16px", height: "16px", color: C.muted,
                }} />
                <input
                  style={{
                    ...inputStyle,
                    backgroundColor: isPhoneLockedToVerified ? "#f9fafb" : "#fff",
                    color: isPhoneLockedToVerified ? "#374151" : C.ink,
                  }}
                  placeholder="10-digit number"
                  type="tel"
                  inputMode="numeric"
                  maxLength={10}
                  readOnly={isPhoneLockedToVerified}
                  value={isPhoneLockedToVerified && verifiedPhoneTenDigit ? verifiedPhoneTenDigit : customerPhone}
                  onChange={(e) => {
                    if (isPhoneLockedToVerified) return;
                    const v = e.target.value.replace(/\D/g, "").slice(0, 10);
                    onCustomerPhoneChange(v);
                  }}
                  required
                />
              </div>
              {orderType === "room_service" && isPhoneLockedToVerified && onSwitchVerifiedPhone && (
                <button
                  type="button"
                  onClick={onSwitchVerifiedPhone}
                  style={{
                    marginTop: "6px",
                    fontSize: "11px",
                    fontWeight: 600,
                    color: C.orange,
                    background: "none",
                    border: "none",
                    padding: 0,
                    cursor: "pointer",
                    textDecoration: "underline",
                  }}
                >
                  Change verified mobile number
                </button>
              )}
            </div>

            {orderType === "room_service" && (
              <div style={{
                backgroundColor: "#fff7ed",
                border: "1px solid #fed7aa",
                borderRadius: "10px",
                padding: "10px 12px",
                fontSize: "12px",
                color: "#9a3412",
                display: "flex",
                alignItems: "flex-start",
                gap: "8px",
              }}>
                <BedDouble style={{ width: "15px", height: "15px", color: C.orange, flexShrink: 0, marginTop: "1px" }} />
                <div>
                  <span style={{ fontWeight: 700 }}>
                    Delivering to {floorName ? `${floorName} · ` : ""}Room {roomNumber}
                  </span>
                  {restaurant.hotelOrderHandlingMode === "combined" && (
                    <p style={{ margin: "2px 0 0", fontSize: "11px", color: "#9a3412" }}>
                      Combined hotel billing is active — this order links to your active stay.
                    </p>
                  )}
                </div>
              </div>
            )}

            {orderType === "dine_in" &&
              restaurant.businessType === "hotel" &&
              (verifiedActiveStay || !otpRequired) &&
              onLinkToHotelStayChange && (
                <label
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "10px",
                    backgroundColor: linkToHotelStay ? "#fff7ed" : "#faf9f6",
                    border: `1px solid ${linkToHotelStay ? "#fed7aa" : C.border}`,
                    borderRadius: "10px",
                    padding: "10px 12px",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={linkToHotelStay}
                    onChange={(e) => {
                      const next = e.target.checked;
                      onLinkToHotelStayChange(next);
                      if (next && otpRequired && verifiedPhoneTenDigit) {
                        onCustomerPhoneChange(verifiedPhoneTenDigit);
                      }
                    }}
                    style={{ marginTop: "2px", accentColor: C.orange }}
                  />
                  <div style={{ fontSize: "12px", color: C.ink }}>
                    <div style={{ fontWeight: 700 }}>
                      {verifiedActiveStay
                        ? `Link to my hotel stay (Room ${verifiedActiveStay.roomNumber})`
                        : "Link to my hotel stay"}
                    </div>
                    <div style={{ fontSize: "11px", color: C.muted, marginTop: "2px" }}>
                      {verifiedActiveStay
                        ? restaurant.hotelOrderHandlingMode === "combined"
                          ? "Combines this dining order with your active room stay."
                          : "Associates this dining order with your active hotel stay."
                        : "Uses your checked-in mobile number above to associate this dining order with your active hotel stay."}
                    </div>
                  </div>
                </label>
              )}

            {(orderType === "room_service" || (orderType === "dine_in" && linkToHotelStay)) &&
              restaurant.businessType === "hotel" &&
              (roomPinRequired || roomPinResetPending || roomPinRevoked || roomPinVerified || Boolean(roomPinForgotNotice)) && (
                <div
                  style={{
                    borderRadius: "10px",
                    border: `1px solid ${
                      roomPinVerified && !roomPinResetPending && !roomPinRevoked
                        ? "#bbf7d0"
                        : roomPinResetPending
                          ? "#fde68a"
                          : "#fed7aa"
                    }`,
                    backgroundColor:
                      roomPinVerified && !roomPinResetPending && !roomPinRevoked
                        ? "#f0fdf4"
                        : roomPinResetPending
                          ? "#fffbeb"
                          : "#fff7ed",
                    padding: "10px 12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                  }}
                >
                  {roomPinResetPending ? (
                    <div style={{ display: "flex", alignItems: "flex-start", gap: "8px" }}>
                      <KeyRound style={{ width: "15px", height: "15px", color: "#b45309", flexShrink: 0, marginTop: "1px" }} />
                      <div style={{ fontSize: "12px", color: "#92400e", lineHeight: 1.45 }}>
                        <div style={{ fontWeight: 700 }}>Room PIN Reset Pending</div>
                        <div>
                          {roomPinForgotNotice ||
                            "Your Room PIN reset request has been submitted. Please ask the hotel to send you a secure reset link through Bitebend Messaging."}
                        </div>
                      </div>
                    </div>
                  ) : roomPinRevoked ? (
                    <div style={{ display: "flex", alignItems: "flex-start", gap: "8px" }}>
                      <Lock style={{ width: "15px", height: "15px", color: C.red, flexShrink: 0, marginTop: "1px" }} />
                      <div style={{ fontSize: "12px", color: "#991b1b", lineHeight: 1.45 }}>
                        <div style={{ fontWeight: 700 }}>Room PIN Revoked</div>
                        <div>Your Room PIN was revoked by hotel staff. Please contact reception.</div>
                      </div>
                    </div>
                  ) : roomPinVerified ? (
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <ShieldCheck style={{ width: "15px", height: "15px", color: C.green, flexShrink: 0 }} />
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#15803d" }}>
                        Room PIN verified for your hotel stay
                      </span>
                    </div>
                  ) : (
                    <>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", fontWeight: 700, color: C.ink }}>
                          <KeyRound style={{ width: "14px", height: "14px", color: C.orange }} />
                          Verify 4-Digit Room PIN *
                        </span>
                        <button
                          type="button"
                          disabled={roomPinForgotSubmitting}
                          onClick={() => void onForgotRoomPin?.()}
                          style={{
                            fontSize: "11px",
                            fontWeight: 700,
                            color: C.orange,
                            background: "none",
                            border: "none",
                            padding: 0,
                            cursor: roomPinForgotSubmitting ? "not-allowed" : "pointer",
                            textDecoration: "underline",
                          }}
                        >
                          {roomPinForgotSubmitting ? "Submitting…" : "Forgot PIN?"}
                        </button>
                      </div>
                      <p style={{ fontSize: "11px", color: "#7c2d12", margin: 0, lineHeight: 1.4 }}>
                        Enter your 4-digit Room PIN activated via Bitebend Messaging to authorize this stay order.
                      </p>
                      <div style={{ display: "flex", gap: "8px" }}>
                        <input
                          type="password"
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          maxLength={4}
                          placeholder="••••"
                          value={roomPinInput}
                          onChange={(e) => {
                            const v = e.target.value.replace(/\D/g, "").slice(0, 4);
                            onRoomPinInputChange?.(v);
                          }}
                          style={{
                            flex: 1,
                            height: "38px",
                            padding: "0 12px",
                            borderRadius: "10px",
                            border: `1.5px solid ${C.inputBorder}`,
                            backgroundColor: "#fff",
                            fontSize: "16px",
                            fontWeight: 700,
                            letterSpacing: "0.28em",
                            textAlign: "center",
                            color: C.ink,
                            outline: "none",
                            boxSizing: "border-box",
                          }}
                        />
                        <button
                          type="button"
                          disabled={roomPinVerifying || roomPinInput.length !== 4}
                          onClick={() => void onVerifyRoomPin?.()}
                          style={{
                            height: "38px",
                            padding: "0 14px",
                            borderRadius: "10px",
                            border: "none",
                            backgroundColor: roomPinInput.length === 4 ? C.orange : "#d1c9bf",
                            color: "#fff",
                            fontSize: "12px",
                            fontWeight: 700,
                            cursor: roomPinInput.length === 4 && !roomPinVerifying ? "pointer" : "not-allowed",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            flexShrink: 0,
                          }}
                        >
                          {roomPinVerifying && <Loader2 style={{ width: "13px", height: "13px" }} />}
                          Verify PIN
                        </button>
                      </div>
                      {roomPinError && (
                        <p role="alert" style={{ fontSize: "11px", color: C.red, margin: 0, fontWeight: 600 }}>
                          {roomPinError}
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}

            <div>
              <FieldLabel>Special Requests <span style={{ fontWeight: 400, color: C.muted }}>(optional)</span></FieldLabel>
              <textarea
                style={{
                  width: "100%", padding: "10px 12px",
                  borderRadius: "10px",
                  border: `1.5px solid ${C.inputBorder}`,
                  backgroundColor: "#fff",
                  fontSize: "14px", color: C.ink,
                  outline: "none", resize: "none",
                  boxSizing: "border-box",
                  lineHeight: "1.5",
                }}
                placeholder="No onions, extra spicy, allergies…"
                rows={2}
                value={notes}
                onChange={(e) => onNotesChange(e.target.value)}
              />
            </div>
          </div>
        </SectionCard>

        {/* ── Order Summary ─────────────────────────────────────── */}
        <SectionCard>
          <SectionLabel>Order Summary</SectionLabel>
          <div style={{ padding: "10px 16px 16px" }}>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "10px" }}>
              {cart.map((c) => (
                <div key={c.item.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flex: 1, minWidth: 0 }}>
                    <div style={{
                      width: "8px", height: "8px", borderRadius: "2px", flexShrink: 0,
                      backgroundColor: c.item.isVeg ? C.green : C.red,
                    }} />
                    <span style={{ fontSize: "13px", color: C.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {c.quantity}× {c.item.name}
                    </span>
                  </div>
                  <span style={{ fontSize: "13px", fontWeight: 600, color: C.ink, flexShrink: 0 }}>
                    ₹{c.item.price * c.quantity}
                  </span>
                </div>
              ))}
            </div>

            <div style={{ borderTop: `1px solid ${C.border}`, paddingTop: "10px", display: "flex", flexDirection: "column", gap: "6px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: "13px", color: C.muted }}>
                <span>Subtotal</span>
                <span>₹{subtotal.toFixed(2)}</span>
              </div>
              {tax > 0 && (
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: "13px", color: C.muted }}>
                  <span>Tax ({restaurant.taxPercent}%)</span>
                  <span>₹{tax.toFixed(2)}</span>
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "2px" }}>
                <span style={{ fontWeight: 700, fontSize: "15px", color: C.ink }}>Total</span>
                <span style={{ fontWeight: 800, fontSize: "17px", color: C.orange }}>₹{total.toFixed(2)}</span>
              </div>
            </div>
          </div>
        </SectionCard>

        {/* Error */}
        {placeError && (
          <div style={{
            backgroundColor: "#fef2f2", border: "1px solid #fecaca",
            borderRadius: "10px", padding: "10px 14px",
            fontSize: "13px", color: C.red,
          }}>
            {placeError}
          </div>
        )}

        {/* ── Place Order CTA ────────────────────────────────────── */}
        <button
          type="submit"
          disabled={placing}
          style={{
            width: "100%", height: "52px",
            borderRadius: "14px",
            backgroundColor: C.orange,
            color: "#fff",
            fontWeight: 700, fontSize: "16px",
            display: "flex", alignItems: "center", justifyContent: "center", gap: "8px",
            opacity: placing ? 0.65 : 1,
            boxShadow: "0 4px 16px rgba(234,88,12,0.30)",
          }}
        >
          {placing ? (
            <Loader2 style={{ width: "18px", height: "18px" }} />
          ) : (
            <CheckCircle2 style={{ width: "18px", height: "18px" }} />
          )}
          {placing ? "Placing Order…" : `Place Order · ₹${total.toFixed(2)}`}
        </button>
      </form>
    </div>
  );
}
