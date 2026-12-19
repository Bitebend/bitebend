import type { ChatApiTransport } from "../crypto/e2eeClient";

export interface BootstrapResponse {
  state:
    | "AUTHENTICATED"
    | "AUTHENTICATED_WITH_PENDING_HANDOFF"
    | "HANDOFF_READY"
    | "DRAFT_PENDING"
    | "NO_HANDOFF"
    | "COOKIE_COLLISION";
  pendingHandoffDetected?: boolean;
  account?: {
    id: string;
    username: string;
    displayName: string;
    matrixUserId: string;
  };
  currentDevice?: {
    id: string;
    matrixDeviceId: string;
  };
  draft?: {
    id: string;
    restaurantId: number;
    maskedName: string;
    maskedPhone: string;
    expiresAt: string;
  };
  error?: string;
}

export interface HotelStayThreadMeta {
  restaurantId: number;
  staySessionId: number;
  roomId: number;
  roomNumber: string;
  floorName: string | null;
  hotelName: string;
  hotelSlug: string | null;
  pinStatus: string;
  pinVersion: number;
  stayStatus: string;
}

export interface HotelInvitePreview {
  valid: boolean;
  status?: number;
  code?: string;
  error?: string;
  hotelName?: string;
  roomNumber?: string;
  floorName?: string | null;
  guestName?: string;
  expiresAt?: string;
  pinStatus?: string;
  alreadyLinkedToCaller?: boolean;
}

export interface HotelResetPreview {
  valid: boolean;
  status?: number;
  code?: string;
  error?: string;
  hotelName?: string;
  roomNumber?: string;
  floorName?: string | null;
  expiresAt?: string;
  staySessionId?: number;
  restaurantId?: number;
}

export interface ConversationItem {
  id: string;
  kind: "direct" | "group" | "system_readonly" | "hotel_stay_official";
  title: string | null;
  keyEpoch: number;
  nextSeq: number;
  lastReadSeq: number;
  unreadCount: number;
  myRole: string;
  members: Array<{
    accountId: string;
    matrixUserId: string;
    username: string;
    displayName: string;
    role: string;
  }>;
  hotelStay?: HotelStayThreadMeta | null;
  lastMessage: {
    id: string;
    senderAccountId: string;
    senderMatrixUserId: string;
    serverSeq: number;
    eventType?: string;
    keyEpoch: number;
    payloadJson: Record<string, unknown>;
    createdAt: string;
  } | null;
  createdAt: string;
}

export interface ServerMessageItem {
  id: string;
  conversationId: string;
  senderAccountId: string;
  senderDeviceId: string;
  senderMatrixUserId: string;
  senderMatrixDeviceId: string | null;
  clientMsgId: string;
  serverSeq: number;
  eventType: string;
  keyEpoch: number;
  payloadJson: Record<string, unknown>;
  attachmentIdsJson: string[];
  createdAt: string;
}

export interface LinkedDeviceItem {
  id: string;
  deviceLabel: string;
  matrixDeviceId: string;
  identityKeyEd25519: string;
  status: "active" | "revoked" | "pending_link";
  isCurrent: boolean;
  lastSeenAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

const CHAT_API_BASE = (
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_CHAT_API_URL ?? ""
).replace(/\/+$/, "");

function apiUrl(path: string): string {
  return CHAT_API_BASE ? `${CHAT_API_BASE}${path}` : path;
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(url), {
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const isJson = contentType.includes("application/json");
  const data = isJson
    ? ((await res.json().catch(() => ({}))) as { error?: string; code?: string })
    : {};
  if (!res.ok) {
    const isUpstreamProxyError = !isJson && res.status >= 400;
    const message =
      data.error ||
      (isUpstreamProxyError
        ? `Unable to reach Bitebend Chat service (HTTP ${res.status}). Please try again shortly.`
        : `Request failed (${res.status})`);
    const code = data.code || (isUpstreamProxyError ? "UPSTREAM_PROXY_ERROR" : undefined);
    throw Object.assign(new Error(message), {
      status: res.status,
      code,
    });
  }
  return data as T;
}

export const chatApi = {
  bootstrap: () => jsonFetch<BootstrapResponse>("/api/chat/session/bootstrap"),
  exchangeHandoff: () => jsonFetch<BootstrapResponse>("/api/chat/handoff/exchange", { method: "POST" }),
  dismissPendingHandoff: () => jsonFetch<{ ok: boolean }>("/api/chat/handoff/pending", { method: "DELETE" }),
  checkUsername: (username: string) =>
    jsonFetch<{ available: boolean; valid: boolean; normalized?: string; error?: string }>(
      `/api/chat/username/check?username=${encodeURIComponent(username)}`,
    ),
  register: (body: {
    proposedAccountId: string;
    displayName: string;
    mobileNumber: string;
    device: {
      deviceLabel: string;
      matrixDeviceId: string;
      deviceKeysJson: Record<string, unknown>;
      oneTimeKeys: Record<string, unknown>;
      fallbackKey?: Record<string, unknown>;
    };
  }) => jsonFetch<{ account: NonNullable<BootstrapResponse["account"]>; device: NonNullable<BootstrapResponse["currentDevice"]> }>("/api/chat/register", {
    method: "POST",
    body: JSON.stringify(body),
  }),
  activateFromDraft: (body: {
    proposedAccountId: string;
    displayName?: string;
    device: {
      deviceLabel: string;
      matrixDeviceId: string;
      deviceKeysJson: Record<string, unknown>;
      oneTimeKeys: Record<string, unknown>;
      fallbackKey?: Record<string, unknown>;
    };
  }) => jsonFetch<{ account: NonNullable<BootstrapResponse["account"]>; device: NonNullable<BootstrapResponse["currentDevice"]> }>("/api/chat/activate-from-draft", {
    method: "POST",
    body: JSON.stringify(body),
  }),
  loginChallenge: (body: {
    mobileNumber: string;
    knownDevices: Array<{ accountId: string; matrixDeviceId: string }>;
  }) =>
    jsonFetch<
      | {
          status: "CHALLENGE_ISSUED";
          challengeId: string;
          accountId: string;
          matrixDeviceId: string;
          nonce: string;
        }
      | {
          status: "LINK_REQUIRED";
          message: string;
        }
    >("/api/chat/login/challenge", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  loginVerify: (body: {
    challengeId: string;
    accountId: string;
    matrixDeviceId: string;
    signatureEnvelopeJson: string;
  }) =>
    jsonFetch<{
      account: NonNullable<BootstrapResponse["account"]>;
      device: NonNullable<BootstrapResponse["currentDevice"]>;
    }>("/api/chat/login/verify", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  logout: () => jsonFetch<{ ok: boolean }>("/api/chat/logout", { method: "POST" }),
  logoutAll: () => jsonFetch<{ ok: boolean }>("/api/chat/logout-all", { method: "POST" }),
  lookupUser: (username: string) =>
    jsonFetch<{ user: { accountId: string; username: string; displayName: string; matrixUserId: string } }>(
      `/api/chat/users/lookup?username=${encodeURIComponent(username)}`,
    ),
  searchUsers: (q: string) =>
    jsonFetch<{ users: Array<{ accountId: string; username: string; displayName: string; matrixUserId: string }> }>(
      `/api/chat/users/lookup?q=${encodeURIComponent(q)}`,
    ),

  conversations: () => jsonFetch<{ conversations: ConversationItem[] }>("/api/chat/conversations"),
  createDirect: (targetUsername: string) =>
    jsonFetch<{ conversationId: string; existing: boolean }>("/api/chat/conversations", {
      method: "POST",
      body: JSON.stringify({ kind: "direct", targetUsername }),
    }),
  createGroup: (title: string, memberUsernames: string[]) =>
    jsonFetch<{ conversationId: string }>("/api/chat/conversations", {
      method: "POST",
      body: JSON.stringify({ kind: "group", title, memberUsernames }),
    }),
  addGroupMember: (conversationId: string, username: string) =>
    jsonFetch<{ ok: boolean }>(`/api/chat/conversations/${conversationId}/members`, {
      method: "POST",
      body: JSON.stringify({ username }),
    }),
  removeGroupMember: (conversationId: string, accountId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/chat/conversations/${conversationId}/members/${accountId}`, {
      method: "DELETE",
    }),
  fetchMessages: (conversationId: string, afterSeq = 0) =>
    jsonFetch<{ messages: ServerMessageItem[] }>(
      `/api/chat/conversations/${conversationId}/messages?afterSeq=${afterSeq}`,
    ),
  sendMessage: (
    conversationId: string,
    body: {
      clientMsgId: string;
      eventType: "m.room.encrypted";
      keyEpoch: number;
      payload: Record<string, unknown>;
      attachmentIds: string[];
    },
  ) =>
    jsonFetch<{ duplicate: boolean; message: ServerMessageItem }>(
      `/api/chat/conversations/${conversationId}/messages`,
      { method: "POST", body: JSON.stringify(body) },
    ),
  ackRead: (conversationId: string, lastReadSeq: number) =>
    jsonFetch<{ ok: boolean }>(`/api/chat/conversations/${conversationId}/ack`, {
      method: "POST",
      body: JSON.stringify({ lastReadSeq }),
    }),

  uploadEncryptedAttachment: async (
    conversationId: string,
    encryptedBytes: Uint8Array,
    ciphertextSha256: string,
  ): Promise<{ attachmentId: string; byteSize: number; ciphertextSha256: string }> => {
    const ab = new ArrayBuffer(encryptedBytes.byteLength);
    new Uint8Array(ab).set(encryptedBytes);
    const res = await fetch(apiUrl("/api/chat/attachments"), {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-conversation-id": conversationId,
        "x-ciphertext-sha256": ciphertextSha256,
      },
      body: ab,
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) throw new Error(data.error || "Encrypted attachment upload failed");
    return data as { attachmentId: string; byteSize: number; ciphertextSha256: string };
  },
  downloadEncryptedAttachment: async (attachmentId: string): Promise<Uint8Array> => {
    const res = await fetch(apiUrl(`/api/chat/attachments/${attachmentId}`), { credentials: "include" });
    if (!res.ok) throw new Error("Failed to download encrypted attachment");
    return new Uint8Array(await res.arrayBuffer());
  },

  devices: () => jsonFetch<{ devices: LinkedDeviceItem[] }>("/api/chat/devices"),
  revokeDevice: (deviceId: string) => jsonFetch<{ ok: boolean }>(`/api/chat/devices/${deviceId}`, { method: "DELETE" }),

  createLinkIntent: (body: { deviceLabel: string; matrixDeviceId: string; device2EciesPub: string }) =>
    jsonFetch<{
      linkId: string;
      qrPayload: string;
      shortCode: string;
      shortCodeExpiresAt: string;
      expiresAt: string;
    }>("/api/chat/devices/link-intent", { method: "POST", body: JSON.stringify(body) }),
  lookupLinkRequest: (body: { qrPayload?: string; shortCode?: string }) =>
    jsonFetch<{
      linkId: string;
      deviceLabel: string;
      matrixDeviceId: string;
      device2EciesPub: string;
      accountId: string;
      matrixUserId: string;
      username: string;
      displayName: string;
    }>("/api/chat/devices/link-lookup", { method: "POST", body: JSON.stringify(body) }),
  respondToLinkRequest: (body: { linkId: string; device1EciesOutMsg: string }) =>
    jsonFetch<{ ok: boolean; linkId: string }>("/api/chat/devices/link-respond", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  pollLinkChallenge: (linkId: string) =>
    jsonFetch<{
      status: string;
      accountId?: string;
      matrixUserId?: string;
      username?: string;
      displayName?: string;
      device1EciesOutMsg?: string;
    }>(`/api/chat/devices/link-challenge/${linkId}`),
  submitLinkKeys: (
    linkId: string,
    body: {
      deviceKeysJson: Record<string, unknown>;
      oneTimeKeys: Record<string, unknown>;
      fallbackKey?: Record<string, unknown>;
      device2KeyProofCiphertext: string;
    },
  ) =>
    jsonFetch<{ ok: boolean; status: string }>(`/api/chat/devices/link-submit-keys/${linkId}`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getPendingLinkApproval: (linkId: string) =>
    jsonFetch<{
      linkId: string;
      status: string;
      deviceLabel: string;
      matrixDeviceId: string;
      device2Ed25519: string;
      device2KeyProofCiphertext: string | null;
    }>(`/api/chat/devices/link-pending/${linkId}`),
  approveLinkRequest: (body: { linkId: string; device1EndorsementSig: string }) =>
    jsonFetch<{ ok: boolean }>("/api/chat/devices/link-approve", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  pollLinkStatus: (linkId: string) =>
    jsonFetch<{
      status: string;
      approved: boolean;
      account?: NonNullable<BootstrapResponse["account"]>;
      device?: { id: string; matrixDeviceId: string; deviceLabel: string };
    }>(`/api/chat/devices/link-status/${linkId}`),
  ackLinkStatus: (linkId: string) =>
    jsonFetch<{ ok: boolean; status: string }>(`/api/chat/devices/link-ack/${linkId}`, {
      method: "POST",
    }),

  cryptoTransport: {
    uploadKeys: (body) => jsonFetch("/api/chat/keys/upload", { method: "POST", body: JSON.stringify(body) }),
    queryKeys: (body) => jsonFetch("/api/chat/keys/query", { method: "POST", body: JSON.stringify(body) }),
    claimKeys: (body) => jsonFetch("/api/chat/keys/claim", { method: "POST", body: JSON.stringify(body) }),
    sendToDevice: (eventType, txnId, body) =>
      jsonFetch(`/api/chat/sendToDevice/${encodeURIComponent(eventType)}/${encodeURIComponent(txnId)}`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
    sync: (since) => jsonFetch(`/api/chat/sync${since ? `?since=${encodeURIComponent(since)}` : ""}`),
  } satisfies ChatApiTransport,

  getHotelInvitePreview: (token: string) =>
    jsonFetch<HotelInvitePreview>(
      `/api/chat/hotel/invites/preview?token=${encodeURIComponent(token)}`,
    ),
  claimAndActivateHotelPin: (body: { token: string; pin: string; confirmPin: string }) =>
    jsonFetch<{ ok: boolean; conversationId: string; stay: HotelStayThreadMeta }>(
      "/api/chat/hotel/invites/claim-and-activate",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  getHotelResetPreview: (token: string) =>
    jsonFetch<HotelResetPreview>(
      `/api/chat/hotel/resets/preview?token=${encodeURIComponent(token)}`,
    ),
  completeHotelPinReset: (body: { token: string; pin: string; confirmPin: string }) =>
    jsonFetch<{ ok: boolean; conversationId: string; stay: HotelStayThreadMeta }>(
      "/api/chat/hotel/resets/complete",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  changeHotelPin: (
    stayId: number,
    body: { restaurantId: number; currentPin: string; newPin: string; confirmPin: string },
  ) =>
    jsonFetch<{ ok: boolean; conversationId: string; stay: HotelStayThreadMeta }>(
      `/api/chat/hotel/stays/${stayId}/pin/change`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
};
