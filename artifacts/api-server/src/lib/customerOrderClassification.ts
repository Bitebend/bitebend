export type CustomerOrderClassification =
  | "current"
  | "completed"
  | "cancelled_or_failed";

export interface ClassifiableOrderFields {
  status: string;
  paymentStatus: string;
  sessionId: number | null;
  sessionStatus: string | null;
  sessionBillStatus?: string | null;
}

export interface OrderCompletionTimestampFields {
  billVerifiedAt?: Date | string | null;
  orderPaidAt?: Date | string | null;
  orderVerifiedAt?: Date | string | null;
  sessionUpdatedAt?: Date | string | null;
  orderUpdatedAt?: Date | string | null;
  orderCreatedAt: Date | string;
}

const EXCLUDED_TERMINAL_ORDER_STATUSES = new Set(["cancelled", "payment_failed"]);
const SETTLED_SESSION_STATUSES = new Set(["closed", "paid"]);

/**
 * Classifies an individual customer order row into Current Orders, Recent Orders
 * (settled/completed), or Cancelled/Failed (History-only).
 *
 * Precedence:
 * 1. Always check cancelled / payment_failed FIRST so cancelled orders inside a
 *    settled session never leak into Current or Recent Orders.
 * 2. Session orders settle via closed/paid session or paid sessionBill.
 * 3. Non-session (legacy) orders settle only when BOTH kitchen status === "completed"
 *    and paymentStatus === "paid".
 * 4. All other orders remain in Current Orders.
 */
export function classifyCustomerOrder(
  order: ClassifiableOrderFields,
): CustomerOrderClassification {
  if (EXCLUDED_TERMINAL_ORDER_STATUSES.has(order.status)) {
    return "cancelled_or_failed";
  }

  if (order.sessionId !== null) {
    if (
      (order.sessionStatus && SETTLED_SESSION_STATUSES.has(order.sessionStatus)) ||
      order.sessionBillStatus === "paid"
    ) {
      return "completed";
    }
    return "current";
  }

  if (order.status === "completed" && order.paymentStatus === "paid") {
    return "completed";
  }

  return "current";
}

function toValidDate(val: Date | string | null | undefined): Date | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Derives the most reliable settlement/completion timestamp using existing schema columns:
 * sessionBills.verifiedAt -> orders.paidAt -> orders.verifiedAt ->
 * tableSessions.updatedAt -> orders.updatedAt -> orders.createdAt.
 */
export function getOrderCompletionTimestamp(
  fields: OrderCompletionTimestampFields,
): string {
  const candidates: Array<Date | string | null | undefined> = [
    fields.billVerifiedAt,
    fields.orderPaidAt,
    fields.orderVerifiedAt,
    fields.sessionUpdatedAt,
    fields.orderUpdatedAt,
    fields.orderCreatedAt,
  ];

  for (const candidate of candidates) {
    const parsed = toValidDate(candidate);
    if (parsed) {
      return parsed.toISOString();
    }
  }

  return new Date(0).toISOString();
}
