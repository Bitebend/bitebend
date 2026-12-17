export interface AuthUser {
  id: number;
  email: string;
  name: string;
  role: "super_admin" | "owner" | "partner";
  restaurantId: number | null;
  businessType?: "restaurant" | "hotel";
  hotelOrderHandlingMode?: "combined" | "separate";
}

export interface PartnerProfile {
  id: number;
  userId: number;
  name: string;
  email: string;
  phone: string;
  referralCode: string;
  commissionPercentage: number;
  status: "active" | "suspended";
  payoutDetails?: {
    upiId?: string | null;
    accountName?: string | null;
    accountNumber?: string | null;
    ifsc?: string | null;
    bankName?: string | null;
    updatedAt?: string;
  } | null;
  createdAt: string;
  updatedAt?: string;
  totalRestaurants?: number;
  totalEarned?: number;
  totalPending?: number;
  totalApproved?: number;
  totalPaid?: number;
}

export interface PartnerCommission {
  id: number;
  partnerId: number;
  partnerName?: string;
  partnerEmail?: string;
  partnerReferralCode?: string;
  partnerPayoutDetails?: any;
  restaurantId: number;
  restaurantName?: string;
  restaurantCity?: string;
  subscriptionTransactionId: number;
  transactionAmount: number;
  commissionRate: number;
  commissionAmount: number;
  currency: string;
  status: "pending" | "approved" | "paid" | "cancelled";
  payoutReference?: string | null;
  paidAt?: string | null;
  notes?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface PartnerDashboardData {
  partner: PartnerProfile;
  metrics: {
    totalRestaurants: number;
    activeRestaurants: number;
    totalEarned: number;
    pendingPayout: number;
    approvedPayout: number;
    paidPayout: number;
  };
  recentRestaurants: Array<{
    id: number;
    name: string;
    slug: string;
    phone: string;
    email: string;
    city: string;
    subscriptionStatus: string;
    subscriptionPlan: string;
    planId: number | null;
    isActive: boolean;
    createdAt: string;
  }>;
  recentCommissions: PartnerCommission[];
}

export interface SubscriptionPlan {
  id: number;
  name: string;
  price: number;
  customerLimit: number;
  description: string | null;
  isActive: boolean;
  displayOrder: number;
  validityType: "days" | "months";
  validityValue: number;
}

export interface SubscriptionTransaction {
  id: number;
  restaurantId: number;
  planId: number;
  amount: number;
  paymentMethod: string;
  razorpayOrderId: string | null;
  razorpayPaymentId: string | null;
  status: "pending" | "paid" | "failed";
  customersAdded: number;
  createdAt: string;
  planName?: string;
  restaurantName?: string | null;
  restaurantState?: string | null;
  restaurantDistrict?: string | null;
}

export interface Notification {
  id: number;
  restaurantId: number | null;
  title: string;
  message: string;
  type: "info" | "warning" | "success" | "error";
  isRead: boolean;
  createdAt: string;
}

export interface Restaurant {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  cuisineType: string;
  logoUrl: string | null;
  address: string;
  locality: string | null;
  city: string;
  state: string | null;
  district: string | null;
  latitude: number | null;
  longitude: number | null;
  phone: string;
  email: string;
  ownerId: number | null;
  isActive: boolean;
  upiId: string | null;
  upiName: string | null;
  personalUpiEnabled: boolean;
  upiVerified: boolean;
  verifiedAt: string | null;
  qrImageData: string | null;
  qrDecodedPayload: string | null;
  qrMerchantName: string | null;
  qrExtractedUpiId: string | null;
  paymentQrEnabled: boolean;
  whatsappNumber: string | null;
  taxPercent: number;
  seatingLabel: string | null;
  businessType?: "restaurant" | "hotel";
  hotelOrderHandlingMode?: "combined" | "separate";
  approvalStatus: "pending" | "approved" | "rejected";
  approvalNote: string | null;
  planId: number | null;
  customersUsed: number;
  customerLimit: number;
  subscriptionStatus: "active" | "exhausted" | "suspended" | "expired";
  subscriptionExpiresAt: string | null;
  subscriptionStartedAt: string | null;
  partnerId?: number | null;
  partnerName?: string | null;
  partnerCode?: string | null;
  createdAt: string;
}

export interface RestaurantSummary {
  id: number;
  name: string;
  slug: string;
  seatingLabel: string | null;
  businessType?: "restaurant" | "hotel";
  hotelOrderHandlingMode?: "combined" | "separate";
  customerLimit: number;
  customersUsed: number;
  subscriptionStatus: "active" | "exhausted" | "suspended" | "expired";
  subscriptionExpiresAt: string | null;
  subscriptionStartedAt: string | null;
  planId: number | null;
  approvalStatus: "pending" | "approved" | "rejected";
  isActive: boolean;
}

export interface RestaurantProfile {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  cuisineType: string;
  logoUrl: string | null;
  address: string | null;
  locality: string | null;
  city: string;
  state: string | null;
  district: string | null;
  latitude: number | null;
  longitude: number | null;
  phone: string;
  email: string;
  upiId: string | null;
  upiName: string | null;
  personalUpiEnabled: boolean;
  upiVerified: boolean;
  verifiedAt: string | null;
  qrImageData: string | null;
  qrDecodedPayload: string | null;
  qrMerchantName: string | null;
  qrExtractedUpiId: string | null;
  paymentQrEnabled: boolean;
  whatsappNumber: string | null;
  taxPercent: number;
  businessType?: "restaurant" | "hotel";
  hotelOrderHandlingMode?: "combined" | "separate";
}

export interface ProfilePinActiveChallenge {
  challengeId: string;
  deliveryStatus: string;
  failureCode: string | null;
  remainingAttempts: number;
  expiresAt: string;
  cooldownEndsAt: string;
}

export interface ProfilePinStatus {
  configured: boolean;
  locked: boolean;
  lockedUntil: string | null;
  lockoutLevel: number;
  failedAttempts: number;
  unlocked: boolean;
  unlockExpiresAt: string | null;
  recoveryEligible: boolean;
  recoveryIneligibleReason: string | null;
  maskedRecoveryPhone: string | null;
  activeChallenge: ProfilePinActiveChallenge | null;
}

export interface ProfilePinTokenResponse {
  ok: boolean;
  pinVersion: number;
  unlockToken: string;
  expiresAt: string;
}

export interface ProfilePinForgotOtpResponse {
  ok: boolean;
  challengeId: string;
  deliveryStatus: string;
  maskedPhone: string;
  expiresAt: string;
  cooldownSeconds: number;
  failureCode?: string;
}

export interface AdminProfilePinResetResult {
  ok: boolean;
  hadPin: boolean;
}

export interface AdminOwnerPhoneRebindResult {
  ok: boolean;
  maskedPhone: string;
}

export interface MenuCategory {
  id: number;
  restaurantId: number;
  name: string;
  displayOrder: number;
  isActive: boolean;
}

export interface MenuItem {
  id: number;
  restaurantId: number;
  categoryId: number;
  name: string;
  description: string | null;
  price: number;
  imageUrl: string | null;
  isAvailable: boolean;
  isVeg: boolean;
  displayOrder: number;
  availableForRoomService?: boolean;
  availableForDineIn?: boolean;
}

export interface RestaurantTable {
  id: number;
  restaurantId: number;
  tableNumber: string;
  area: string | null;
  qrCodeUrl: string | null;
  isOccupied: boolean;
  isActive?: boolean;
}

export interface OrderItem {
  id: number;
  orderId: number;
  menuItemId: number;
  name: string;
  quantity: number;
  unitPrice: number;
  isVeg: boolean;
  notes: string | null;
}

export interface SessionBill {
  id: number;
  sessionId: number;
  restaurantId: number;
  billNumber: string;
  subtotal: number;
  tax: number;
  total: number;
  status: "generated" | "sent" | "awaiting_verification" | "paid" | "cancelled";
  customerPhone: string | null;
  sentAt: string | null;
  hasScreenshot: boolean;
  screenshotReceivedAt: string | null;
  senderPhone: string | null;
  phoneMismatch: boolean;
  verifiedAt: string | null;
  verifiedBy: number | null;
  resentAt: string | null;
  resentCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentScreenshotInboxEntry {
  id: number;
  restaurantId: number;
  receivedAt: string;
  senderJid: string | null;
  senderPhone: string | null;
  source: string;
  matchStatus: "matched" | "unmatched" | "ambiguous";
  matchedSessionId: number | null;
  matchedBillId: number | null;
  matchingStrategy: string | null;
  isDuplicate: boolean;
  hasScreenshot: boolean;
  archivedAt: string | null;
  attachedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentScreenshotInboxResponse {
  entries: PaymentScreenshotInboxEntry[];
  total: number;
  page: number;
  totalPages: number;
}

export interface HistorySessionBill {
  id: number;
  sessionId: number;
  billNumber: string;
  subtotal: number;
  tax: number;
  total: number;
  status: "generated" | "sent" | "awaiting_verification" | "paid" | "cancelled";
  customerPhone: string | null;
  billGeneratedAt: string;
  billSentAt: string | null;
  screenshotReceivedAt: string | null;
  verifiedAt: string | null;
  verifiedBy: number | null;
  verifiedByName: string | null;
  resentAt: string | null;
  resentCount: number;
  hasScreenshot: boolean;
}

export interface HistoryOrderItem {
  id: number;
  name: string;
  quantity: number;
  unitPrice: number;
  isVeg: boolean;
  notes: string | null;
}

export interface HistoryHotelSettlement {
  id: number;
  finalBillNumber: string | null;
  status: string;
  paymentMethod: string | null;
  subtotalAmount: number;
  taxAmount: number;
  totalPayableAmount: number;
  roomServiceTotal: number;
  dineInTotal: number;
  settledAmount: number;
  previouslyPaidAmount: number;
  settledAt: string | null;
  verifiedAt: string | null;
}

export interface HistoryOrder {
  id: number;
  customerName: string;
  customerPhone: string;
  status: string;
  orderMode?: "dine_in" | "takeaway" | "room_service";
  subtotal: number;
  tax: number;
  total: number;
  paymentStatus: string;
  createdAt: string;
  items: HistoryOrderItem[];
}

export interface HistorySession {
  id: number;
  /** Null for takeaway / room_service sessions */
  tableNumber: string | null;
  sessionType: "dine_in" | "takeaway" | "room_service";
  hotelStaySessionId?: number | null;
  hotelRoomId?: number | null;
  roomNumber?: string | null;
  floorName?: string | null;
  status: "active" | "awaiting_payment" | "awaiting_verification" | "paid" | "closed";
  orderCount: number;
  itemCount: number;
  totalAmount: number;
  customerName: string | null;
  customerPhone: string | null;
  sessionOpenedAt: string;
  sessionClosedAt: string | null;
  hotelSettlement?: HistoryHotelSettlement | null;
  bill: HistorySessionBill | null;
}

export interface HistorySessionDetail extends HistorySession {
  orders: HistoryOrder[];
}

export interface HistoryRevenue {
  today: number;
  thisWeek: number;
  thisMonth: number;
}

export interface HistoryPage {
  sessions: HistorySession[];
  total: number;
  page: number;
  totalPages: number;
}

export interface ActiveWaiter {
  id: number;
  name: string;
  role: "waiter";
  isActive: boolean;
}

export interface SessionSummary {
  id: number;
  /** Null for takeaway sessions */
  tableNumber: string | null;
  sessionType: "dine_in" | "takeaway" | "room_service";
  /** Normalized phone used to group takeaway orders (e.g. "919876543210") */
  customerPhone: string | null;
  status: "active" | "awaiting_payment" | "awaiting_verification" | "paid" | "closed";
  hotelStaySessionId?: number | null;
  hotelRoomId?: number | null;
  hotelFloorId?: number | null;
  roomNumber?: string | null;
  floorName?: string | null;
  isPaidSession?: boolean;
  assignedWaiterId?: number | null;
  assignedWaiterName?: string | null;
  isWaiterInactive?: boolean;
  orderCount: number;
  itemCount: number;
  totalAmount: number;
  createdAt: string;
  updatedAt: string;
  orders: Order[];
  bill: SessionBill | null;
}

export interface Order {
  id: number;
  restaurantId: number;
  sessionId: number | null;
  tableId: number | null;
  tableNumber: string | null;
  orderMode?: "dine_in" | "takeaway" | "room_service";
  hotelStaySessionId?: number | null;
  hotelRoomId?: number | null;
  hotelFloorId?: number | null;
  roomNumber?: string | null;
  floorName?: string | null;
  assignedWaiterId?: number | null;
  assignedWaiterName?: string | null;
  assignmentSource?: "inherited" | "manual_override" | null;
  isWaiterInactive?: boolean;
  customerName: string;
  customerPhone: string;
  status: "ordered" | "pending_payment" | "awaiting_confirmation" | "pending" | "confirmed" | "preparing" | "ready" | "completed" | "cancelled" | "payment_failed";
  subtotal: number;
  tax: number;
  total: number;
  paymentStatus: "unpaid" | "paid" | "manual_review" | "awaiting_verification";
  paymentMethod: string | null;
  notes: string | null;
  paymentScreenshotUrl: string | null;  // null in list responses — only present in individual order fetch
  hasScreenshot?: boolean;
  paymentOcrData: string | null;
  paymentVerificationStatus: string | null;
  verificationMethod: string | null;
  verifiedBy: number | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
  items: OrderItem[];
}

export interface DashboardStats {
  restaurantName: string | null;
  businessType?: "restaurant" | "hotel";
  hotelOrderHandlingMode?: "combined" | "separate";
  todayOrders: number;
  todayRevenue: number;
  activeOrders: number;
  pendingOrders: number;
  totalMenuItems: number;
  totalTables: number;
  subscriptionStatus: "active" | "exhausted" | "suspended" | "expired";
  customerLimit: number;
  customersUsed: number;
  subscriptionExpiresAt: string | null;
  subscriptionStartedAt: string | null;
  planId: number | null;
  hasPendingUpi: boolean;
  upiVerified: boolean;
  verifiedAt: string | null;
}

export interface RestaurantWithOwner extends Restaurant {
  ownerName: string | null;
  ownerEmail: string | null;
  ownerPhone: string | null;
  ownerTempPassword: string | null;
  totalOrders: number;
  totalRevenue: number;
  planName: string | null;
  subscriptionExpiresAt: string | null;
  qrStandsCount?: number;
  hardwareOrderId?: number | null;
  hardwareQuantity?: number;
  hardwareUnitPrice?: number;
  hardwareTotalAmount?: number;
  hardwareCollectionStatus?: string;
  hardwareCollectedAt?: string | null;
  hardwarePartnerId?: number | null;
  hardwarePartnerName?: string | null;
}

export interface AdminStats {
  totalRestaurants: number;
  activeRestaurants: number;
  suspendedRestaurants: number;
  totalOrders: number;
  totalRevenue: number;
  totalCustomers: number;
  subscriptionRevenue: number;
  exhaustedRestaurants: number;
}

export interface AdminCustomer {
  customerPhone: string;
  customerName: string;
  totalOrders: number;
  totalSpent: number;
  lastOrderAt: string;
  restaurants: string[];
  state: string | null;
  district: string | null;
  city: string | null;
}

// ── Payment Screenshot Inbox (migration 0028) ─────────────────────────────────

export interface ScreenshotInboxEntry {
  id: number;
  restaurantId: number;
  receivedAt: string;
  senderJid: string | null;
  senderPhone: string | null;
  source: string;
  matchStatus: "matched" | "unmatched" | "ambiguous";
  matchedSessionId: number | null;
  matchedBillId: number | null;
  matchingStrategy: string | null;
  isDuplicate: boolean;
  /** True when screenshot_data is still present (not yet purged by retention policy) */
  hasScreenshot: boolean;
  archivedAt: string | null;
  attachedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScreenshotInboxPage {
  entries: ScreenshotInboxEntry[];
  total: number;
  page: number;
  totalPages: number;
}

// ── Partner Channel Types ───────────────────────────────────────────────────

export interface PartnerPayoutDetails {
  upiId?: string | null;
  accountName?: string | null;
  accountNumber?: string | null;
  ifsc?: string | null;
  bankName?: string | null;
  updatedAt?: string | null;
}

export interface PartnerProfile {
  id: number;
  userId: number;
  name: string;
  email: string;
  phone: string;
  state?: string | null;
  city?: string | null;
  referralCode: string | null;
  commissionPercentage: number;
  status: "pending" | "active" | "suspended" | "rejected";
  payoutDetails: PartnerPayoutDetails | null;
  createdAt: string;
  updatedAt: string;
  tempPassword?: string | null;
  loginPassword?: string | null;
}

export interface PartnerMetrics {
  totalRestaurants: number;
  activeRestaurants: number;
  totalEarned: number;
  pendingPayout: number;
  approvedPayout: number;
  paidPayout: number;
}

export interface PartnerRestaurantItem {
  id: number;
  name: string;
  slug: string;
  phone: string;
  email: string;
  city: string;
  address?: string | null;
  cuisineType?: string | null;
  subscriptionStatus: string;
  customerLimit?: number;
  customersUsed?: number;
  isActive: boolean;
  planId?: number | null;
  planName?: string | null;
  createdAt: string;
}

export interface PartnerCommissionItem {
  id: number;
  partnerId: number;
  restaurantId: number;
  restaurantName?: string | null;
  restaurantCity?: string | null;
  subscriptionTransactionId: number;
  transactionAmount: number;
  commissionRate: number;
  commissionAmount: number;
  currency: string;
  status: "pending" | "approved" | "paid" | "cancelled";
  payoutReference: string | null;
  paidAt: string | null;
  notes: string | null;
  createdAt: string;
}

export interface PartnerDashboardData {
  partner: PartnerProfile;
  metrics: PartnerMetrics;
  recentRestaurants: PartnerRestaurantItem[];
  recentCommissions: PartnerCommissionItem[];
  isUnderReview?: boolean;
}

// ── Hotel Support Types ───────────────────────────────────────────────────────

export interface HotelFloor {
  id: number;
  name: string;
  floorNumber: number;
  isActive: boolean;
  roomCount: number;
  createdAt: string;
}

export interface HotelStaySummary {
  staySessionId: number;
  roomServiceOrdersCount: number;
  roomServiceTotal: number;
  roomServicePaidTotal: number;
  roomServiceUnpaidTotal: number;
  tableDineInOrdersCount: number;
  tableDineInTotal: number;
  tableDineInPaidTotal: number;
  tableDineInUnpaidTotal: number;
  combinedTotal: number;
  paidTotal: number;
  pendingTotal: number;
  unsettledOrdersCount: number;
  openFoodSessionsCount: number;
  canCheckoutCleanly: boolean;
}

export interface HotelStayInvitationMeta {
  id: number;
  status: "pending" | "sent" | "consumed" | "revoked" | "expired";
  deliveryChannel: "whatsapp_share" | "whatsapp_bridge" | "bitebend_messaging";
  expiresAt: string;
  consumedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface HotelStayRecord {
  id: number;
  roomId: number;
  floorId: number;
  roomNumber: string;
  floorName: string;
  guestName: string | null;
  customerPhone: string;
  customerPhoneMasked?: string;
  roomPhoneLock: boolean;
  status: "active" | "checked_out";
  pinStatus?: string;
  pinVersion?: number;
  messagingLinked?: boolean;
  pinSetAt?: string | null;
  pinLinkedAt?: string | null;
  pinResetRequestedAt?: string | null;
  pinResetCompletedAt?: string | null;
  lastPinActionAt?: string | null;
  latestActivationInvite?: HotelStayInvitationMeta | null;
  latestResetInvite?: HotelStayInvitationMeta | null;
  notes: string | null;
  checkedInAt: string;
  checkedOutAt: string | null;
  summary: HotelStaySummary | null;
}

export interface HotelActiveSessionsSummaryCounts {
  totalActive: number;
  pinLinkedCount: number;
  invitationPendingCount: number;
  resetPendingCount: number;
  unsettledStaysCount: number;
}

export interface HotelActiveSessionsResponse {
  items: HotelStayRecord[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
  summaryCounts?: HotelActiveSessionsSummaryCounts;
}

export interface HotelActivationInviteResponse {
  ok: true;
  inviteId: number;
  stayId: number;
  roomNumber: string;
  floorName: string;
  guestName: string | null;
  maskedPhone: string;
  inviteUrl: string;
  whatsappMessage: string;
  whatsappShareUrl: string;
  deliveredViaBridge: boolean;
  deliveryChannel: "whatsapp_bridge" | "whatsapp_share";
  pinStatus: string;
  expiresAt: string;
}

export interface HotelPinResetDispatchResponse {
  ok: true;
  inviteId: number;
  stayId: number;
  deliveryChannel: "bitebend_messaging";
  pinStatus: "reset_link_sent";
  conversationId: string | null;
  expiresAt: string;
}

export interface HotelPinStatusResponse {
  stayId: number;
  roomNumber: string;
  floorName: string;
  stayStatus: "active" | "checked_out";
  pinStatus: string;
  pinVersion: number;
  messagingLinked: boolean;
  pinSetAt: string | null;
  pinLinkedAt: string | null;
  pinResetRequestedAt: string | null;
  pinResetCompletedAt: string | null;
  lastPinActionAt: string | null;
  invitations: Array<HotelStayInvitationMeta & { invitationType: "activation" | "reset" }>;
}

export interface HotelRoom {
  id: number;
  floorId: number;
  floorName: string | null;
  roomNumber: string;
  roomType: string | null;
  isActive: boolean;
  isOccupied: boolean;
  activeStay: {
    id: number;
    guestName: string | null;
    customerPhone: string;
    roomPhoneLock: boolean;
    status: "active" | "checked_out";
    checkedInAt: string;
    summary: HotelStaySummary | null;
  } | null;
  createdAt: string;
}

export interface HotelOverviewResponse {
  businessType: "restaurant" | "hotel";
  hotelOrderHandlingMode: "combined" | "separate";
  commonQrUrl: string;
  floors: HotelFloor[];
  rooms: HotelRoom[];
  activeStays: HotelStayRecord[];
  checkedOutStays: HotelStayRecord[];
}

export interface HotelStayDetailOrder {
  id: number;
  orderMode: "room_service" | "dine_in" | "takeaway";
  sessionId: number | null;
  tableNumber: string | null;
  roomNumber: string | null;
  floorName: string | null;
  status: string;
  paymentStatus: string;
  paymentMethod: string | null;
  subtotal: number;
  tax: number;
  total: number;
  createdAt: string;
  items: Array<{
    id: number;
    name: string;
    quantity: number;
    unitPrice: number;
    isVeg: boolean | null;
  }>;
}

export interface HotelStayActivityLog {
  id: number;
  action: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface HotelStayDetailResponse {
  stay: Omit<HotelStayRecord, "summary">;
  summary: HotelStaySummary | null;
  orders: HotelStayDetailOrder[];
  paidOrders: HotelStayDetailOrder[];
  pendingOrders: HotelStayDetailOrder[];
  linkedSessions: Array<{
    id: number;
    sessionType: "dine_in" | "takeaway" | "room_service";
    tableNumber: string | null;
    roomNumber: string | null;
    floorName: string | null;
    status: string;
    createdAt: string;
  }>;
  logs: HotelStayActivityLog[];
}

export interface HotelRevenueAnalytics {
  dateRange: string;
  from: string | null;
  to: string | null;
  roomServiceRevenue: number;
  roomServicePaidRevenue: number;
  roomServicePendingRevenue: number;
  roomServiceOrderCount: number;
  roomServiceSessionCount: number;
  tableDineInRevenue: number;
  tableDineInPaidRevenue: number;
  tableDineInPendingRevenue: number;
  tableDineInOrderCount: number;
  tableDineInSessionCount: number;
  stayLinkedDineInRevenue: number;
  walkInDineInRevenue: number;
  stayLinkedDineInPendingRevenue?: number;
  walkInDineInPendingRevenue?: number;
  takeawayRevenue: number;
  takeawayPaidRevenue?: number;
  takeawayPendingRevenue?: number;
  takeawayOrderCount: number;
  takeawaySessionCount: number;
  combinedHotelRevenue: number;
  combinedStayRevenue: number;
  combinedStayPendingRevenue?: number;
  totalPendingRevenue?: number;
  totalPropertyRevenue: number;
  consolidatedSettlementsCount?: number;
  consolidatedSettlementsPaidAmount?: number;
  consolidatedSettlementsPreviouslyPaidAmount?: number;
  activeStaysCount: number;
  checkedOutStaysCount: number;
  totalRoomsCount: number;
}

export interface StayCheckoutBillSummary {
  billId: number;
  sessionId: number;
  sessionType: "room_service" | "dine_in";
  tableNumber: string | null;
  roomNumber: string | null;
  billNumber: string;
  subtotal: number;
  tax: number;
  total: number;
  status: string;
  createdAt: string;
  verifiedAt: string | null;
}

export interface StayCheckoutOrderDto {
  id: number;
  sessionId: number | null;
  status: string;
  paymentStatus: string;
  paymentMethod: string | null;
  subtotal: number;
  tax: number;
  total: number;
  tableNumber: string | null;
  roomNumber: string | null;
  createdAt: string;
  items: Array<{
    id: number;
    name: string;
    quantity: number;
    unitPrice: number;
    isVeg: boolean;
  }>;
}

export interface StayCheckoutCategorySection {
  category: "room_service" | "dine_in";
  label: string;
  ordersCount: number;
  payableOrdersCount: number;
  incompleteOrdersCount: number;
  subtotal: number;
  tax: number;
  total: number;
  paidAmount: number;
  outstandingAmount: number;
  orders: StayCheckoutOrderDto[];
}

export interface StayCheckoutSessionDetail {
  sessionId: number;
  sessionType: "room_service" | "dine_in";
  status: string;
  tableNumber: string | null;
  roomNumber: string | null;
  floorName: string | null;
  customerPhone: string | null;
  createdAt: string;
  updatedAt: string;
  payableOrdersCount: number;
  incompleteOrdersCount: number;
  allOrdersCompleted: boolean;
  allOrdersManuallyPaid: boolean;
  payableSubtotal: number;
  payableTax: number;
  payableTotal: number;
  bill: StayCheckoutBillSummary | null;
  outstandingAmount: number;
  isAlreadyPaid: boolean;
  needsBillGeneration: boolean;
  isBlockingCheckout: boolean;
  blockingReason: "INCOMPLETE_ORDERS" | null;
  orders: StayCheckoutOrderDto[];
}

export interface HotelCheckoutSettlementItemDto {
  id: number;
  checkoutSettlementId: number;
  sessionId: number;
  billId: number | null;
  orderId: number | null;
  sessionType: "room_service" | "dine_in";
  orderMode: "room_service" | "dine_in" | null;
  billNumber: string | null;
  orderSubtotal: number;
  orderTax: number;
  orderTotal: number;
  originalPaymentStatus: string | null;
  originalBillTotal: number;
  settledAmount: number;
  settlementStatus: string;
  createdAt: string;
}

export interface HotelCheckoutSettlementDto {
  id: number;
  staySessionId: number;
  idempotencyKey: string;
  finalBillNumber: string | null;
  status: string;
  paymentMethod: string | null;
  subtotalAmount: number;
  taxAmount: number;
  totalPayableAmount: number;
  roomServiceTotal: number;
  roomServicePaidAmount: number;
  dineInTotal: number;
  dineInPaidAmount: number;
  roomServiceBillsTotal: number;
  dineInBillsTotal: number;
  settledAmount: number;
  previouslyPaidAmount: number;
  paymentReference: string | null;
  notes: string | null;
  settledBy: number | null;
  settledAt: string | null;
  verifiedBy: number | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
  items: HotelCheckoutSettlementItemDto[];
}

export interface StayCheckoutSummaryResponse {
  stay: {
    id: number;
    roomId: number;
    floorId: number;
    roomNumber: string;
    floorName: string;
    guestName: string | null;
    customerPhone: string;
    roomPhoneLock: boolean;
    status: "active" | "checked_out";
    notes: string | null;
    checkedInAt: string;
    checkedOutAt: string | null;
  };
  finalBillNumber: string | null;
  roomServiceSection: StayCheckoutCategorySection;
  dineInSection: StayCheckoutCategorySection;
  roomServiceSessions: StayCheckoutSessionDetail[];
  dineInSessions: StayCheckoutSessionDetail[];
  outstandingBills: StayCheckoutBillSummary[];
  alreadyPaidBills: StayCheckoutBillSummary[];
  unbilledCompletedSessions: Array<{
    sessionId: number;
    sessionType: "room_service" | "dine_in";
    tableNumber: string | null;
    payableOrdersCount: number;
    subtotal: number;
    tax: number;
    total: number;
  }>;
  incompleteSessions: Array<{
    sessionId: number;
    sessionType: "room_service" | "dine_in";
    tableNumber: string | null;
    incompleteOrdersCount: number;
  }>;
  incompleteOrders: Array<{
    id: number;
    sessionId: number | null;
    orderMode: "room_service" | "dine_in";
    tableNumber: string | null;
    status: string;
    total: number;
  }>;
  emptyCancelledSessionsCount: number;
  combinedSubtotal: number;
  combinedTax: number;
  totalPayableAmount: number;
  roomServiceOutstandingTotal: number;
  dineInOutstandingTotal: number;
  totalOutstandingAmount: number;
  roomServiceAlreadyPaidTotal: number;
  dineInAlreadyPaidTotal: number;
  totalAlreadyPaidAmount: number;
  canConfirmCheckout: boolean;
  settlements: HotelCheckoutSettlementDto[];
}

export interface ConfirmHotelCheckoutResponse {
  ok: true;
  checkedOut: boolean;
  idempotentReplay: boolean;
  finalBillNumber: string | null;
  settlement: HotelCheckoutSettlementDto;
  stay: StayCheckoutSummaryResponse["stay"];
  settledBillIds: number[];
  settledOrderIds: number[];
}

export interface OwnerPhoneSearchOrder {
  id: number;
  sessionId: number | null;
  tableId: number | null;
  tableNumber: string | null;
  customerName: string;
  customerPhoneMasked: string;
  customerPhone: string | null;
  status: string;
  subtotal: number;
  tax: number;
  total: number;
  paymentStatus: string;
  paymentMethod: string | null;
  paymentVerificationStatus: string | null;
  verificationMethod: string | null;
  notes: string | null;
  hasScreenshot: boolean;
  orderMode: "dine_in" | "takeaway" | "room_service";
  hotelStaySessionId: number | null;
  hotelRoomId: number | null;
  hotelFloorId: number | null;
  roomNumber: string | null;
  floorName: string | null;
  stayStatus: string | null;
  stayGuestName: string | null;
  paidAt: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
  items: Array<{
    id: number;
    name: string;
    quantity: number;
    unitPrice: number;
    isVeg: boolean;
    notes: string | null;
  }>;
  sessionBill: {
    id: number;
    billNumber: string;
    status: string;
    subtotal: number;
    tax: number;
    total: number;
    verifiedAt: string | null;
  } | null;
}

export interface OwnerPhoneSearchResponse {
  orders: OwnerPhoneSearchOrder[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  queryDigits: string;
  summary: {
    totalOrders: number;
    paidOrders: number;
    unpaidOrders: number;
    totalRevenue: number;
  };
}

export type AmenityRequestStatus = "pending" | "processing" | "delivered" | "cancelled";

export interface HotelComplimentaryAmenity {
  id: number;
  restaurantId: number;
  name: string;
  description: string | null;
  imageUrl: string | null;
  maxQuantity: number;
  isActive: boolean;
  displayOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface HotelAmenityRequest {
  id: number;
  restaurantId: number;
  hotelStaySessionId: number;
  roomId: number;
  floorId: number;
  roomNumber: string;
  floorName: string;
  customerName: string;
  customerPhone: string;
  amenityId: number;
  amenityName: string;
  quantity: number;
  status: AmenityRequestStatus;
  notes: string | null;
  handledByStaffId: number | null;
  handledByStaffName: string | null;
  handledByUserId: number | null;
  requestedAt: string;
  updatedAt: string;
}

export interface WaiterAmenityRequest {
  id: number;
  roomId: number;
  floorId: number;
  roomNumber: string;
  floorName: string;
  customerName: string;
  amenityId: number;
  amenityName: string;
  quantity: number;
  status: AmenityRequestStatus;
  notes: string | null;
  handledByStaffId: number | null;
  requestedAt: string;
  updatedAt: string;
}
