import { useState } from "react";
import {
  ChefHat,
  CheckCircle2,
  UtensilsCrossed,
  ShoppingBag,
  MapPin,
  ArrowRight,
  BedDouble,
  Lock,
  ShieldCheck,
  Building2,
  Loader2,
  KeyRound,
  Gift,
} from "lucide-react";
import { resolveImageUrl } from "@/lib/image";
import { SidebarMenuButton } from "@/components/navigation/CustomerSidebar";
import type {
  RestaurantData,
  OrderType,
  TableData,
  HotelPublicMetadata,
  HotelVerifiedStay,
} from "./types";

const C = {
  orange:    "#ea580c",
  orangeBg:  "#fff7ed",
  orangeBdr: "#fed7aa",
  card:      "#ffffff",
  border:    "#ede8e3",
  ink:       "#1a0a00",
  muted:     "#6b7280",
  mutedBg:   "#f5f0eb",
  bg:        "#faf9f6",
  green:     "#16a34a",
} as const;

interface Props {
  restaurant: RestaurantData;
  orderType: OrderType | null;
  setOrderType: (t: OrderType) => void;
  takeAwayOnly: boolean;
  noDineInTables?: boolean;
  hasAreas: boolean;
  areas: string[];
  selectedArea: string | null;
  setSelectedArea: (a: string | null) => void;
  manualTableNumber: string;
  setManualTableNumber: (n: string) => void;
  selectedTableId: number | null;
  setSelectedTableId: (id: number | null) => void;
  tableInputError: string;
  setTableInputError: (e: string) => void;
  tablesInArea: TableData[];
  hotel?: HotelPublicMetadata | null;
  selectedFloorId?: number | null;
  setSelectedFloorId?: (id: number | null) => void;
  selectedRoomId?: number | null;
  setSelectedRoomId?: (id: number | null) => void;
  roomGuestPhone?: string;
  onRoomGuestPhoneChange?: (phone: string) => void;
  verifiedPhoneTenDigit?: string | null;
  verifiedActiveStay?: HotelVerifiedStay | null;
  otpChallengeId?: string | null;
  otpMaskedPhone?: string | null;
  otpSending?: boolean;
  otpConfirming?: boolean;
  otpError?: string;
  roomAccessError?: string;
  roomPinPrompted?: boolean;
  roomPinVerified?: boolean;
  roomPinResetPending?: boolean;
  roomPinInput?: string;
  onRoomPinInputChange?: (pin: string) => void;
  roomPinVerifying?: boolean;
  roomPinError?: string;
  roomPinForgotSubmitting?: boolean;
  roomPinForgotNotice?: string;
  onVerifyRoomPin?: () => Promise<void> | void;
  onForgotRoomPin?: () => Promise<void> | void;
  onRequestHotelOtp?: (phone: string) => Promise<void> | void;
  onConfirmHotelOtp?: (otp: string) => Promise<void> | void;
  onResetHotelOtp?: () => void;
  onClearRoomAccessError?: () => void;
  onContinue: () => void;
  onOpenAmenities?: () => void;
  canContinue?: boolean;
  checkingAvailability?: boolean;
  qrError?: string;
}

export function LandingView({
  restaurant,
  orderType,
  setOrderType,
  takeAwayOnly,
  noDineInTables = false,
  hasAreas,
  areas,
  selectedArea,
  setSelectedArea,
  manualTableNumber,
  setManualTableNumber,
  selectedTableId,
  setSelectedTableId,
  tableInputError,
  setTableInputError,
  tablesInArea,
  hotel,
  selectedFloorId = null,
  setSelectedFloorId,
  selectedRoomId = null,
  setSelectedRoomId,
  roomGuestPhone = "",
  onRoomGuestPhoneChange,
  verifiedPhoneTenDigit = null,
  verifiedActiveStay = null,
  otpChallengeId = null,
  otpMaskedPhone = null,
  otpSending = false,
  otpConfirming = false,
  otpError = "",
  roomAccessError = "",
  roomPinPrompted = false,
  roomPinVerified = false,
  roomPinResetPending = false,
  roomPinInput = "",
  onRoomPinInputChange,
  roomPinVerifying = false,
  roomPinError = "",
  roomPinForgotSubmitting = false,
  roomPinForgotNotice = "",
  onVerifyRoomPin,
  onForgotRoomPin,
  onRequestHotelOtp,
  onConfirmHotelOtp,
  onResetHotelOtp,
  onClearRoomAccessError,
  onContinue,
  onOpenAmenities,
  canContinue,
  checkingAvailability = false,
  qrError = "",
}: Props) {
  const isHotel = restaurant.businessType === "hotel";
  const otpRequired = hotel?.otpRequired === true;
  const hideDineIn = isHotel ? false : (takeAwayOnly || noDineInTables);
  const hotelFloors = hotel?.floors ?? [];
  const hotelRooms = hotel?.rooms ?? [];
  const roomsOnFloor = selectedFloorId !== null
    ? hotelRooms.filter((r) => r.floorId === selectedFloorId)
    : [];
  const selectedRoomObj = selectedRoomId !== null
    ? hotelRooms.find((r) => r.id === selectedRoomId) ?? null
    : null;

  const [otpPhoneInput, setOtpPhoneInput] = useState(verifiedPhoneTenDigit ?? "");
  const [otpCodeInput, setOtpCodeInput] = useState("");
  const [switchingPhone, setSwitchingPhone] = useState(false);

  const showOtpForm = !verifiedPhoneTenDigit || switchingPhone;
  const hasValidRoomGuestPhone = /^[6-9]\d{9}$/.test(roomGuestPhone.trim());

  const isReadyToContinue =
    canContinue !== undefined
      ? canContinue
      : Boolean(
          orderType &&
            (orderType === "take_away" ||
              (orderType === "room_service"
                ? selectedFloorId !== null &&
                  selectedRoomObj !== null &&
                  selectedRoomObj.isOccupied &&
                  (otpRequired
                    ? Boolean(verifiedPhoneTenDigit) && !switchingPhone
                    : hasValidRoomGuestPhone)
                : (!hasAreas || selectedArea) &&
                  selectedTableId !== null &&
                  manualTableNumber.trim() !== "" &&
                  tablesInArea.some((t) => t.id === selectedTableId && !t.isOccupied))),
        );
  const isCtaDisabled = !isReadyToContinue || checkingAvailability;

  const compactCard = false;

  /* ── Option-card style factory ───────────────────────────── */
  const optionCard = (active: boolean): React.CSSProperties => ({
    flex: 1,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: compactCard ? "8px" : "10px",
    padding: compactCard ? "12px 6px" : "16px 12px",
    borderRadius: "14px",
    border: `2px solid ${active ? C.orange : C.border}`,
    backgroundColor: active ? C.orangeBg : C.card,
    cursor: "pointer",
    transition: "border-color 0.15s, background-color 0.15s",
    minWidth: 0,
  });

  const iconWrap = (active: boolean): React.CSSProperties => ({
    width: compactCard ? "40px" : "48px",
    height: compactCard ? "40px" : "48px",
    borderRadius: "12px",
    display: "flex", alignItems: "center", justifyContent: "center",
    backgroundColor: active ? `${C.orange}18` : C.mutedBg,
  });

  const chipBase: React.CSSProperties = {
    padding: "6px 14px",
    borderRadius: "8px",
    border: `1.5px solid ${C.border}`,
    backgroundColor: C.card,
    fontSize: "13px", fontWeight: 600,
    color: C.ink, cursor: "pointer",
  };
  const chipActive: React.CSSProperties = {
    ...chipBase,
    border: `1.5px solid ${C.orange}`,
    backgroundColor: C.orange,
    color: "#fff",
  };

  return (
    <div style={{ minHeight: "100dvh", backgroundColor: C.bg }}>

      {/* ── Restaurant header — orange gradient ──────────────── */}
      <div style={{
        background: "linear-gradient(135deg, #ea580c 0%, #f59e0b 100%)",
        color: "#fff",
        paddingLeft: "20px", paddingRight: "20px",
        paddingBottom: "52px",
        paddingTop: "calc(env(safe-area-inset-top, 0px) + 20px)",
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: "12px", maxWidth: "480px", margin: "0 auto" }}>
          <SidebarMenuButton variant="tinted" />
          {restaurant.logoUrl ? (
            <img
              src={resolveImageUrl(restaurant.logoUrl)!}
              alt={restaurant.name}
              style={{
                width: "48px", height: "48px", borderRadius: "12px",
                objectFit: "cover", backgroundColor: "rgba(255,255,255,0.2)",
                flexShrink: 0,
              }}
              loading="eager"
              decoding="async"
            />
          ) : (
            <div style={{
              width: "48px", height: "48px", borderRadius: "12px",
              backgroundColor: "rgba(255,255,255,0.2)",
              display: "flex", alignItems: "center", justifyContent: "center",
              flexShrink: 0,
            }}>
              <ChefHat style={{ width: "24px", height: "24px", color: "#fff" }} />
            </div>
          )}
          <div>
            <h1 style={{ fontSize: "20px", fontWeight: 700, lineHeight: "1.2", color: "#fff" }}>
              {restaurant.name}
            </h1>
            {restaurant.cuisineType && (
              <p style={{ fontSize: "12px", color: "rgba(255,255,255,0.85)", marginTop: "2px", textTransform: "capitalize" }}>
                {restaurant.cuisineType.replace(/_/g, " ")}
              </p>
            )}
            {restaurant.city && (
              <div style={{ display: "flex", alignItems: "center", gap: "3px", marginTop: "2px" }}>
                <MapPin style={{ width: "11px", height: "11px", color: "rgba(255,255,255,0.75)" }} />
                <span style={{ fontSize: "11px", color: "rgba(255,255,255,0.75)" }}>{restaurant.city}</span>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── Selection card ───────────────────────────────────── */}
      <div style={{ marginTop: "-32px", padding: "0 16px 40px" }}>
        <div style={{
          backgroundColor: C.card,
          borderRadius: "20px",
          border: `1px solid ${C.border}`,
          boxShadow: "0 4px 24px rgba(0,0,0,0.09)",
          padding: "20px",
          maxWidth: "480px",
          margin: "0 auto",
        }}>

          {qrError && (
            <div
              role="alert"
              style={{
                backgroundColor: "#fef2f2",
                border: "1px solid #fecaca",
                borderRadius: "12px",
                padding: "10px 12px",
                marginBottom: "14px",
                fontSize: "12px",
                fontWeight: 500,
                color: "#dc2626",
                textAlign: "center",
              }}
            >
              {qrError}
            </div>
          )}

          <h2 style={{ fontSize: "16px", fontWeight: 700, color: C.ink, textAlign: "center", marginBottom: "4px" }}>
            How would you like to order?
          </h2>
          <p style={{ fontSize: "12px", color: C.muted, textAlign: "center", marginBottom: "20px" }}>
            {isHotel ? "Choose Room Service or Table Dine-in" : "Choose your preference to continue"}
          </p>

          {/* ── Order mode option row ─────────────────────────── */}
          <div style={{ display: "flex", gap: compactCard ? "8px" : "12px", marginBottom: "20px" }}>

            {isHotel && (
              <button
                type="button"
                onClick={() => {
                  setOrderType("room_service");
                  setTableInputError("");
                  onClearRoomAccessError?.();
                  if (selectedFloorId === null && hotelFloors.length === 1) {
                    setSelectedFloorId?.(hotelFloors[0].id);
                  }
                }}
                style={optionCard(orderType === "room_service")}
              >
                <div style={iconWrap(orderType === "room_service")}>
                  <BedDouble style={{ width: compactCard ? "19px" : "22px", height: compactCard ? "19px" : "22px", color: orderType === "room_service" ? C.orange : C.muted }} />
                </div>
                <div style={{ textAlign: "center" }}>
                  <p style={{ fontSize: compactCard ? "12px" : "14px", fontWeight: 700, color: C.ink, lineHeight: "1.2" }}>Room Service</p>
                  <p style={{ fontSize: "10px", color: C.muted, marginTop: "2px" }}>Order to room</p>
                </div>
                {orderType === "room_service" && (
                  <div style={{
                    width: "20px", height: "20px", borderRadius: "50%",
                    backgroundColor: C.orange,
                    display: "flex", alignItems: "center", justifyContent: "center",
                  }}>
                    <CheckCircle2 style={{ width: "13px", height: "13px", color: "#fff" }} />
                  </div>
                )}
              </button>
            )}

            {!hideDineIn && (
              <button
                type="button"
                onClick={() => {
                  setOrderType("dine_in");
                  setTableInputError("");
                  onClearRoomAccessError?.();
                }}
                style={optionCard(orderType === "dine_in")}
              >
                <div style={iconWrap(orderType === "dine_in")}>
                  <UtensilsCrossed style={{ width: compactCard ? "19px" : "22px", height: compactCard ? "19px" : "22px", color: orderType === "dine_in" ? C.orange : C.muted }} />
                </div>
                <div style={{ textAlign: "center" }}>
                  <p style={{ fontSize: compactCard ? "12px" : "14px", fontWeight: 700, color: C.ink, lineHeight: "1.2" }}>
                    {isHotel ? "Table Dine-in" : "Dine In"}
                  </p>
                  <p style={{ fontSize: "10px", color: C.muted, marginTop: "2px" }}>
                    {isHotel ? "Dine at hotel table" : "Eat at restaurant"}
                  </p>
                </div>
                {orderType === "dine_in" && (
                  <div style={{
                    width: "20px", height: "20px", borderRadius: "50%",
                    backgroundColor: C.orange,
                    display: "flex", alignItems: "center", justifyContent: "center",
                  }}>
                    <CheckCircle2 style={{ width: "13px", height: "13px", color: "#fff" }} />
                  </div>
                )}
              </button>
            )}

            {!isHotel && (
              <button
                type="button"
                onClick={() => {
                  setOrderType("take_away");
                  setSelectedArea(null);
                  setManualTableNumber("");
                  setSelectedTableId(null);
                  setTableInputError("");
                  onClearRoomAccessError?.();
                }}
                style={optionCard(orderType === "take_away")}
              >
                <div style={iconWrap(orderType === "take_away")}>
                  <ShoppingBag style={{ width: compactCard ? "19px" : "22px", height: compactCard ? "19px" : "22px", color: orderType === "take_away" ? C.orange : C.muted }} />
                </div>
                <div style={{ textAlign: "center" }}>
                  <p style={{ fontSize: compactCard ? "12px" : "14px", fontWeight: 700, color: C.ink, lineHeight: "1.2" }}>Take Away</p>
                  <p style={{ fontSize: "10px", color: C.muted, marginTop: "2px" }}>Pick up &amp; go</p>
                </div>
                {orderType === "take_away" && (
                  <div style={{
                    width: "20px", height: "20px", borderRadius: "50%",
                    backgroundColor: C.orange,
                    display: "flex", alignItems: "center", justifyContent: "center",
                  }}>
                    <CheckCircle2 style={{ width: "13px", height: "13px", color: "#fff" }} />
                  </div>
                )}
              </button>
            )}
          </div>

          {isHotel && onOpenAmenities && (
            <button
              type="button"
              onClick={onOpenAmenities}
              style={{
                width: "100%",
                marginBottom: "18px",
                padding: "11px 14px",
                borderRadius: "12px",
                border: "1.5px solid #bbf7d0",
                backgroundColor: "#f0fdf4",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                cursor: "pointer",
                textAlign: "left",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0 }}>
                <div
                  style={{
                    width: "34px",
                    height: "34px",
                    borderRadius: "10px",
                    backgroundColor: "#dcfce7",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <Gift style={{ width: "16px", height: "16px", color: "#15803d" }} />
                </div>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: "13px", fontWeight: 700, color: "#14532d" }}>
                    Complimentary Amenities (₹0)
                  </div>
                  <div style={{ fontSize: "11px", color: "#166534", marginTop: "1px" }}>
                    Water, towels &amp; room supplies · No Room PIN required
                  </div>
                </div>
              </div>
              <ArrowRight style={{ width: "15px", height: "15px", color: "#15803d", flexShrink: 0 }} />
            </button>
          )}

          {/* ── Hotel Room Service: Floor + Room + OTP Verification ─ */}
          {isHotel && orderType === "room_service" && (
            <div style={{ marginBottom: "16px", display: "flex", flexDirection: "column", gap: "14px" }}>

              {hotelFloors.length === 0 || hotelRooms.length === 0 ? (
                <div style={{
                  borderRadius: "12px", border: `1.5px dashed ${C.border}`,
                  backgroundColor: C.mutedBg, padding: "16px 12px", textAlign: "center",
                }}>
                  <p style={{ fontSize: "13px", color: C.muted, fontWeight: 600 }}>
                    No rooms are configured yet
                  </p>
                  <p style={{ fontSize: "11px", color: C.muted, marginTop: "3px" }}>
                    Please ask hotel reception for assistance or choose Table Dine-in.
                  </p>
                </div>
              ) : (
                <>
                  {/* Floor picker */}
                  <div>
                    <label style={{ display: "flex", alignItems: "center", gap: "5px", fontSize: "13px", fontWeight: 600, color: C.ink, marginBottom: "8px" }}>
                      <Building2 style={{ width: "13px", height: "13px", color: C.orange }} />
                      Select Floor
                    </label>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                      {hotelFloors.map((floor) => (
                        <button
                          key={floor.id}
                          type="button"
                          onClick={() => {
                            setSelectedFloorId?.(floor.id);
                            setSelectedRoomId?.(null);
                            onClearRoomAccessError?.();
                          }}
                          style={selectedFloorId === floor.id ? chipActive : chipBase}
                        >
                          {floor.name}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Room picker */}
                  {selectedFloorId !== null && (
                    <div>
                      <label style={{ display: "flex", alignItems: "center", gap: "5px", fontSize: "13px", fontWeight: 600, color: C.ink, marginBottom: "8px" }}>
                        <BedDouble style={{ width: "13px", height: "13px", color: C.orange }} />
                        Select Your Room
                      </label>
                      {roomsOnFloor.length > 0 ? (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                          {roomsOnFloor.map((room) => {
                            const isSelected = selectedRoomId === room.id && room.isOccupied;
                            const isVacant = !room.isOccupied;
                            return (
                              <button
                                key={room.id}
                                type="button"
                                disabled={isVacant}
                                aria-disabled={isVacant}
                                onClick={() => {
                                  if (isVacant) return;
                                  setSelectedRoomId?.(room.id);
                                  onClearRoomAccessError?.();
                                }}
                                style={
                                  isSelected
                                    ? {
                                        ...chipActive,
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "5px",
                                      }
                                    : {
                                        ...chipBase,
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "5px",
                                        opacity: isVacant ? 0.55 : 1,
                                        color: isVacant ? C.muted : C.ink,
                                        backgroundColor: isVacant ? C.mutedBg : C.card,
                                        cursor: isVacant ? "not-allowed" : "pointer",
                                      }
                                }
                              >
                                <span>Room {room.roomNumber}</span>
                                {isVacant ? (
                                  <span style={{ fontSize: "10px", fontWeight: 700, color: "#6b7280" }}>
                                    Vacant
                                  </span>
                                ) : room.roomPhoneLock ? (
                                  <Lock style={{ width: "11px", height: "11px", opacity: 0.85 }} />
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <p style={{ fontSize: "12px", color: C.muted }}>
                          No rooms active on this floor.
                        </p>
                      )}
                      {roomsOnFloor.length > 0 && roomsOnFloor.every((r) => !r.isOccupied) && (
                        <p style={{ fontSize: "11px", color: C.muted, marginTop: "6px" }}>
                          No checked-in rooms on this floor right now. Ask reception to check you in.
                        </p>
                      )}
                    </div>
                  )}

                  {/* Guest Mobile Number (direct when OTP inactive; OTP verification when enabled) */}
                  {!otpRequired ? (
                    <div
                      style={{
                        borderRadius: "12px",
                        border: `1px solid ${C.border}`,
                        backgroundColor: "#faf9f6",
                        padding: "12px",
                        display: "flex",
                        flexDirection: "column",
                        gap: "8px",
                      }}
                    >
                      <span style={{ fontSize: "12px", fontWeight: 700, color: C.ink }}>
                        Guest Mobile Number *
                      </span>
                      <p style={{ fontSize: "11px", color: C.muted, margin: 0, lineHeight: 1.45 }}>
                        {selectedRoomObj?.roomPhoneLock
                          ? "Enter the 10-digit mobile number assigned to your room at check-in."
                          : "Enter your 10-digit mobile number to order for this room."}
                      </p>
                      <input
                        type="tel"
                        inputMode="numeric"
                        maxLength={10}
                        placeholder="10-digit mobile number"
                        value={roomGuestPhone}
                        onChange={(e) => {
                          const v = e.target.value.replace(/\D/g, "").slice(0, 10);
                          onRoomGuestPhoneChange?.(v);
                          onClearRoomAccessError?.();
                        }}
                        style={{
                          width: "100%",
                          height: "40px",
                          padding: "0 12px",
                          borderRadius: "10px",
                          border: "1.5px solid #d1c9bf",
                          backgroundColor: "#fff",
                          fontSize: "13px",
                          color: C.ink,
                          outline: "none",
                          boxSizing: "border-box",
                        }}
                      />
                    </div>
                  ) : (
                    <div
                      style={{
                        borderRadius: "12px",
                        border: `1px solid ${!showOtpForm ? "#bbf7d0" : C.border}`,
                        backgroundColor: !showOtpForm ? "#f0fdf4" : "#faf9f6",
                        padding: "12px",
                      }}
                    >
                      {!showOtpForm && verifiedPhoneTenDigit ? (
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                            <ShieldCheck style={{ width: "16px", height: "16px", color: C.green, flexShrink: 0 }} />
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: "12px", fontWeight: 700, color: "#15803d" }}>
                                Verified Mobile · +91 {verifiedPhoneTenDigit}
                              </div>
                              {verifiedActiveStay && (
                                <div style={{ fontSize: "11px", color: "#166534" }}>
                                  Checked-in stay: Room {verifiedActiveStay.roomNumber}
                                </div>
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setSwitchingPhone(true);
                              setOtpPhoneInput(verifiedPhoneTenDigit);
                              setOtpCodeInput("");
                              onResetHotelOtp?.();
                            }}
                            style={{
                              fontSize: "11px",
                              fontWeight: 600,
                              color: C.orange,
                              background: "none",
                              border: "none",
                              cursor: "pointer",
                              textDecoration: "underline",
                              flexShrink: 0,
                            }}
                          >
                            Switch
                          </button>
                        </div>
                      ) : (
                        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                            <span style={{ fontSize: "12px", fontWeight: 700, color: C.ink }}>
                              Verify Guest Mobile (OTP)
                            </span>
                            {verifiedPhoneTenDigit && switchingPhone && (
                              <button
                                type="button"
                                onClick={() => setSwitchingPhone(false)}
                                style={{
                                  fontSize: "11px",
                                  color: C.muted,
                                  background: "none",
                                  border: "none",
                                  cursor: "pointer",
                                }}
                              >
                                Cancel
                              </button>
                            )}
                          </div>
                          <p style={{ fontSize: "11px", color: C.muted, margin: 0, lineHeight: 1.45 }}>
                            Enter your 10-digit checked-in mobile number to verify room access.
                          </p>

                          {!otpChallengeId ? (
                            <div style={{ display: "flex", gap: "8px" }}>
                              <input
                                type="tel"
                                inputMode="numeric"
                                maxLength={10}
                                placeholder="10-digit mobile number"
                                value={otpPhoneInput}
                                onChange={(e) => setOtpPhoneInput(e.target.value.replace(/\D/g, "").slice(0, 10))}
                                style={{
                                  flex: 1,
                                  height: "40px",
                                  padding: "0 12px",
                                  borderRadius: "10px",
                                  border: "1.5px solid #d1c9bf",
                                  backgroundColor: "#fff",
                                  fontSize: "13px",
                                  color: C.ink,
                                  outline: "none",
                                }}
                              />
                              <button
                                type="button"
                                disabled={otpSending || otpPhoneInput.length < 10}
                                onClick={() => {
                                  void onRequestHotelOtp?.(otpPhoneInput);
                                }}
                                style={{
                                  height: "40px",
                                  padding: "0 14px",
                                  borderRadius: "10px",
                                  border: "none",
                                  backgroundColor: otpPhoneInput.length >= 10 ? C.orange : "#d1c9bf",
                                  color: "#fff",
                                  fontSize: "12px",
                                  fontWeight: 700,
                                  cursor: otpPhoneInput.length >= 10 && !otpSending ? "pointer" : "not-allowed",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "6px",
                                  flexShrink: 0,
                                }}
                              >
                                {otpSending && <Loader2 style={{ width: "13px", height: "13px" }} />}
                                Send OTP
                              </button>
                            </div>
                          ) : (
                            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "11px", color: C.muted }}>
                                <span>Code sent to {otpMaskedPhone || otpPhoneInput}</span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOtpCodeInput("");
                                    onResetHotelOtp?.();
                                  }}
                                  style={{
                                    fontSize: "11px",
                                    fontWeight: 600,
                                    color: C.orange,
                                    background: "none",
                                    border: "none",
                                    cursor: "pointer",
                                  }}
                                >
                                  Change / Resend
                                </button>
                              </div>
                              <div style={{ display: "flex", gap: "8px" }}>
                                <input
                                  type="text"
                                  inputMode="numeric"
                                  maxLength={6}
                                  placeholder="Enter OTP"
                                  value={otpCodeInput}
                                  onChange={(e) => setOtpCodeInput(e.target.value.replace(/\D/g, "").slice(0, 6))}
                                  style={{
                                    flex: 1,
                                    height: "40px",
                                    padding: "0 12px",
                                    borderRadius: "10px",
                                    border: "1.5px solid #d1c9bf",
                                    backgroundColor: "#fff",
                                    fontSize: "14px",
                                    fontWeight: 700,
                                    letterSpacing: "0.14em",
                                    color: C.ink,
                                    outline: "none",
                                  }}
                                />
                                <button
                                  type="button"
                                  disabled={otpConfirming || otpCodeInput.trim().length < 4}
                                  onClick={async () => {
                                    await onConfirmHotelOtp?.(otpCodeInput.trim());
                                    setSwitchingPhone(false);
                                  }}
                                  style={{
                                    height: "40px",
                                    padding: "0 14px",
                                    borderRadius: "10px",
                                    border: "none",
                                    backgroundColor: otpCodeInput.trim().length >= 4 ? C.green : "#d1c9bf",
                                    color: "#fff",
                                    fontSize: "12px",
                                    fontWeight: 700,
                                    cursor: otpCodeInput.trim().length >= 4 && !otpConfirming ? "pointer" : "not-allowed",
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "6px",
                                    flexShrink: 0,
                                  }}
                                >
                                  {otpConfirming && <Loader2 style={{ width: "13px", height: "13px" }} />}
                                  Verify
                                </button>
                              </div>
                            </div>
                          )}

                          {otpError && (
                            <p role="alert" style={{ fontSize: "11px", color: "#dc2626", margin: 0 }}>
                              {otpError}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* ── Room PIN Verification (only when room stay requires Room PIN) ── */}
                  {selectedRoomObj?.isOccupied &&
                    (selectedRoomObj.pinRequired ||
                      roomPinPrompted ||
                      roomPinVerified ||
                      roomPinResetPending ||
                      Boolean(roomPinForgotNotice)) && (
                      <div
                        style={{
                          borderRadius: "12px",
                          border: `1px solid ${
                            roomPinVerified && !roomPinResetPending
                              ? "#bbf7d0"
                              : roomPinResetPending ||
                                  selectedRoomObj.pinStatus === "reset_requested" ||
                                  selectedRoomObj.pinStatus === "reset_link_sent" ||
                                  selectedRoomObj.pinStatus === "reset_pending"
                                ? "#fde68a"
                                : C.orangeBdr
                          }`,
                          backgroundColor:
                            roomPinVerified && !roomPinResetPending
                              ? "#f0fdf4"
                              : roomPinResetPending ||
                                  selectedRoomObj.pinStatus === "reset_requested" ||
                                  selectedRoomObj.pinStatus === "reset_link_sent" ||
                                  selectedRoomObj.pinStatus === "reset_pending"
                                ? "#fffbeb"
                                : "#fff7ed",
                          padding: "12px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "8px",
                        }}
                      >
                        {roomPinResetPending ||
                        selectedRoomObj.pinStatus === "reset_requested" ||
                        selectedRoomObj.pinStatus === "reset_link_sent" ||
                        selectedRoomObj.pinStatus === "reset_pending" ? (
                          <div style={{ display: "flex", alignItems: "flex-start", gap: "8px" }}>
                            <KeyRound style={{ width: "16px", height: "16px", color: "#b45309", flexShrink: 0, marginTop: "2px" }} />
                            <div style={{ fontSize: "12px", color: "#92400e", lineHeight: 1.45 }}>
                              <div style={{ fontWeight: 700, marginBottom: "2px" }}>Room PIN Reset Pending</div>
                              <div>
                                {roomPinForgotNotice ||
                                  "Your Room PIN reset request has been submitted. Please ask the hotel to send you a secure reset link through Bitebend Messaging."}
                              </div>
                            </div>
                          </div>
                        ) : selectedRoomObj.pinStatus === "revoked" ? (
                          <div style={{ display: "flex", alignItems: "flex-start", gap: "8px" }}>
                            <Lock style={{ width: "16px", height: "16px", color: "#dc2626", flexShrink: 0, marginTop: "2px" }} />
                            <div style={{ fontSize: "12px", color: "#991b1b", lineHeight: 1.45 }}>
                              <div style={{ fontWeight: 700, marginBottom: "2px" }}>Room PIN Revoked</div>
                              <div>Your Room PIN was revoked by hotel staff. Please contact reception for assistance.</div>
                            </div>
                          </div>
                        ) : roomPinVerified ? (
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                              <ShieldCheck style={{ width: "16px", height: "16px", color: C.green, flexShrink: 0 }} />
                              <span style={{ fontSize: "12px", fontWeight: 700, color: "#15803d" }}>
                                Room PIN verified · Room {selectedRoomObj.roomNumber}
                              </span>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                              <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", fontWeight: 700, color: C.ink }}>
                                <KeyRound style={{ width: "14px", height: "14px", color: C.orange }} />
                                Enter 4-Digit Room PIN *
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
                            <p style={{ fontSize: "11px", color: "#7c2d12", margin: 0, lineHeight: 1.45 }}>
                              Verify the 4-digit Room PIN you activated in Bitebend Messaging for Room {selectedRoomObj.roomNumber}.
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
                                  onClearRoomAccessError?.();
                                }}
                                style={{
                                  flex: 1,
                                  height: "40px",
                                  padding: "0 12px",
                                  borderRadius: "10px",
                                  border: "1.5px solid #d1c9bf",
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
                                  height: "40px",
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
                                Verify Room PIN
                              </button>
                            </div>
                            {roomPinError && (
                              <p role="alert" style={{ fontSize: "11px", color: "#dc2626", margin: 0, fontWeight: 600 }}>
                                {roomPinError}
                              </p>
                            )}
                          </>
                        )}
                        {onOpenAmenities && (
                          <div style={{ paddingTop: "6px", borderTop: "1px dashed #fed7aa" }}>
                            <button
                              type="button"
                              onClick={onOpenAmenities}
                              style={{
                                fontSize: "11px",
                                fontWeight: 700,
                                color: "#15803d",
                                background: "none",
                                border: "none",
                                padding: 0,
                                cursor: "pointer",
                                textDecoration: "underline",
                                textAlign: "left",
                              }}
                            >
                              Request complimentary amenities without PIN →
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                  {roomAccessError && (
                    <div
                      role="alert"
                      style={{
                        backgroundColor: "#fef2f2",
                        border: "1px solid #fecaca",
                        borderRadius: "10px",
                        padding: "10px 12px",
                        fontSize: "12px",
                        color: "#dc2626",
                        fontWeight: 500,
                      }}
                    >
                      {roomAccessError}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* ── Dine-in: area + table selection ──────────────── */}
          {orderType === "dine_in" && (
            <div style={{ marginBottom: "16px", display: "flex", flexDirection: "column", gap: "12px" }}>

              {/* Area picker */}
              {hasAreas && (
                <div>
                  <label style={{ display: "flex", alignItems: "center", gap: "5px", fontSize: "13px", fontWeight: 600, color: C.ink, marginBottom: "8px" }}>
                    <MapPin style={{ width: "13px", height: "13px", color: C.orange }} />
                    Select Area
                  </label>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                    {areas.map((area) => (
                      <button
                        key={area}
                        type="button"
                        onClick={() => {
                          setSelectedArea(area);
                          setManualTableNumber("");
                          setSelectedTableId(null);
                          setTableInputError("");
                        }}
                        style={selectedArea === area ? chipActive : chipBase}
                      >
                        {area}
                      </button>
                    ))}
                  </div>
                  {tableInputError && !selectedArea && (
                    <p style={{ fontSize: "11px", color: "#dc2626", marginTop: "6px" }}>{tableInputError}</p>
                  )}
                </div>
              )}

              {/* Table selector */}
              {(!hasAreas || selectedArea) && (
                <div>
                  <label style={{ display: "flex", alignItems: "center", gap: "5px", fontSize: "13px", fontWeight: 600, color: C.ink, marginBottom: "8px" }}>
                    <UtensilsCrossed style={{ width: "13px", height: "13px", color: C.orange }} />
                    Your {restaurant.seatingLabel ?? "Table"} Number
                    {selectedArea && (
                      <span style={{ fontSize: "11px", color: C.muted, fontWeight: 400 }}>· {selectedArea}</span>
                    )}
                  </label>

                  {tablesInArea.length > 0 ? (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                      {tablesInArea.map((t) => {
                        const isSelected = selectedTableId === t.id && !t.isOccupied;
                        return (
                          <button
                            key={t.id}
                            type="button"
                            disabled={t.isOccupied}
                            aria-disabled={t.isOccupied}
                            onClick={() => {
                              if (t.isOccupied) return;
                              setManualTableNumber(t.tableNumber);
                              setSelectedTableId(t.id);
                              setTableInputError("");
                            }}
                            style={
                              isSelected
                                ? chipActive
                                : {
                                    ...chipBase,
                                    opacity: t.isOccupied ? 0.55 : 1,
                                    color: t.isOccupied ? C.muted : C.ink,
                                    backgroundColor: t.isOccupied ? C.mutedBg : C.card,
                                    cursor: t.isOccupied ? "not-allowed" : "pointer",
                                  }
                            }
                          >
                            <span>{t.tableNumber}</span>
                            {t.isOccupied && (
                              <span style={{ marginLeft: "6px", fontSize: "10px", fontWeight: 700, color: "#dc2626" }}>
                                Occupied
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div style={{
                      borderRadius: "12px", border: `1.5px dashed ${C.border}`,
                      backgroundColor: C.mutedBg, padding: "16px 12px", textAlign: "center",
                    }}>
                      <p style={{ fontSize: "13px", color: C.muted, fontWeight: 500 }}>
                        {isHotel
                          ? "No dining tables currently configured"
                          : `No ${restaurant.seatingLabel?.toLowerCase() ?? "table"}s configured`}
                      </p>
                      <p style={{ fontSize: "11px", color: C.muted, opacity: 0.7, marginTop: "3px" }}>
                        {isHotel
                          ? "Please ask hotel staff for assistance or choose Room Service."
                          : "Please ask staff for assistance"}
                      </p>
                    </div>
                  )}

                  {tableInputError && (selectedArea || !hasAreas) && (
                    <p role="alert" style={{ fontSize: "11px", color: "#dc2626", marginTop: "6px" }}>{tableInputError}</p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ── View Menu CTA ─────────────────────────────────── */}
          <button
            type="button"
            onClick={onContinue}
            disabled={isCtaDisabled}
            style={{
              width: "100%", height: "50px",
              borderRadius: "14px",
              backgroundColor: isCtaDisabled ? "#e5e7eb" : C.orange,
              color: isCtaDisabled ? "#9ca3af" : "#fff",
              fontWeight: 700, fontSize: "15px",
              display: "flex", alignItems: "center", justifyContent: "center", gap: "8px",
              cursor: isCtaDisabled ? "not-allowed" : "pointer",
              transition: "background-color 0.15s",
              boxShadow: isCtaDisabled ? "none" : "0 4px 14px rgba(234,88,12,0.28)",
            }}
          >
            {checkingAvailability
              ? orderType === "room_service"
                ? "Verifying Room…"
                : "Checking Table…"
              : "View Menu"}
            <ArrowRight style={{ width: "18px", height: "18px" }} />
          </button>

        </div>
      </div>
    </div>
  );
}
