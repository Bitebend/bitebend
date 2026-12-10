export interface MenuItemData {
  id: number;
  name: string;
  description: string | null;
  price: number;
  imageUrl: string | null;
  isVeg: boolean;
  isAvailable: boolean;
  categoryId: number;
}

export interface CategoryData {
  id: number;
  name: string;
  displayOrder: number;
  items: MenuItemData[];
}

export interface HotelFloorPublic {
  id: number;
  name: string;
  floorNumber: number;
}

export interface HotelRoomPublic {
  id: number;
  floorId: number;
  roomNumber: string;
  roomType: string | null;
  isOccupied: boolean;
  roomPhoneLock: boolean;
}

export interface HotelPublicMetadata {
  otpRequired?: boolean;
  floors: HotelFloorPublic[];
  rooms: HotelRoomPublic[];
}

export interface HotelVerifiedStay {
  id: number;
  roomId: number;
  floorId: number;
  roomNumber: string;
  floorName: string;
  roomPhoneLock: boolean;
  checkedInAt: string;
}

export interface RestaurantData {
  id: number;
  name: string;
  description: string | null;
  cuisineType: string;
  logoUrl: string | null;
  address: string;
  city: string;
  phone: string;
  taxPercent: number;
  upiId: string | null;
  upiName: string | null;
  personalUpiEnabled: boolean;
  hasPaymentQr: boolean;
  extractedUpiId: string | null;
  extractedMerchantName: string | null;
  seatingLabel: string | null;
  businessType?: "restaurant" | "hotel";
  hotelOrderHandlingMode?: "combined" | "separate";
  orderingEligible?: boolean;
  eligibilityReason?: string | null;
  unavailableMessage?: string | null;
}

export interface TableData {
  id: number;
  tableNumber: string;
  area: string | null;
  isOccupied: boolean;
}

export interface CartItem {
  item: MenuItemData;
  quantity: number;
}

export type OrderType = "dine_in" | "take_away" | "room_service";
export type ViewState =
  | "landing"
  | "menu"
  | "cart"
  | "form"
  | "pending_upi_payment"
  | "payment_bill"
  | "success"
  /** @deprecated — only active when VITE_ENABLE_CUSTOMER_RAZORPAY=true */
  | "razorpay_checkout";

/** @deprecated — only used when VITE_ENABLE_CUSTOMER_RAZORPAY=true */
export interface RazorpayCheckoutState {
  keyId: string;
  razorpayOrderId: string;
  /** Amount in paise (integer) */
  amountPaise: number;
  restaurantName: string;
}

export interface PlacedOrderItem {
  name: string;
  quantity: number;
  unitPrice: number;
  isVeg: boolean;
}

export interface SessionLockState {
  lockType: "bill_locked" | "table_occupied";
  billStatus?: string | null;
  billTotal?: number | null;
  billNumber?: string | null;
  tableOwnedByThisPhone?: boolean;
}
