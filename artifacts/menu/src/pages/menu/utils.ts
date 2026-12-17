// ── Safe localStorage helpers ─────────────────────────────────────────────────
// localStorage can be null on some mobile browsers when storage is blocked
// (e.g. iOS Safari "Block All Cookies" mode).

import type { OrderType } from "./types";

export function lsGet(key: string): string {
  try {
    return localStorage?.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function lsSet(key: string, value: string): void {
  try {
    localStorage?.setItem(key, value);
  } catch {
    /* ignore */
  }
}

// ── Safe sessionStorage helpers ───────────────────────────────────────────────
export function ssGet(key: string): string {
  try {
    return sessionStorage?.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function ssSet(key: string, value: string): void {
  try {
    sessionStorage?.setItem(key, value);
  } catch {
    /* ignore */
  }
}

export function ssRemove(key: string): void {
  try {
    sessionStorage?.removeItem(key);
  } catch {
    /* ignore */
  }
}

export const OTHER_TABLES_AREA = "Other Tables";

// ── Session Order Context Persistence ─────────────────────────────────────────
export interface SavedOrderContext {
  orderType: OrderType;
  selectedArea: string | null;
  manualTableNumber: string;
  selectedTableId: number | null;
  selectedFloorId?: number | null;
  selectedRoomId?: number | null;
  selectedRoomNumber?: string;
  selectedFloorName?: string;
  sourceUrlTableId?: number | null;
  lastView?: "landing" | "menu";
}

export function getSavedOrderContext(restaurantParam: string): SavedOrderContext | null {
  if (!restaurantParam) return null;
  try {
    const raw = sessionStorage?.getItem(`bb_order_ctx_${restaurantParam}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      (parsed.orderType === "dine_in" ||
        parsed.orderType === "take_away" ||
        parsed.orderType === "room_service")
    ) {
      return {
        orderType: parsed.orderType,
        selectedArea: typeof parsed.selectedArea === "string" ? parsed.selectedArea : null,
        manualTableNumber: typeof parsed.manualTableNumber === "string" ? parsed.manualTableNumber : "",
        selectedTableId: typeof parsed.selectedTableId === "number" ? parsed.selectedTableId : null,
        selectedFloorId: typeof parsed.selectedFloorId === "number" ? parsed.selectedFloorId : null,
        selectedRoomId: typeof parsed.selectedRoomId === "number" ? parsed.selectedRoomId : null,
        selectedRoomNumber: typeof parsed.selectedRoomNumber === "string" ? parsed.selectedRoomNumber : "",
        selectedFloorName: typeof parsed.selectedFloorName === "string" ? parsed.selectedFloorName : "",
        sourceUrlTableId:
          typeof parsed.sourceUrlTableId === "number"
            ? parsed.sourceUrlTableId
            : parsed.sourceUrlTableId === null
              ? null
              : undefined,
        lastView:
          parsed.lastView === "landing" || parsed.lastView === "menu"
            ? parsed.lastView
            : undefined,
      };
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function saveOrderContext(restaurantParam: string, ctx: SavedOrderContext): void {
  if (!restaurantParam) return;
  try {
    sessionStorage?.setItem(`bb_order_ctx_${restaurantParam}`, JSON.stringify(ctx));
  } catch {
    /* ignore */
  }
}

export function clearOrderContext(restaurantParam: string): void {
  if (!restaurantParam) return;
  try {
    sessionStorage?.removeItem(`bb_order_ctx_${restaurantParam}`);
  } catch {
    /* ignore */
  }
}

export function toTenDigitIndianPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "").replace(/^0+/, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 10) return digits;
  return digits.slice(-10);
}

export function formatHotelRoomLabel(
  roomNumber?: string | null,
  floorName?: string | null,
): string {
  const room = roomNumber?.trim();
  const floor = floorName?.trim();
  if (room && floor) return `Room Service · ${floor} · Room ${room}`;
  if (room) return `Room Service · Room ${room}`;
  return "Room Service";
}

export function getHotelPhoneToken(restaurantId: number): string {
  return ssGet(`bb_hotel_phone_token_${restaurantId}`);
}

export function saveHotelPhoneToken(restaurantId: number, token: string): void {
  ssSet(`bb_hotel_phone_token_${restaurantId}`, token);
}

export function clearHotelPhoneToken(restaurantId: number): void {
  ssRemove(`bb_hotel_phone_token_${restaurantId}`);
}

export function getHotelStayPinToken(restaurantId: number): string {
  return ssGet(`bb_hotel_stay_pin_token_${restaurantId}`);
}

export function saveHotelStayPinToken(restaurantId: number, token: string): void {
  ssSet(`bb_hotel_stay_pin_token_${restaurantId}`, token);
}

export function clearHotelStayPinToken(restaurantId: number): void {
  ssRemove(`bb_hotel_stay_pin_token_${restaurantId}`);
}

// ── UPI Text Sanitizer ────────────────────────────────────────────────────────
// Different UPI apps parse reserved characters differently. For example, Paytm
// fails on # (even percent-encoded), and other apps can choke on ? & = % ; : / \.
// This helper strips all such characters from human-readable fields (pn, tn, tr)
// before they reach either the upi:// URL or the Android intent:// URL.
//
// NOTE: Do NOT apply this to the payee address (pa). The @ separator in a VPA
// (e.g. merchant@upi) is required and must never be stripped.

export function sanitizeUPIText(value: string, maxLen: number): string {
  return value
    .replace(/[#?&=%:;/\\]/g, "")   // remove UPI-reserved / URL-special chars
    .replace(/\s+/g, " ")            // collapse repeated whitespace
    .trim()
    .slice(0, maxLen);
}

// ── UPI Deep Link Generator ───────────────────────────────────────────────────
// Uses encodeURIComponent (produces %20 for spaces) rather than URLSearchParams
// (which produces + for spaces). The BHIM/UPI spec requires %20 encoding; several
// UPI apps (GPay, PhonePe, Paytm) misparse + in payee-name or transaction-note.

export function generateUPILink(
  upiId: string,
  name: string,
  amount: number,
  orderId: number,
): string {
  // pa (payee VPA) must NOT be sanitized or encoded — the @ separator is part
  // of the UPI address format and must arrive as a literal @. Encoding it to
  // %40 causes every UPI app to fail VPA resolution.
  const pa = upiId.trim();

  // pn / tn: sanitize reserved chars first, then %20-encode spaces.
  // URLSearchParams emits + for spaces which many apps misparse, so we build
  // the string manually with encodeURIComponent after sanitizing.
  const pn = encodeURIComponent(sanitizeUPIText(name, 50));

  // amount must be a decimal string with exactly two decimal places, no currency
  // symbol (e.g. "250.00" not "₹250" or "250 INR").
  const am = Number(amount).toFixed(2);

  // tn (transaction note): "Order-{id}" — a plain alphanumeric string with no
  // UPI-reserved chars, so sanitize + encodeURIComponent are both no-ops here.
  // Included so GPay / PhonePe / BHIM show the order reference to the customer.
  // Paytm ignores tn but does not reject the payment request because of it.
  const tn = encodeURIComponent(sanitizeUPIText(`Order-${orderId}`, 25));

  return `upi://pay?pa=${pa}&pn=${pn}&am=${am}&tn=${tn}&cu=INR`;
}
