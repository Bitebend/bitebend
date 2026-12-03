import type { CustomerLocation } from "@/types/location";
import type { DiscoveryResponse, DiscoveryFilterOptions } from "@/types/discovery";

const rawBase: string = import.meta.env.VITE_API_URL ?? "";
const BASE: string = rawBase.includes("api-server-production-78de.up.railway.app")
  ? ""
  : rawBase.replace(/\/+$/, "").replace(/\/api$/, "");

export async function fetchDiscoveredRestaurants(
  location: CustomerLocation | null,
  options?: DiscoveryFilterOptions,
  signal?: AbortSignal,
): Promise<DiscoveryResponse> {
  const payload: Record<string, unknown> = {};

  if (location) {
    if (location.mode === "gps" && location.latitude !== null && location.longitude !== null) {
      payload.latitude = location.latitude;
      payload.longitude = location.longitude;
    } else if (location.mode === "manual" && location.city) {
      payload.city = location.city;
      if (location.locality) {
        payload.locality = location.locality;
      }
    }
  }

  if (options) {
    if (options.radiusKm !== undefined) {
      payload.radiusKm = options.radiusKm;
    }
    if (options.cuisine !== undefined && options.cuisine.trim() !== "") {
      payload.cuisine = options.cuisine.trim();
    }
    if (options.sortBy !== undefined) {
      payload.sortBy = options.sortBy;
    }
  }

  const response = await fetch(`${BASE}/api/restaurants/discover`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw new Error(
      `Failed to fetch restaurants (${response.status}): ${errorText || response.statusText}`,
    );
  }

  const text = await response.text();
  return JSON.parse(text) as DiscoveryResponse;
}
