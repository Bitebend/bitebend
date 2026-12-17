import { ArrowLeft, BedDouble, Building2, Gift, Lock, ShieldCheck, Sparkles, UtensilsCrossed } from "lucide-react";
import { resolveImageUrl } from "@/lib/image";
import { SidebarMenuButton } from "@/components/navigation/CustomerSidebar";
import { ComplimentaryAmenitiesSection } from "./ComplimentaryAmenitiesSection";
import type {
  HotelPublicMetadata,
  RestaurantData,
} from "./types";

interface Props {
  restaurant: RestaurantData;
  hotel: HotelPublicMetadata | null;
  selectedFloorId: number | null;
  setSelectedFloorId: (id: number | null) => void;
  selectedRoomId: number | null;
  setSelectedRoomId: (id: number | null) => void;
  guestPhone: string;
  onGuestPhoneChange: (phone: string) => void;
  verifiedPhoneTenDigit?: string | null;
  hotelPhoneToken?: string;
  otpRequired?: boolean;
  guestName?: string;
  onBackToLanding: () => void;
  onGoToFoodOrdering: () => void;
}

const C = {
  green: "#15803d",
  greenBg: "#f0fdf4",
  greenBdr: "#bbf7d0",
  orange: "#ea580c",
  card: "#ffffff",
  border: "#ede8e3",
  ink: "#1a0a00",
  muted: "#6b7280",
  mutedBg: "#f5f0eb",
  bg: "#faf9f6",
} as const;

export function AmenitiesView({
  restaurant,
  hotel,
  selectedFloorId,
  setSelectedFloorId,
  selectedRoomId,
  setSelectedRoomId,
  guestPhone,
  onGuestPhoneChange,
  verifiedPhoneTenDigit = null,
  hotelPhoneToken = "",
  otpRequired = false,
  guestName = "",
  onBackToLanding,
  onGoToFoodOrdering,
}: Props) {
  const floors = hotel?.floors ?? [];
  const rooms = hotel?.rooms ?? [];
  const amenities = hotel?.complimentaryAmenities ?? [];

  const activeFloorId = selectedFloorId ?? (floors.length === 1 ? floors[0].id : null);
  const roomsOnFloor =
    activeFloorId !== null ? rooms.filter((r) => r.floorId === activeFloorId) : [];
  const selectedRoomObj =
    selectedRoomId !== null ? rooms.find((r) => r.id === selectedRoomId) ?? null : null;
  const selectedFloorObj =
    activeFloorId !== null ? floors.find((f) => f.id === activeFloorId) ?? null : null;

  const chipBase: React.CSSProperties = {
    padding: "6px 14px",
    borderRadius: "8px",
    border: `1.5px solid ${C.border}`,
    backgroundColor: C.card,
    fontSize: "13px",
    fontWeight: 600,
    color: C.ink,
    cursor: "pointer",
  };
  const chipActive: React.CSSProperties = {
    ...chipBase,
    border: `1.5px solid ${C.green}`,
    backgroundColor: C.green,
    color: "#ffffff",
  };

  return (
    <div style={{ minHeight: "100dvh", backgroundColor: C.bg }}>
      {/* Header */}
      <div
        style={{
          background: "linear-gradient(135deg, #15803d 0%, #0d9488 100%)",
          color: "#ffffff",
          paddingLeft: "16px",
          paddingRight: "16px",
          paddingBottom: "40px",
          paddingTop: "calc(env(safe-area-inset-top, 0px) + 16px)",
        }}
      >
        <div
          style={{
            maxWidth: "640px",
            margin: "0 auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0 }}>
            <SidebarMenuButton variant="tinted" />
            <button
              type="button"
              onClick={onBackToLanding}
              aria-label="Back to welcome"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                height: "34px",
                padding: "0 10px",
                borderRadius: "10px",
                backgroundColor: "rgba(255,255,255,0.18)",
                border: "1px solid rgba(255,255,255,0.28)",
                color: "#ffffff",
                fontSize: "12px",
                fontWeight: 700,
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              <ArrowLeft style={{ width: "14px", height: "14px" }} />
              <span>Back</span>
            </button>

            {restaurant.logoUrl && (
              <img
                src={resolveImageUrl(restaurant.logoUrl)!}
                alt={restaurant.name}
                style={{
                  width: "36px",
                  height: "36px",
                  borderRadius: "10px",
                  objectFit: "cover",
                  backgroundColor: "rgba(255,255,255,0.2)",
                  flexShrink: 0,
                }}
              />
            )}
            <div style={{ minWidth: 0 }}>
              <h1
                style={{
                  fontSize: "16px",
                  fontWeight: 800,
                  margin: 0,
                  color: "#ffffff",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {restaurant.name}
              </h1>
              <p style={{ fontSize: "11px", color: "rgba(255,255,255,0.88)", margin: 0 }}>
                Complimentary Amenities · No PIN Required
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onGoToFoodOrdering}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "5px",
              height: "34px",
              padding: "0 12px",
              borderRadius: "10px",
              backgroundColor: "#ffffff",
              border: "none",
              color: C.green,
              fontSize: "12px",
              fontWeight: 700,
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            <UtensilsCrossed style={{ width: "13px", height: "13px" }} />
            <span>Order Food</span>
          </button>
        </div>
      </div>

      {/* Floor + Room + Mobile Selector Card */}
      <div style={{ marginTop: "-22px", padding: "0 14px", maxWidth: "640px", margin: "-22px auto 0" }}>
        <div
          style={{
            backgroundColor: C.card,
            borderRadius: "18px",
            border: `1px solid ${C.border}`,
            boxShadow: "0 4px 18px rgba(0,0,0,0.06)",
            padding: "16px",
            display: "flex",
            flexDirection: "column",
            gap: "14px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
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
              <Gift style={{ width: "17px", height: "17px", color: C.green }} />
            </div>
            <div>
              <h2 style={{ fontSize: "14px", fontWeight: 800, color: C.ink, margin: 0 }}>
                Select Your Checked-In Room
              </h2>
              <p style={{ fontSize: "11px", color: C.muted, margin: "2px 0 0" }}>
                Browse complimentary services and check delivery status anytime without a Room PIN.
              </p>
            </div>
          </div>

          {floors.length === 0 || rooms.length === 0 ? (
            <div
              style={{
                borderRadius: "12px",
                border: `1.5px dashed ${C.border}`,
                backgroundColor: C.mutedBg,
                padding: "14px",
                textAlign: "center",
                fontSize: "12px",
                color: C.muted,
              }}
            >
              No hotel rooms are configured yet. Please contact reception.
            </div>
          ) : (
            <>
              {/* Floor picker */}
              <div>
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "5px",
                    fontSize: "12px",
                    fontWeight: 700,
                    color: C.ink,
                    marginBottom: "8px",
                  }}
                >
                  <Building2 style={{ width: "13px", height: "13px", color: C.green }} />
                  Select Floor
                </label>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                  {floors.map((floor) => (
                    <button
                      key={floor.id}
                      type="button"
                      onClick={() => {
                        setSelectedFloorId(floor.id);
                        setSelectedRoomId(null);
                      }}
                      style={activeFloorId === floor.id ? chipActive : chipBase}
                    >
                      {floor.name}
                    </button>
                  ))}
                </div>
              </div>

              {/* Room picker */}
              {activeFloorId !== null && (
                <div>
                  <label
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "5px",
                      fontSize: "12px",
                      fontWeight: 700,
                      color: C.ink,
                      marginBottom: "8px",
                    }}
                  >
                    <BedDouble style={{ width: "13px", height: "13px", color: C.green }} />
                    Select Your Room
                  </label>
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
                            setSelectedRoomId(room.id);
                          }}
                          style={
                            isSelected
                              ? { ...chipActive, display: "inline-flex", alignItems: "center", gap: "5px" }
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
                            <span style={{ fontSize: "10px", fontWeight: 700, color: C.muted }}>
                              Vacant
                            </span>
                          ) : room.roomPhoneLock ? (
                            <Lock style={{ width: "11px", height: "11px", opacity: 0.8 }} />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Non-blocking informational banner when Room PIN is enabled */}
              {selectedRoomObj?.isOccupied && selectedRoomObj.pinRequired && (
                <div
                  style={{
                    borderRadius: "12px",
                    backgroundColor: C.greenBg,
                    border: `1px solid ${C.greenBdr}`,
                    padding: "10px 12px",
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "8px",
                    fontSize: "12px",
                    color: "#166534",
                    lineHeight: 1.4,
                  }}
                >
                  <ShieldCheck style={{ width: "15px", height: "15px", color: C.green, flexShrink: 0, marginTop: "2px" }} />
                  <span>
                    Room {selectedRoomObj.roomNumber} has Room PIN enabled for food orders — no PIN is required to request complimentary amenities or check request history.
                  </span>
                </div>
              )}

              {/* Phone input for guest identification */}
              {!otpRequired && selectedRoomObj?.isOccupied && (
                <div>
                  <label
                    htmlFor="amenities-guest-phone"
                    style={{
                      display: "block",
                      fontSize: "12px",
                      fontWeight: 700,
                      color: C.ink,
                      marginBottom: "6px",
                    }}
                  >
                    Checked-in Mobile Number *
                  </label>
                  <input
                    id="amenities-guest-phone"
                    type="tel"
                    inputMode="numeric"
                    maxLength={10}
                    placeholder="10-digit mobile number"
                    value={guestPhone}
                    onChange={(e) => onGuestPhoneChange(e.target.value.replace(/\D/g, "").slice(0, 10))}
                    style={{
                      width: "100%",
                      height: "40px",
                      padding: "0 12px",
                      borderRadius: "10px",
                      border: "1.5px solid #d1c9bf",
                      backgroundColor: "#ffffff",
                      fontSize: "13px",
                      color: C.ink,
                      outline: "none",
                      boxSizing: "border-box",
                    }}
                  />
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Complimentary Amenities Catalog & History */}
      {amenities.length === 0 ? (
        <div style={{ maxWidth: "640px", margin: "18px auto 0", padding: "0 14px 40px" }}>
          <div
            style={{
              backgroundColor: C.card,
              borderRadius: "16px",
              border: `1px dashed ${C.border}`,
              padding: "24px 16px",
              textAlign: "center",
              color: C.muted,
            }}
          >
            <Sparkles style={{ width: "26px", height: "26px", margin: "0 auto 8px", color: C.green }} />
            <p style={{ fontSize: "13px", fontWeight: 700, color: C.ink, margin: 0 }}>
              No complimentary amenities configured yet
            </p>
            <p style={{ fontSize: "12px", margin: "4px 0 0" }}>
              Please contact hotel reception or place a food order from the menu.
            </p>
          </div>
        </div>
      ) : (
        <ComplimentaryAmenitiesSection
          restaurantId={restaurant.id}
          amenities={amenities}
          roomId={selectedRoomObj?.isOccupied ? selectedRoomObj.id : null}
          roomNumber={selectedRoomObj?.roomNumber ?? null}
          floorName={selectedFloorObj?.name ?? null}
          guestPhone={guestPhone}
          onGuestPhoneChange={onGuestPhoneChange}
          verifiedPhoneTenDigit={verifiedPhoneTenDigit}
          hotelPhoneToken={hotelPhoneToken}
          otpRequired={otpRequired}
          defaultGuestName={guestName}
          hidePhoneInput={true}
        />
      )}
    </div>
  );
}
