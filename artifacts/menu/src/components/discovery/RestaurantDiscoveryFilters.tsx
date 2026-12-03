import { Search, X, ArrowUpDown, MapPin, RotateCcw } from "lucide-react";
import type { SortOption } from "@/types/discovery";

const C = {
  card: "#ffffff",
  bg: "#faf9f6",
  border: "#ede8e3",
  ink: "#1a0a00",
  muted: "#6b7280",
  mutedBg: "#f5f0eb",
  orange: "#ea580c",
  orangeBg: "#fff7ed",
  orangeBorder: "#fed7aa",
} as const;

export interface RestaurantDiscoveryFiltersProps {
  searchQuery: string;
  onSearchChange: (query: string) => void;
  selectedCuisine: string;
  onCuisineChange: (cuisine: string) => void;
  availableCuisines: string[];
  sortBy: SortOption;
  onSortChange: (sort: SortOption) => void;
  isGpsMode: boolean;
  radiusKm: number;
  onRadiusChange: (radius: number) => void;
  onResetFilters: () => void;
  hasActiveFilters: boolean;
  disabled?: boolean;
}

export function RestaurantDiscoveryFilters({
  searchQuery,
  onSearchChange,
  selectedCuisine,
  onCuisineChange,
  availableCuisines,
  sortBy,
  onSortChange,
  isGpsMode,
  radiusKm,
  onRadiusChange,
  onResetFilters,
  hasActiveFilters,
  disabled = false,
}: RestaurantDiscoveryFiltersProps) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        padding: "12px",
        backgroundColor: C.bg,
        border: `1px solid ${C.border}`,
        borderRadius: "16px",
      }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" }}>
        <div style={{ position: "relative", flex: "1 1 200px", minWidth: "180px" }}>
          <Search
            style={{
              position: "absolute",
              left: "10px",
              top: "50%",
              transform: "translateY(-50%)",
              width: "15px",
              height: "15px",
              color: "#9ca3af",
              pointerEvents: "none",
            }}
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            disabled={disabled}
            placeholder="Search by restaurant, cuisine, or dish..."
            aria-label="Search restaurants by name, cuisine, or description"
            style={{
              width: "100%",
              boxSizing: "border-box",
              paddingLeft: "32px",
              paddingRight: "28px",
              height: "36px",
              fontSize: "12px",
              color: C.ink,
              backgroundColor: C.card,
              border: `1px solid ${C.border}`,
              borderRadius: "10px",
              outline: "none",
            }}
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => onSearchChange("")}
              disabled={disabled}
              aria-label="Clear search input"
              style={{
                position: "absolute",
                right: "8px",
                top: "50%",
                transform: "translateY(-50%)",
                backgroundColor: "transparent",
                border: "none",
                color: "#9ca3af",
                cursor: "pointer",
                padding: "2px",
                display: "flex",
                alignItems: "center",
              }}
            >
              <X style={{ width: "14px", height: "14px" }} />
            </button>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
          {isGpsMode && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "4px",
                backgroundColor: C.card,
                border: `1px solid ${C.border}`,
                padding: "3px",
                borderRadius: "10px",
              }}
              role="group"
              aria-label="GPS discovery radius"
            >
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 600,
                  color: C.muted,
                  padding: "0 4px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "3px",
                }}
              >
                <MapPin style={{ width: "12px", height: "12px", color: C.orange }} />
              </span>
              {[5, 10, 15, 30].map((r) => {
                const isActive = radiusKm === r;
                return (
                  <button
                    key={r}
                    type="button"
                    onClick={() => onRadiusChange(r)}
                    disabled={disabled}
                    aria-pressed={isActive}
                    aria-label={`Set radius to ${r} kilometers`}
                    style={{
                      padding: "4px 8px",
                      fontSize: "11px",
                      fontWeight: 600,
                      borderRadius: "7px",
                      border: "none",
                      cursor: "pointer",
                      backgroundColor: isActive ? C.orange : "transparent",
                      color: isActive ? "#ffffff" : C.muted,
                    }}
                  >
                    {r}km
                  </button>
                );
              })}
            </div>
          )}

          <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
            <ArrowUpDown
              style={{
                position: "absolute",
                left: "9px",
                width: "13px",
                height: "13px",
                color: C.muted,
                pointerEvents: "none",
              }}
            />
            <select
              id="discovery-sort"
              value={sortBy}
              onChange={(e) => onSortChange(e.target.value as SortOption)}
              disabled={disabled}
              aria-label="Sort restaurants by"
              style={{
                height: "36px",
                paddingLeft: "28px",
                paddingRight: "24px",
                fontSize: "12px",
                fontWeight: 600,
                color: C.ink,
                backgroundColor: C.card,
                border: `1px solid ${C.border}`,
                borderRadius: "10px",
                cursor: "pointer",
              }}
            >
              <option value="nearest">Nearest</option>
              <option value="relevance">Relevance</option>
              <option value="name_asc">A to Z</option>
              <option value="newest">Newest</option>
            </select>
          </div>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={onResetFilters}
              disabled={disabled}
              aria-label="Reset all discovery filters"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                height: "36px",
                padding: "0 10px",
                fontSize: "12px",
                fontWeight: 600,
                color: C.orange,
                backgroundColor: C.orangeBg,
                border: `1px solid ${C.orangeBorder}`,
                borderRadius: "10px",
                cursor: "pointer",
              }}
            >
              <RotateCcw style={{ width: "12px", height: "12px" }} />
              <span>Reset</span>
            </button>
          )}
        </div>
      </div>

      {availableCuisines.length > 0 && (
        <div
          style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}
          role="group"
          aria-label="Filter by cuisine"
        >
          <span style={{ fontSize: "11px", fontWeight: 600, color: C.muted, marginRight: "2px" }}>
            Cuisines:
          </span>
          <button
            type="button"
            onClick={() => onCuisineChange("")}
            disabled={disabled}
            aria-pressed={selectedCuisine === ""}
            aria-label="Show all cuisines"
            style={{
              padding: "4px 10px",
              fontSize: "12px",
              fontWeight: 600,
              borderRadius: "8px",
              border: `1px solid ${selectedCuisine === "" ? C.ink : C.border}`,
              backgroundColor: selectedCuisine === "" ? C.ink : C.card,
              color: selectedCuisine === "" ? "#ffffff" : C.muted,
              cursor: "pointer",
            }}
          >
            All
          </button>

          {availableCuisines.map((cuisine) => {
            const isSelected = selectedCuisine.toLowerCase() === cuisine.toLowerCase();
            return (
              <button
                key={cuisine}
                type="button"
                onClick={() => onCuisineChange(isSelected ? "" : cuisine)}
                disabled={disabled}
                aria-pressed={isSelected}
                aria-label={`Filter by ${cuisine} cuisine`}
                style={{
                  padding: "4px 10px",
                  fontSize: "12px",
                  fontWeight: 600,
                  borderRadius: "8px",
                  border: `1px solid ${isSelected ? C.orange : C.border}`,
                  backgroundColor: isSelected ? C.orange : C.card,
                  color: isSelected ? "#ffffff" : C.muted,
                  cursor: "pointer",
                }}
              >
                {cuisine}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
