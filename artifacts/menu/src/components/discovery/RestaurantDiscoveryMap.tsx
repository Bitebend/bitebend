import { useEffect, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { DiscoveredRestaurant } from "@/types/discovery";
import type { CustomerLocation } from "@/types/location";
import { MapPinOff } from "lucide-react";

interface RestaurantDiscoveryMapProps {
  restaurants: DiscoveredRestaurant[];
  customerLocation: CustomerLocation | null;
  isGpsMode: boolean;
  radiusKm?: number;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function isValidCoordinatePair(latitude: unknown, longitude: unknown): latitude is number {
  return (
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

function formatDistance(km: number | null): string | null {
  if (km === null || km === undefined) return null;
  if (km < 0.1) return "< 100 m away";
  if (km < 1) return `${Math.round(km * 1000)} m away`;
  return `${km.toFixed(1)} km away`;
}

function createRestaurantPinIcon(): L.DivIcon {
  return L.divIcon({
    className: "bb-restaurant-map-pin",
    html: `
      <div style="width: 32px; height: 40px; display: flex; align-items: center; justify-content: center; cursor: pointer;">
        <svg viewBox="0 0 24 30" width="32" height="40" style="filter: drop-shadow(0 3px 5px rgba(0,0,0,0.32));">
          <path d="M12 0C5.373 0 0 5.373 0 12c0 8.5 12 18 12 18s12-9.5 12-18c0-6.627-5.373-12-12-12z" fill="#ea580c"/>
          <circle cx="12" cy="11" r="5" fill="#ffffff"/>
          <path d="M10 9v4M14 9v4M12 8v6" stroke="#ea580c" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
      </div>
    `,
    iconSize: [32, 40],
    iconAnchor: [16, 40],
    popupAnchor: [0, -40],
  });
}

function createCustomerGpsIcon(): L.DivIcon {
  return L.divIcon({
    className: "bb-customer-gps-pin",
    html: `
      <div style="width: 30px; height: 30px; position: relative; display: flex; align-items: center; justify-content: center;">
        <div style="position: absolute; width: 18px; height: 18px; border-radius: 50%; background: #2563eb; border: 3px solid #ffffff; box-shadow: 0 2px 6px rgba(0,0,0,0.35);"></div>
        <div style="position: absolute; width: 6px; height: 6px; border-radius: 50%; background: #ffffff;"></div>
      </div>
    `,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
    popupAnchor: [0, -16],
  });
}

export function RestaurantDiscoveryMap({
  restaurants,
  customerLocation,
  isGpsMode,
  radiusKm = 30,
}: RestaurantDiscoveryMapProps) {
  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);
  const prevBoundsKeyRef = useRef<string>("");

  const validRestaurants = restaurants.filter(
    (r): r is DiscoveredRestaurant & { latitude: number; longitude: number } =>
      isValidCoordinatePair(r.latitude, r.longitude),
  );

  const hasCustomerGps = Boolean(
    isGpsMode &&
      isValidCoordinatePair(customerLocation?.latitude, customerLocation?.longitude),
  );

  const customerLat = hasCustomerGps ? (customerLocation!.latitude as number) : null;
  const customerLng = hasCustomerGps ? (customerLocation!.longitude as number) : null;

  useEffect(() => {
    if (!mapContainerRef.current || mapInstanceRef.current) return;

    const map = L.map(mapContainerRef.current, {
      center: [20.5937, 78.9629],
      zoom: 5,
      zoomControl: true,
      scrollWheelZoom: true,
    });

    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution:
        '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>',
      maxZoom: 19,
    }).addTo(map);

    const layerGroup = L.layerGroup().addTo(map);
    markersLayerRef.current = layerGroup;
    mapInstanceRef.current = map;

    const timer = setTimeout(() => {
      map.invalidateSize();
    }, 150);

    return () => {
      clearTimeout(timer);
      map.remove();
      mapInstanceRef.current = null;
      markersLayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapInstanceRef.current;
    const layerGroup = markersLayerRef.current;
    if (!map || !layerGroup) return;

    layerGroup.clearLayers();
    const boundsPoints: [number, number][] = [];

    if (hasCustomerGps && customerLat !== null && customerLng !== null) {
      boundsPoints.push([customerLat, customerLng]);
      L.marker([customerLat, customerLng], {
        icon: createCustomerGpsIcon(),
        title: "Your Location",
        zIndexOffset: 1000,
      }).addTo(layerGroup);

      if (radiusKm && radiusKm > 0) {
        L.circle([customerLat, customerLng], {
          radius: radiusKm * 1000,
          color: "#3b82f6",
          weight: 1.5,
          opacity: 0.35,
          dashArray: "4, 6",
          fillColor: "#3b82f6",
          fillOpacity: 0.05,
        }).addTo(layerGroup);
      }
    }

    validRestaurants.forEach((restaurant) => {
      boundsPoints.push([restaurant.latitude, restaurant.longitude]);

      const marker = L.marker([restaurant.latitude, restaurant.longitude], {
        icon: createRestaurantPinIcon(),
        title: restaurant.name,
      });

      const localityCity = [restaurant.locality, restaurant.city].filter(Boolean).join(", ");
      const distanceText =
        isGpsMode && restaurant.distanceKm !== null
          ? formatDistance(restaurant.distanceKm)
          : null;
      const encodedSlug = encodeURIComponent(restaurant.slug);
      const menuUrl = restaurant.businessType === "hotel" ? `/hotel/${encodedSlug}` : `/menu/${encodedSlug}`;

      const popupContent = `
        <div style="font-family: inherit; min-width: 190px; max-width: 240px; padding: 2px;">
          <div style="font-size: 14px; font-weight: 700; color: #1a0a00; margin-bottom: 4px;">
            ${escapeHtml(restaurant.name)}
          </div>
          ${localityCity ? `<div style="font-size: 11px; color: #6b7280; margin-bottom: 6px;">${escapeHtml(localityCity)}</div>` : ""}
          ${distanceText ? `<div style="font-size: 11px; font-weight: 600; color: #ea580c; margin-bottom: 8px;">${escapeHtml(distanceText)}</div>` : ""}
          <a
            href="${escapeHtml(menuUrl)}"
            style="display: block; text-align: center; background: #ea580c; color: #ffffff; text-decoration: none; font-size: 12px; font-weight: 700; padding: 7px 12px; border-radius: 8px;"
          >
            View Menu →
          </a>
        </div>
      `;

      marker.bindPopup(popupContent, { closeButton: true });
      marker.addTo(layerGroup);
    });

    const currentBoundsKey = `${boundsPoints
      .map((p) => `${p[0].toFixed(4)},${p[1].toFixed(4)}`)
      .sort()
      .join("|")}_gps_${hasCustomerGps}_r_${radiusKm}`;

    if (currentBoundsKey !== prevBoundsKeyRef.current) {
      prevBoundsKeyRef.current = currentBoundsKey;
      if (boundsPoints.length === 1) {
        map.setView(boundsPoints[0], 14, { animate: true });
      } else if (boundsPoints.length > 1) {
        map.fitBounds(L.latLngBounds(boundsPoints), {
          padding: [45, 45],
          maxZoom: 15,
          animate: true,
        });
      }
    }
  }, [
    restaurants,
    customerLocation,
    isGpsMode,
    radiusKm,
    hasCustomerGps,
    customerLat,
    customerLng,
    validRestaurants,
  ]);

  const hasAnyCoordinates = validRestaurants.length > 0 || hasCustomerGps;

  return (
    <div
      style={{
        position: "relative",
        width: "100%",
        borderRadius: "16px",
        overflow: "hidden",
        border: "1px solid #ede8e3",
        backgroundColor: "#f8f6f2",
      }}
    >
      <div
        ref={mapContainerRef}
        style={{ width: "100%", height: "420px", zIndex: 0 }}
        tabIndex={0}
        aria-label="Interactive Restaurant Discovery Map"
      />

      {!hasAnyCoordinates && (
        <div
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            zIndex: 10,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: "rgba(255,255,255,0.88)",
            padding: "24px",
            textAlign: "center",
          }}
        >
          <MapPinOff style={{ width: "28px", height: "28px", color: "#9ca3af", marginBottom: "8px" }} />
          <h4 style={{ margin: 0, fontSize: "14px", fontWeight: 700, color: "#1a0a00" }}>
            No Map Coordinates Available
          </h4>
          <p style={{ margin: "4px 0 0", fontSize: "12px", color: "#6b7280", maxWidth: "300px" }}>
            No restaurant location data is available for these results.
          </p>
        </div>
      )}

      <div
        style={{
          position: "absolute",
          top: "12px",
          right: "12px",
          zIndex: 400,
          backgroundColor: "rgba(255,255,255,0.95)",
          border: "1px solid #ede8e3",
          borderRadius: "12px",
          padding: "6px 10px",
          fontSize: "12px",
          fontWeight: 600,
          color: "#1a0a00",
          pointerEvents: "none",
        }}
      >
        {validRestaurants.length} of {restaurants.length} on map
      </div>
    </div>
  );
}
