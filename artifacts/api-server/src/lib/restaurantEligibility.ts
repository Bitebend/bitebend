export type RestaurantIneligibilityReason =
  | "inactive"
  | "unapproved"
  | "suspended"
  | "expired"
  | "no_plan"
  | "exhausted";

export interface RestaurantEligibilityFields {
  isActive: boolean;
  approvalStatus: string;
  subscriptionStatus: string;
  customerLimit: number | null | undefined;
  customersUsed: number | null | undefined;
  subscriptionExpiresAt?: Date | string | null;
}

export interface RestaurantEligibilityResult {
  eligible: boolean;
  reason: RestaurantIneligibilityReason | null;
  message: string | null;
}

function parseOptionalDate(val: Date | string | null | undefined): Date | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Evaluates whether a restaurant is eligible for public discovery and new customer ordering.
 *
 * Rules (Decisions 5 & 7):
 * - Must be active (`isActive === true`)
 * - Must be approved (`approvalStatus === "approved"`)
 * - Subscription status must be `"active"` (blocks `"suspended"`, `"expired"`, `"exhausted"`)
 * - Subscription must not be expired (`subscriptionExpiresAt >= now` if set)
 * - Customer quota must be strictly positive (`customerLimit > 0` — `0` is ineligible)
 * - Quota must not be exhausted (`customersUsed < customerLimit`)
 */
export function evaluateRestaurantEligibility(
  restaurant: RestaurantEligibilityFields,
  now: Date = new Date(),
): RestaurantEligibilityResult {
  if (!restaurant.isActive) {
    return {
      eligible: false,
      reason: "inactive",
      message: "This restaurant is currently unavailable and not accepting new orders.",
    };
  }

  if (restaurant.approvalStatus !== "approved") {
    return {
      eligible: false,
      reason: "unapproved",
      message: "This restaurant is currently unavailable for online ordering.",
    };
  }

  if (restaurant.subscriptionStatus === "suspended") {
    return {
      eligible: false,
      reason: "suspended",
      message: "This restaurant is temporarily unavailable and not accepting new orders.",
    };
  }

  const expiresAt = parseOptionalDate(restaurant.subscriptionExpiresAt);
  if (
    restaurant.subscriptionStatus === "expired" ||
    (expiresAt !== null && expiresAt.getTime() < now.getTime())
  ) {
    return {
      eligible: false,
      reason: "expired",
      message: "This restaurant's ordering service is currently unavailable. Please contact restaurant staff.",
    };
  }

  const limit = restaurant.customerLimit;
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
    return {
      eligible: false,
      reason: "no_plan",
      message: "This restaurant is currently not accepting new online orders.",
    };
  }

  const used = typeof restaurant.customersUsed === "number" && Number.isFinite(restaurant.customersUsed)
    ? restaurant.customersUsed
    : 0;

  if (restaurant.subscriptionStatus === "exhausted" || used >= limit) {
    return {
      eligible: false,
      reason: "exhausted",
      message: "This restaurant is currently unavailable for new orders. Please contact restaurant staff.",
    };
  }

  return {
    eligible: true,
    reason: null,
    message: null,
  };
}

export function isRestaurantEligible(
  restaurant: RestaurantEligibilityFields,
  now: Date = new Date(),
): boolean {
  return evaluateRestaurantEligibility(restaurant, now).eligible;
}
