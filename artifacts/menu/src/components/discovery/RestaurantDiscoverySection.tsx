import { useState, useEffect, lazy, Suspense } from "react";
import { useCustomerLocation } from "@/context/LocationContext";
import { fetchDiscoveredRestaurants } from "@/lib/discoveryApi";
import type {
  DiscoveredRestaurant,
  DiscoveryResponse,
  SortOption,
} from "@/types/discovery";
import { RestaurantDiscoveryCard } from "./RestaurantDiscoveryCard";
import { RestaurantDiscoveryFilters } from "./RestaurantDiscoveryFilters";
import {
  Compass,
  LayoutList,
  Map as MapIcon,
  RefreshCw,
  AlertCircle,
  SearchX,
  UtensilsCrossed,
  Building2,
  ArrowLeft,
} from "lucide-react";

const RestaurantDiscoveryMap = lazy(() =>
  import("./RestaurantDiscoveryMap").then((m) => ({ default: m.RestaurantDiscoveryMap })),
);

const C = {
  card: "#ffffff",
  border: "#ede8e3",
  ink: "#1a0a00",
  muted: "#6b7280",
  mutedBg: "#f5f0eb",
  orange: "#ea580c",
  orangeBg: "#fff7ed",
  orangeBorder: "#fed7aa",
} as const;

export function RestaurantDiscoverySection() {
  const { location, clearLocation } = useCustomerLocation();

  const [data, setData] = useState<DiscoveryResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState<number>(0);

  const [viewMode, setViewMode] = useState<"list" | "map">("list");

  const [searchQuery, setSearchQuery] = useState<string>("");
  const [selectedCuisine, setSelectedCuisine] = useState<string>("");
  const [selectedSort, setSelectedSort] = useState<SortOption>(() => {
    return location?.mode === "gps"
      ? "nearest"
      : location?.mode === "manual"
      ? "relevance"
      : "name_asc";
  });
  const [selectedRadius, setSelectedRadius] = useState<number>(30);
  const [availableCuisines, setAvailableCuisines] = useState<string[]>([]);
  const [showAllUnfiltered, setShowAllUnfiltered] = useState<boolean>(false);

  useEffect(() => {
    if (showAllUnfiltered) {
      setSelectedSort("name_asc");
      return;
    }

    if (location?.mode === "gps") {
      setSelectedSort("nearest");
    } else if (location?.mode === "manual") {
      setSelectedSort("relevance");
    } else {
      setSelectedSort("name_asc");
    }
  }, [location?.mode, showAllUnfiltered]);

  useEffect(() => {
    setSearchQuery("");
    setSelectedCuisine("");
    setSelectedRadius(30);
  }, [location, showAllUnfiltered]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);

    const activeLocation = showAllUnfiltered ? null : location;

    const options = {
      radiusKm: activeLocation?.mode === "gps" ? selectedRadius : undefined,
      cuisine: selectedCuisine || undefined,
      sortBy: selectedSort,
    };

    fetchDiscoveredRestaurants(activeLocation, options, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setData(res);
          setLoading(false);
          setError(null);

          if (res.restaurants && res.restaurants.length > 0) {
            const foundCuisines = Array.from(
              new Set(
                res.restaurants
                  .map((r) => r.cuisineType)
                  .filter((c): c is string => Boolean(c && c.trim())),
              ),
            );

            setAvailableCuisines((prev) => {
              const combined = selectedCuisine
                ? Array.from(new Set([...prev, ...foundCuisines]))
                : Array.from(new Set(foundCuisines));
              return combined.sort((a, b) => a.localeCompare(b));
            });
          }
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || (err as { name?: string })?.name === "AbortError") {
          return;
        }
        setError("Unable to connect to restaurants right now. Please check your connection and try again.");
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [
    location,
    showAllUnfiltered,
    refreshKey,
    selectedRadius,
    selectedCuisine,
    selectedSort,
  ]);

  const getHeaderInfo = () => {
    if (showAllUnfiltered) {
      const areaName = location?.locality
        ? `${location.locality}, ${location.city}`
        : location?.city || location?.displayName || "your area";

      return {
        title: "All Restaurants",
        subtitle: `Showing all available restaurants across Bitebend (no matches in ${areaName})`,
      };
    }

    if (!location) {
      return {
        title: "All Restaurants",
        subtitle: "Explore active dining venues across the Bitebend network",
      };
    }

    if (location.mode === "gps") {
      return {
        title: "Restaurants Near You",
        subtitle: `Discovered via your device location within ${selectedRadius} km`,
      };
    }

    const areaName = location.locality
      ? `${location.locality}, ${location.city}`
      : location.city || "Selected Area";

    return {
      title: `Restaurants in ${areaName}`,
      subtitle: data?.fallback
        ? `No exact matches in ${location.locality || "locality"}, showing nearby restaurants in ${location.city}`
        : "Discovered based on your selected area",
    };
  };

  const headerInfo = getHeaderInfo();
  const rawRestaurants: DiscoveredRestaurant[] = data?.restaurants || [];

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const filteredRestaurants = rawRestaurants.filter((restaurant) => {
    if (!trimmedQuery) return true;
    const nameMatches = restaurant.name.toLowerCase().includes(trimmedQuery);
    const cuisineMatches = restaurant.cuisineType
      ? restaurant.cuisineType.toLowerCase().includes(trimmedQuery)
      : false;
    const descMatches = restaurant.description
      ? restaurant.description.toLowerCase().includes(trimmedQuery)
      : false;
    return nameMatches || cuisineMatches || descMatches;
  });

  const handleResetFilters = () => {
    setSearchQuery("");
    setSelectedCuisine("");
    setSelectedRadius(30);
    if (location?.mode === "gps") {
      setSelectedSort("nearest");
    } else if (location?.mode === "manual") {
      setSelectedSort("relevance");
    } else {
      setSelectedSort("name_asc");
    }
  };

  const hasActiveFilters = Boolean(
    searchQuery.trim() ||
      selectedCuisine ||
      (location?.mode === "gps" && (selectedSort !== "nearest" || selectedRadius !== 30)) ||
      (location?.mode === "manual" && selectedSort !== "relevance") ||
      (!location && selectedSort !== "name_asc"),
  );

  return (
    <section style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "10px",
          paddingBottom: "8px",
          borderBottom: `1px solid ${C.border}`,
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <h2
              style={{
                margin: 0,
                fontSize: "16px",
                fontWeight: 800,
                color: C.ink,
                display: "flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              <Compass style={{ width: "16px", height: "16px", color: C.orange, flexShrink: 0 }} />
              <span>{headerInfo.title}</span>
            </h2>
            <span
              style={{
                padding: "2px 8px",
                borderRadius: "12px",
                fontSize: "11px",
                fontWeight: 700,
                backgroundColor: C.mutedBg,
                color: C.muted,
              }}
            >
              {loading ? "..." : `${filteredRestaurants.length} found`}
            </span>
          </div>
          <p style={{ margin: "2px 0 0", fontSize: "12px", color: C.muted }}>{headerInfo.subtitle}</p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              padding: "2px",
              backgroundColor: C.mutedBg,
              borderRadius: "12px",
              border: `1px solid ${C.border}`,
            }}
            role="group"
            aria-label="Discovery view mode"
          >
            <button
              type="button"
              onClick={() => setViewMode("list")}
              aria-pressed={viewMode === "list"}
              aria-label="List view"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                padding: "5px 10px",
                borderRadius: "9px",
                fontSize: "12px",
                fontWeight: 600,
                border: "none",
                cursor: "pointer",
                backgroundColor: viewMode === "list" ? C.card : "transparent",
                color: viewMode === "list" ? C.ink : C.muted,
              }}
            >
              <LayoutList style={{ width: "14px", height: "14px" }} />
              <span>List</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode("map")}
              aria-pressed={viewMode === "map"}
              aria-label="Map view"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                padding: "5px 10px",
                borderRadius: "9px",
                fontSize: "12px",
                fontWeight: 600,
                border: "none",
                cursor: "pointer",
                backgroundColor: viewMode === "map" ? C.card : "transparent",
                color: viewMode === "map" ? C.ink : C.muted,
              }}
            >
              <MapIcon style={{ width: "14px", height: "14px" }} />
              <span>Map</span>
            </button>
          </div>

          {showAllUnfiltered ? (
            <button
              type="button"
              onClick={() => {
                setShowAllUnfiltered(false);
                handleResetFilters();
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                fontSize: "12px",
                fontWeight: 600,
                color: C.orange,
                padding: "6px 10px",
                borderRadius: "10px",
                backgroundColor: C.orangeBg,
                border: `1px solid ${C.orangeBorder}`,
                cursor: "pointer",
              }}
            >
              <ArrowLeft style={{ width: "12px", height: "12px" }} />
              <span>Back to my area</span>
            </button>
          ) : location ? (
            <button
              type="button"
              onClick={() => clearLocation()}
              style={{
                backgroundColor: "transparent",
                border: "none",
                fontSize: "12px",
                fontWeight: 500,
                color: C.muted,
                cursor: "pointer",
                padding: "4px",
              }}
            >
              Clear location
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => setRefreshKey((k) => k + 1)}
            disabled={loading}
            aria-label="Refresh discovery results"
            title="Refresh discovery results"
            style={{
              padding: "6px",
              borderRadius: "10px",
              border: `1px solid ${C.border}`,
              backgroundColor: C.card,
              color: C.muted,
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
            }}
          >
            <RefreshCw style={{ width: "14px", height: "14px" }} />
          </button>
        </div>
      </div>

      <RestaurantDiscoveryFilters
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        selectedCuisine={selectedCuisine}
        onCuisineChange={setSelectedCuisine}
        availableCuisines={availableCuisines}
        sortBy={selectedSort}
        onSortChange={setSelectedSort}
        isGpsMode={location?.mode === "gps" && !showAllUnfiltered}
        radiusKm={selectedRadius}
        onRadiusChange={setSelectedRadius}
        onResetFilters={handleResetFilters}
        hasActiveFilters={hasActiveFilters}
        disabled={loading && !data}
      />

      {loading && !data && (
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              style={{
                backgroundColor: C.card,
                border: `1px solid ${C.border}`,
                borderRadius: "18px",
                padding: "16px",
                minHeight: "100px",
              }}
            >
              <div style={{ fontSize: "13px", color: C.muted }}>Loading restaurants…</div>
            </div>
          ))}
        </div>
      )}

      {!loading && error && (
        <div
          style={{
            backgroundColor: C.orangeBg,
            border: `1px solid ${C.orangeBorder}`,
            borderRadius: "16px",
            padding: "20px",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            textAlign: "center",
            gap: "10px",
          }}
        >
          <AlertCircle style={{ width: "28px", height: "28px", color: C.orange }} />
          <div>
            <h3 style={{ margin: 0, fontSize: "14px", fontWeight: 700, color: C.ink }}>
              Unable to connect to restaurants
            </h3>
            <p style={{ margin: "4px 0 0", fontSize: "12px", color: C.muted }}>{error}</p>
          </div>
          <button
            type="button"
            onClick={() => setRefreshKey((k) => k + 1)}
            style={{
              padding: "8px 16px",
              backgroundColor: C.orange,
              color: "#ffffff",
              fontSize: "12px",
              fontWeight: 700,
              borderRadius: "10px",
              border: "none",
              cursor: "pointer",
            }}
          >
            Try Again
          </button>
        </div>
      )}

      {!loading && !error && rawRestaurants.length > 0 && filteredRestaurants.length === 0 && (
        <div
          style={{
            backgroundColor: C.card,
            border: `1px solid ${C.border}`,
            borderRadius: "16px",
            padding: "24px",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            textAlign: "center",
            gap: "10px",
          }}
        >
          <SearchX style={{ width: "28px", height: "28px", color: "#9ca3af" }} />
          <div>
            <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: C.ink }}>
              No restaurants match your search
            </h3>
            <p style={{ margin: "4px 0 0", fontSize: "12px", color: C.muted }}>
              Try checking for spelling errors or search for a different restaurant or cuisine.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setSearchQuery("")}
            style={{
              padding: "8px 14px",
              backgroundColor: C.orangeBg,
              border: `1px solid ${C.orangeBorder}`,
              color: C.orange,
              fontSize: "12px",
              fontWeight: 700,
              borderRadius: "10px",
              cursor: "pointer",
            }}
          >
            Clear Search
          </button>
        </div>
      )}

      {!loading && !error && rawRestaurants.length === 0 && Boolean(selectedCuisine) && (
        <div
          style={{
            backgroundColor: C.card,
            border: `1px solid ${C.border}`,
            borderRadius: "16px",
            padding: "24px",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            textAlign: "center",
            gap: "10px",
          }}
        >
          <UtensilsCrossed style={{ width: "28px", height: "28px", color: "#9ca3af" }} />
          <div>
            <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: C.ink }}>
              No {selectedCuisine} restaurants found
            </h3>
            <p style={{ margin: "4px 0 0", fontSize: "12px", color: C.muted }}>
              There are currently no active partner restaurants offering {selectedCuisine} here.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setSelectedCuisine("")}
            style={{
              padding: "8px 14px",
              backgroundColor: C.orangeBg,
              border: `1px solid ${C.orangeBorder}`,
              color: C.orange,
              fontSize: "12px",
              fontWeight: 700,
              borderRadius: "10px",
              cursor: "pointer",
            }}
          >
            Clear Cuisine Filter
          </button>
        </div>
      )}

      {!loading && !error && rawRestaurants.length === 0 && !selectedCuisine && (
        <div
          style={{
            backgroundColor: C.card,
            border: `1px solid ${C.border}`,
            borderRadius: "16px",
            padding: "24px",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            textAlign: "center",
            gap: "10px",
          }}
        >
          <Building2 style={{ width: "28px", height: "28px", color: "#9ca3af" }} />
          <div>
            <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: C.ink }}>
              No restaurants found
            </h3>
            <p style={{ margin: "4px 0 0", fontSize: "12px", color: C.muted }}>
              {location?.mode === "gps"
                ? `No Bitebend partner restaurants were found within ${selectedRadius} km yet.`
                : location?.mode === "manual"
                ? `No active Bitebend partner restaurants are listed in ${
                    location.locality ? `${location.locality}, ${location.city}` : location.city
                  } yet.`
                : "There are currently no eligible active restaurants available on the network."}
            </p>
          </div>

          {location && !showAllUnfiltered && (
            <button
              type="button"
              onClick={() => setShowAllUnfiltered(true)}
              style={{
                padding: "8px 14px",
                backgroundColor: C.orangeBg,
                border: `1px solid ${C.orangeBorder}`,
                color: C.orange,
                fontSize: "12px",
                fontWeight: 700,
                borderRadius: "10px",
                cursor: "pointer",
              }}
            >
              View All Restaurants Across Bitebend
            </button>
          )}
        </div>
      )}

      {!loading && !error && filteredRestaurants.length > 0 && (
        <>
          {viewMode === "list" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              {filteredRestaurants.map((restaurant) => (
                <RestaurantDiscoveryCard
                  key={restaurant.id}
                  restaurant={restaurant}
                  isGpsMode={location?.mode === "gps" && !showAllUnfiltered}
                />
              ))}
            </div>
          ) : (
            <Suspense
              fallback={
                <div
                  style={{
                    height: "420px",
                    borderRadius: "16px",
                    border: `1px solid ${C.border}`,
                    backgroundColor: C.card,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: "13px",
                    color: C.muted,
                  }}
                >
                  Loading map…
                </div>
              }
            >
              <RestaurantDiscoveryMap
                restaurants={filteredRestaurants}
                customerLocation={showAllUnfiltered ? null : location}
                isGpsMode={location?.mode === "gps" && !showAllUnfiltered}
                radiusKm={selectedRadius}
              />
            </Suspense>
          )}
        </>
      )}
    </section>
  );
}
