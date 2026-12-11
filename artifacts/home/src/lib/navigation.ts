/**
 * Bitebend Navigation Utilities (P3)
 */

/**
 * Constructs the canonical public customer menu URL for a given restaurant slug.
 *
 * - In production: resolves to https://menu.bitebend.in/:slug
 * - In preview / staging / localhost: resolves to /menu/:slug served by the unified server
 */
export function getRestaurantMenuUrl(slug: string, businessType?: string | null): string {
  const cleanSlug = encodeURIComponent(slug);
  const routePath = businessType === "hotel" ? `/hotel/${cleanSlug}` : `/${cleanSlug}`;

  if (typeof window === "undefined") {
    return `/menu${routePath}`;
  }

  const host = window.location.hostname.toLowerCase();

  if (host === "bitebend.in" || host === "www.bitebend.in") {
    return `https://menu.bitebend.in${routePath}`;
  }

  if (host === "menu.bitebend.in") {
    return routePath;
  }

  // Localhost, Cloud Run preview, dev server
  return `/menu${routePath}`;
}
