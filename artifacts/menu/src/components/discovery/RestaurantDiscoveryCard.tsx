import { useLocation } from "wouter";
import { Utensils, MapPin, ArrowRight } from "lucide-react";
import type { DiscoveredRestaurant } from "@/types/discovery";

const C = {
  card: "#ffffff",
  border: "#ede8e3",
  ink: "#1a0a00",
  muted: "#6b7280",
  mutedBg: "#f5f0eb",
  orange: "#ea580c",
  orangeBg: "#fff7ed",
  orangeBorder: "#fed7aa",
  emerald: "#059669",
  emeraldBg: "#ecfdf5",
  emeraldBorder: "#a7f3d0",
} as const;

interface RestaurantDiscoveryCardProps {
  restaurant: DiscoveredRestaurant;
  isGpsMode?: boolean;
}

export function RestaurantDiscoveryCard({
  restaurant,
  isGpsMode = false,
}: RestaurantDiscoveryCardProps) {
  const [, setLocation] = useLocation();
  const encodedSlug = encodeURIComponent(restaurant.slug);
  const menuPath = restaurant.businessType === "hotel" ? `/hotel/${encodedSlug}` : `/menu/${encodedSlug}`;

  const formatDistance = (km: number | null): string | null => {
    if (km === null || km === undefined) return null;
    if (km < 0.1) return "< 100 m away";
    if (km < 1) return `${Math.round(km * 1000)} m away`;
    return `${km.toFixed(1)} km away`;
  };

  const distanceText =
    isGpsMode && restaurant.distanceKm !== null
      ? formatDistance(restaurant.distanceKm)
      : null;

  const locationLabel = [restaurant.locality, restaurant.city]
    .filter(Boolean)
    .join(", ");

  return (
    <article
      style={{
        backgroundColor: C.card,
        border: `1px solid ${C.border}`,
        borderRadius: "18px",
        padding: "16px",
        boxShadow: "0 2px 8px rgba(0, 0, 0, 0.02)",
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        gap: "12px",
      }}
    >
      <div>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "10px", marginBottom: "8px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "12px", minWidth: 0 }}>
            {restaurant.logoUrl ? (
              <img
                src={restaurant.logoUrl}
                alt={`${restaurant.name} logo`}
                style={{
                  width: "46px",
                  height: "46px",
                  borderRadius: "12px",
                  objectFit: "cover",
                  border: `1px solid ${C.border}`,
                  flexShrink: 0,
                }}
                loading="lazy"
                onError={(e) => {
                  (e.currentTarget as HTMLElement).style.display = "none";
                  const fallback = e.currentTarget.nextElementSibling as HTMLElement | null;
                  if (fallback) fallback.style.display = "flex";
                }}
              />
            ) : null}

            <div
              style={{
                width: "46px",
                height: "46px",
                borderRadius: "12px",
                backgroundColor: C.orangeBg,
                border: `1px solid ${C.orangeBorder}`,
                color: C.orange,
                fontWeight: 700,
                fontSize: "17px",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                display: restaurant.logoUrl ? "none" : "flex",
              }}
            >
              {restaurant.name.charAt(0).toUpperCase()}
            </div>

            <div style={{ minWidth: 0 }}>
              <h3
                style={{
                  margin: 0,
                  fontSize: "15px",
                  fontWeight: 700,
                  color: C.ink,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {restaurant.name}
              </h3>

              {restaurant.cuisineType ? (
                <div style={{ display: "flex", alignItems: "center", gap: "5px", fontSize: "12px", color: C.muted, marginTop: "2px" }}>
                  <Utensils style={{ width: "12px", height: "12px", color: C.orange, flexShrink: 0 }} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {restaurant.cuisineType}
                  </span>
                </div>
              ) : null}
            </div>
          </div>

          {distanceText ? (
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                padding: "3px 8px",
                borderRadius: "14px",
                fontSize: "11px",
                fontWeight: 600,
                backgroundColor: C.orangeBg,
                color: C.orange,
                border: `1px solid ${C.orangeBorder}`,
                flexShrink: 0,
              }}
            >
              <MapPin style={{ width: "11px", height: "11px" }} />
              <span>{distanceText}</span>
            </div>
          ) : restaurant.matchType === "locality" && restaurant.locality ? (
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                padding: "3px 8px",
                borderRadius: "14px",
                fontSize: "11px",
                fontWeight: 600,
                backgroundColor: C.emeraldBg,
                color: C.emerald,
                border: `1px solid ${C.emeraldBorder}`,
                flexShrink: 0,
              }}
            >
              <MapPin style={{ width: "11px", height: "11px" }} />
              <span>{restaurant.locality}</span>
            </div>
          ) : null}
        </div>

        {restaurant.description ? (
          <p
            style={{
              margin: "0 0 8px",
              fontSize: "12px",
              color: C.muted,
              lineHeight: 1.45,
            }}
          >
            {restaurant.description}
          </p>
        ) : null}

        {locationLabel ? (
          <div style={{ display: "flex", alignItems: "center", gap: "5px", fontSize: "12px", color: C.muted }}>
            <MapPin style={{ width: "13px", height: "13px", color: "#9ca3af", flexShrink: 0 }} />
            <span>{locationLabel}</span>
          </div>
        ) : null}
      </div>

      <div
        style={{
          paddingTop: "10px",
          borderTop: `1px solid ${C.mutedBg}`,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
        }}
      >
        <span style={{ fontSize: "11px", fontWeight: 500, color: "#9ca3af" }}>
          Digital Menu &amp; Ordering
        </span>

        <button
          type="button"
          onClick={() => setLocation(menuPath)}
          aria-label={`View menu for ${restaurant.name}`}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            fontSize: "12px",
            fontWeight: 700,
            color: C.orange,
            padding: "6px 12px",
            borderRadius: "10px",
            backgroundColor: C.orangeBg,
            border: `1px solid ${C.orangeBorder}`,
            cursor: "pointer",
          }}
        >
          <span>View Menu</span>
          <ArrowRight style={{ width: "13px", height: "13px" }} />
        </button>
      </div>
    </article>
  );
}
