import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Send,
  Paperclip,
  Users,
  Plus,
  Search,
  Laptop,
  LogOut,
  Lock,
  ArrowLeft,
  Loader2,
  CheckCheck,
  AlertTriangle,
  UserPlus,
  UserMinus,
  ShieldAlert,
  ShieldCheck,
  Clock,
  X,
  Copy,
  Check,
  Trash2,
  Building2,
  KeyRound,
} from "lucide-react";
import { ChatCryptoSession, type DecryptedMessageContent } from "../crypto/e2eeClient";
import {
  getOtpDisplayState,
  SYSTEM_SECURITY_EVENT_TYPE,
  verifySecurityOtpMessage,
  type SecurityOtpVerificationResult,
} from "../crypto/securityOtpVerifier";
import {
  encryptAttachmentBytes,
  MAX_ATTACHMENT_BYTES,
  prepareFileForEncryption,
} from "../crypto/attachments";
import { broadcastTabSync, subscribeTabSync } from "../crypto/lock";
import { getStorageHealthSnapshot } from "../crypto/storageHealth";
import {
  chatApi,
  type BootstrapResponse,
  type ConversationItem,
  type HotelInvitePreview,
  type HotelResetPreview,
  type ServerMessageItem,
} from "../lib/api";
import type { PendingHotelAction } from "../App";
import { AttachmentMessageBubble } from "./AttachmentMessageBubble";
import { DeviceManagerModal } from "./DeviceManagerModal";

const HOTEL_PIN_EVENT_TYPE = "bb.hotel.pin_event";

function formatHotelPinBadge(pinStatus?: string | null, stayStatus?: string | null): {
  label: string;
  tone: string;
} {
  if (stayStatus === "checked_out" || pinStatus === "expired") {
    return { label: "Expired · Checked Out", tone: "bg-[#f1f5f9] text-[#475569] border-[#cbd5e1]" };
  }
  switch (pinStatus) {
    case "linked":
      return { label: "PIN Active", tone: "bg-[#ecfdf5] text-[#047857] border-[#a7f3d0]" };
    case "reset_requested":
      return { label: "Reset Requested", tone: "bg-[#fff7ed] text-[#c2410c] border-[#fed7aa]" };
    case "reset_link_sent":
    case "reset_pending":
      return { label: "Reset Link Ready", tone: "bg-[#eff6ff] text-[#1d4ed8] border-[#bfdbfe]" };
    case "revoked":
      return { label: "PIN Revoked", tone: "bg-[#fef2f2] text-[#b91c1c] border-[#fecaca]" };
    default:
      return { label: "Official Hotel", tone: "bg-[#ecfdf5] text-[#047857] border-[#a7f3d0]" };
  }
}

interface Props {
  account: NonNullable<BootstrapResponse["account"]>;
  cryptoSession: ChatCryptoSession;
  onLoggedOut: () => Promise<void>;
  pendingHotelAction?: PendingHotelAction | null;
  onClearPendingHotelAction?: () => void;
}

interface DecryptedTimelineRow {
  server: ServerMessageItem;
  content: DecryptedMessageContent;
}

export function ChatWorkspace({
  account,
  cryptoSession,
  onLoggedOut,
  pendingHotelAction,
  onClearPendingHotelAction,
}: Props) {
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [lastPreviewMap, setLastPreviewMap] = useState<Record<string, string>>({});
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<DecryptedTimelineRow[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);

  const [messageText, setMessageText] = useState("");
  const [sending, setSending] = useState(false);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [storageWarningDismissed, setStorageWarningDismissed] = useState(false);
  const [persistenceMissing, setPersistenceMissing] = useState(false);

  // Modals
  const [showDevices, setShowDevices] = useState(false);
  const [showNewChat, setShowNewChat] = useState(false);
  const [showSignOutModal, setShowSignOutModal] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [copiedMyHandle, setCopiedMyHandle] = useState(false);
  const [newChatTab, setNewChatTab] = useState<"direct" | "group">("direct");
  const [lookupInput, setLookupInput] = useState("");
  const [searchResults, setSearchResults] = useState<
    Array<{ accountId: string; username: string; displayName: string }>
  >([]);
  const [groupTitle, setGroupTitle] = useState("");
  const [groupMembersInput, setGroupMembersInput] = useState("");
  const [showGroupPanel, setShowGroupPanel] = useState(false);
  const [addMemberInput, setAddMemberInput] = useState("");
  const [otpVerifications, setOtpVerifications] = useState<Record<string, SecurityOtpVerificationResult>>({});
  const [copiedOtpId, setCopiedOtpId] = useState<string | null>(null);
  const [otpNowMs, setOtpNowMs] = useState<number>(() => Date.now());

  // Hotel Room PIN modal states
  const [activeHotelTokenAction, setActiveHotelTokenAction] = useState<PendingHotelAction | null>(null);
  const [hotelInviteMeta, setHotelInviteMeta] = useState<HotelInvitePreview | null>(null);
  const [hotelResetMeta, setHotelResetMeta] = useState<HotelResetPreview | null>(null);
  const [hotelTokenLoading, setHotelTokenLoading] = useState(false);
  const [hotelPinInput, setHotelPinInput] = useState("");
  const [hotelPinConfirm, setHotelPinConfirm] = useState("");
  const [hotelPinError, setHotelPinError] = useState<string | null>(null);
  const [hotelPinSubmitting, setHotelPinSubmitting] = useState(false);
  const [hotelSuccessBanner, setHotelSuccessBanner] = useState<string | null>(null);

  // Change Room PIN modal state
  const [showChangePinModal, setShowChangePinModal] = useState(false);
  const [currentRoomPin, setCurrentRoomPin] = useState("");
  const [newRoomPin, setNewRoomPin] = useState("");
  const [confirmNewRoomPin, setConfirmNewRoomPin] = useState("");
  const [changePinError, setChangePinError] = useState<string | null>(null);
  const [changePinSubmitting, setChangePinSubmitting] = useState(false);

  const activeConvIdRef = useRef<string | null>(null);
  activeConvIdRef.current = activeConvId;
  const maxSeqByConvRef = useRef<Map<string, number>>(new Map());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConvId) ?? null,
    [conversations, activeConvId],
  );

  const highestValidOtpSeq = useMemo(() => {
    let highest = 0;
    for (const row of timeline) {
      if (row.server.eventType !== SYSTEM_SECURITY_EVENT_TYPE) continue;
      const v = otpVerifications[row.server.id];
      if (v?.valid && row.server.serverSeq > highest) {
        highest = row.server.serverSeq;
      }
    }
    return highest;
  }, [timeline, otpVerifications]);

  const highestResetLinkSeq = useMemo(() => {
    let highest = 0;
    for (const row of timeline) {
      if (row.server.eventType !== HOTEL_PIN_EVENT_TYPE) continue;
      const kind = typeof row.server.payloadJson?.["kind"] === "string" ? row.server.payloadJson["kind"] : "";
      if (kind === "hotel_pin_reset_link" && row.server.serverSeq > highest) {
        highest = row.server.serverSeq;
      }
    }
    return highest;
  }, [timeline]);

  const formatConversationTitle = (conv: ConversationItem): string => {
    if (conv.kind === "system_readonly") return "Bitebend Security";
    if (conv.kind === "hotel_stay_official") {
      return conv.hotelStay
        ? `${conv.hotelStay.hotelName} · Room ${conv.hotelStay.roomNumber}`
        : conv.title || "Hotel Concierge";
    }
    if (conv.kind === "group") return conv.title || "Group Chat";
    const peer = conv.members.find((m) => m.accountId !== account.id) ?? conv.members[0];
    return peer ? `${peer.displayName} (@${peer.username})` : "Direct Chat";
  };

  const refreshConversationsAndSync = useCallback(async () => {
    try {
      await cryptoSession.syncOnce(chatApi.cryptoTransport);
      const { conversations: list } = await chatApi.conversations();
      setConversations(list);

      // Update keyEpochs & decrypt last preview messages (skipping system_readonly & hotel_stay_official)
      const previews: Record<string, string> = {};
      for (const conv of list) {
        if (conv.kind === "system_readonly") {
          previews[conv.id] = conv.lastMessage
            ? "Security verification code"
            : "Official Bitebend security alerts";
          continue;
        }
        if (conv.kind === "hotel_stay_official") {
          const bodyText = conv.lastMessage?.payloadJson?.["body"];
          previews[conv.id] =
            typeof bodyText === "string" && bodyText.trim()
              ? bodyText.trim()
              : "Official hotel service channel";
          continue;
        }
        await cryptoSession.ensureRoomKeyEpoch(conv.id, conv.keyEpoch);
        if (conv.lastMessage) {
          if (conv.lastMessage.eventType === SYSTEM_SECURITY_EVENT_TYPE) {
            previews[conv.id] = "Security verification code";
          } else if (conv.lastMessage.eventType === HOTEL_PIN_EVENT_TYPE) {
            const bodyText = conv.lastMessage.payloadJson["body"];
            previews[conv.id] = typeof bodyText === "string" ? bodyText : "Hotel PIN notification";
          } else {
            const dec = await cryptoSession.decryptRoomEvent(conv.id, conv.lastMessage);
            if (dec.decrypted) {
              previews[conv.id] = dec.attachment
                ? `Encrypted file: ${dec.attachment.plaintextName}`
                : dec.body || "Encrypted message";
            } else {
              previews[conv.id] = "Encrypted message (awaiting keys)";
            }
          }
        }
      }
      setLastPreviewMap(previews);
    } catch (err) {
      const e = err as { status?: number; message?: string };
      if (e.status === 401) {
        await onLoggedOut();
      } else {
        setErrorBanner(e.message || "Sync interrupted");
      }
    }
  }, [cryptoSession, onLoggedOut]);

  const activeConvKindRef = useRef<string | null>(null);
  activeConvKindRef.current = activeConversation?.kind ?? null;

  const loadConversationMessages = useCallback(
    async (convId: string, deltaOnly = false, silent = false) => {
      const effectiveDelta = deltaOnly && activeConvKindRef.current !== "hotel_stay_official";
      const afterSeq = effectiveDelta ? (maxSeqByConvRef.current.get(convId) ?? 0) : 0;
      if (!effectiveDelta && !silent) setLoadingThread(true);
      try {
        const { messages } = await chatApi.fetchMessages(convId, afterSeq);
        const decoded: DecryptedTimelineRow[] = [];
        let maxSeq = afterSeq;
        for (const m of messages) {
          maxSeq = Math.max(maxSeq, m.serverSeq);
          if (m.eventType === SYSTEM_SECURITY_EVENT_TYPE) {
            decoded.push({
              server: m,
              content: {
                decrypted: true,
                msgtype: SYSTEM_SECURITY_EVENT_TYPE,
                body: "",
              },
            });
          } else if (m.eventType === HOTEL_PIN_EVENT_TYPE) {
            decoded.push({
              server: m,
              content: {
                decrypted: true,
                msgtype: HOTEL_PIN_EVENT_TYPE,
                body: typeof m.payloadJson["body"] === "string" ? m.payloadJson["body"] : "",
              },
            });
          } else {
            const content = await cryptoSession.decryptRoomEvent(convId, m);
            decoded.push({ server: m, content });
          }
        }
        maxSeqByConvRef.current.set(convId, maxSeq);

        if (effectiveDelta) {
          if (decoded.length > 0) {
            setTimeline((prev) => {
              const seenIds = new Set(prev.map((x) => x.server.id));
              const appended = decoded.filter((x) => !seenIds.has(x.server.id));
              return [...prev, ...appended];
            });
          }
        } else {
          setTimeline(decoded);
        }

        if (maxSeq > 0) {
          await chatApi.ackRead(convId, maxSeq);
        }
      } catch (err) {
        setErrorBanner((err as Error).message || "Unable to fetch messages");
      } finally {
        if (!effectiveDelta && !silent) setLoadingThread(false);
      }
    },
    [cryptoSession],
  );

  // Initial sync & storage health check
  useEffect(() => {
    void refreshConversationsAndSync();
    void getStorageHealthSnapshot().then((h) => {
      if (!h.persistentGranted) setPersistenceMissing(true);
    });
  }, [refreshConversationsAndSync]);

  // Open pending Hotel PIN activation / reset modal automatically
  useEffect(() => {
    if (!pendingHotelAction) return;
    setActiveHotelTokenAction(pendingHotelAction);
  }, [pendingHotelAction]);

  useEffect(() => {
    if (!activeHotelTokenAction) {
      setHotelInviteMeta(null);
      setHotelResetMeta(null);
      setHotelPinError(null);
      setHotelPinInput("");
      setHotelPinConfirm("");
      return;
    }

    let cancelled = false;
    setHotelTokenLoading(true);
    setHotelPinError(null);

    if (activeHotelTokenAction.kind === "invite") {
      void chatApi
        .getHotelInvitePreview(activeHotelTokenAction.token)
        .then((res) => {
          if (!cancelled) setHotelInviteMeta(res);
        })
        .catch((err) => {
          if (!cancelled) {
            const e = err as { code?: string; message?: string };
            setHotelInviteMeta({
              valid: false,
              code: e.code,
              error: e.message || "Activation invite link is invalid or expired.",
            });
          }
        })
        .finally(() => {
          if (!cancelled) setHotelTokenLoading(false);
        });
    } else {
      void chatApi
        .getHotelResetPreview(activeHotelTokenAction.token)
        .then((res) => {
          if (!cancelled) setHotelResetMeta(res);
        })
        .catch((err) => {
          if (!cancelled) {
            const e = err as { code?: string; message?: string };
            setHotelResetMeta({
              valid: false,
              code: e.code,
              error: e.message || "PIN reset link is invalid or expired.",
            });
          }
        })
        .finally(() => {
          if (!cancelled) setHotelTokenLoading(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [activeHotelTokenAction]);

  // Open thread messages when activeConvId changes
  useEffect(() => {
    if (!activeConvId) {
      setTimeline([]);
      return;
    }
    void loadConversationMessages(activeConvId, false);
  }, [activeConvId, loadConversationMessages]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [timeline.length]);

  // Verify Ed25519 signatures on system security OTP events asynchronously
  useEffect(() => {
    let cancelled = false;
    const unverified = timeline.filter(
      (row) => row.server.eventType === SYSTEM_SECURITY_EVENT_TYPE && !otpVerifications[row.server.id],
    );
    if (unverified.length === 0) return;

    void (async () => {
      const nextEntries: Record<string, SecurityOtpVerificationResult> = {};
      for (const row of unverified) {
        nextEntries[row.server.id] = await verifySecurityOtpMessage({
          serverMessage: row.server,
          accountId: account.id,
        });
      }
      if (!cancelled) {
        setOtpVerifications((prev) => ({ ...prev, ...nextEntries }));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [timeline, account.id, otpVerifications]);

  // Live 1s countdown clock while viewing Bitebend Security OTP or Official Hotel PIN thread
  useEffect(() => {
    if (
      activeConversation?.kind !== "system_readonly" &&
      activeConversation?.kind !== "hotel_stay_official"
    ) {
      return;
    }
    setOtpNowMs(Date.now());
    const interval = window.setInterval(() => {
      setOtpNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(interval);
  }, [activeConversation?.kind]);

  // WebSocket real-time sync_hint listener with exponential backoff, delta catch-up & HTTP fallback polling
  useEffect(() => {
    let closedByUnmount = false;
    let ws: WebSocket | null = null;
    let reconnectTimer = 0;
    let attempt = 0;
    let wsOpen = false;

    const resolveChatWsUrl = (): string => {
      const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
      const explicitWs = env?.VITE_CHAT_WS_URL?.trim();
      if (explicitWs) {
        const clean = explicitWs.replace(/\/+$/, "");
        return clean.endsWith("/api/chat/ws") ? clean : `${clean}/api/chat/ws`;
      }
      const apiOrigin = env?.VITE_CHAT_API_URL?.trim();
      if (apiOrigin) {
        const wsOrigin = apiOrigin
          .replace(/^https:\/\//i, "wss://")
          .replace(/^http:\/\//i, "ws://")
          .replace(/\/+$/, "");
        return `${wsOrigin}/api/chat/ws`;
      }
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      return `${proto}//${window.location.host}/api/chat/ws`;
    };

    const connect = () => {
      if (closedByUnmount) return;
      const wsUrl = resolveChatWsUrl();
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        attempt = 0;
        wsOpen = true;
        setWsConnected(true);
        void refreshConversationsAndSync().then(() => {
          if (activeConvIdRef.current) {
            void loadConversationMessages(activeConvIdRef.current, true, true);
          }
        });
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { type?: string; conversationId?: string };
          if (msg.type === "device_revoked") {
            void onLoggedOut();
            return;
          }
          if (msg.type === "sync_hint") {
            void refreshConversationsAndSync().then(() => {
              if (activeConvIdRef.current) {
                void loadConversationMessages(activeConvIdRef.current, true, true);
              }
            });
          }
        } catch {
          // Ignore invalid WS frames
        }
      };

      ws.onclose = () => {
        wsOpen = false;
        setWsConnected(false);
        if (closedByUnmount) return;
        const delay = Math.min(15000, 1000 * Math.pow(2, attempt));
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };

    connect();

    // Resilient HTTP polling fallback whenever WebSocket is unavailable/disconnected
    const fallbackPollTimer = window.setInterval(() => {
      if (closedByUnmount || wsOpen) return;
      void refreshConversationsAndSync().then(() => {
        if (activeConvIdRef.current) {
          void loadConversationMessages(activeConvIdRef.current, true, true);
        }
      });
    }, 4000);

    const unsubTab = subscribeTabSync((ev) => {
      if (ev.type === "logout") {
        void onLoggedOut();
      } else if (ev.type === "sync") {
        void refreshConversationsAndSync().then(() => {
          if (activeConvIdRef.current) {
            void loadConversationMessages(activeConvIdRef.current, true, true);
          }
        });
      }
    });

    return () => {
      closedByUnmount = true;
      window.clearTimeout(reconnectTimer);
      window.clearInterval(fallbackPollTimer);
      unsubTab();
      ws?.close();
    };
  }, [loadConversationMessages, onLoggedOut, refreshConversationsAndSync]);

  // Live @username search for starting DM
  useEffect(() => {
    const q = lookupInput.trim().replace(/^@/, "");
    if (q.length < 2) {
      setSearchResults([]);
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(async () => {
      try {
        const res = await chatApi.searchUsers(q);
        if (!cancelled) setSearchResults(res.users);
      } catch {
        if (!cancelled) setSearchResults([]);
      }
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [lookupInput]);

  const sendEncryptedPayload = async (
    payloadObj: Record<string, unknown>,
    attachmentIds: string[] = [],
  ) => {
    if (
      !activeConversation ||
      activeConversation.kind === "system_readonly" ||
      activeConversation.kind === "hotel_stay_official"
    )
      return;
    setSending(true);
    setErrorBanner(null);
    try {
      const { conversations: latestConvs } = await chatApi.conversations().catch(() => ({
        conversations: [activeConversation],
      }));
      const freshConv = latestConvs.find((c) => c.id === activeConversation.id) ?? activeConversation;
      const memberIds = freshConv.members.map((m) => m.accountId);
      const encryptedEnvelope = await cryptoSession.encryptMessageForConversation(
        chatApi.cryptoTransport,
        freshConv.id,
        memberIds,
        freshConv.keyEpoch,
        payloadObj,
      );

      const clientMsgId = crypto.randomUUID();
      await chatApi.sendMessage(freshConv.id, {
        clientMsgId,
        eventType: "m.room.encrypted",
        keyEpoch: freshConv.keyEpoch,
        payload: encryptedEnvelope,
        attachmentIds,
      });

      await refreshConversationsAndSync();
      await loadConversationMessages(freshConv.id, true);
      broadcastTabSync({ type: "sync", conversationId: freshConv.id });
    } catch (err) {
      setErrorBanner((err as Error).message || "Failed to encrypt and send message");
    } finally {
      setSending(false);
    }
  };

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = messageText.trim();
    if (
      !trimmed ||
      sending ||
      !activeConversation ||
      activeConversation.kind === "system_readonly" ||
      activeConversation.kind === "hotel_stay_official"
    )
      return;
    setMessageText("");
    await sendEncryptedPayload({
      msgtype: "m.text",
      body: trimmed,
    });
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (
      !file ||
      !activeConversation ||
      activeConversation.kind === "system_readonly" ||
      activeConversation.kind === "hotel_stay_official"
    )
      return;

    if (file.size > MAX_ATTACHMENT_BYTES + 2 * 1024 * 1024) {
      setErrorBanner("Selected file exceeds the 15 MB encrypted attachment cap.");
      return;
    }

    setErrorBanner(null);
    setUploadNotice(`Encrypting ${file.name}…`);
    try {
      const prepared = await prepareFileForEncryption(file);
      if (prepared.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new Error("File exceeds the 15 MB encrypted attachment limit.");
      }

      const { encryptedBytes, meta } = await encryptAttachmentBytes(
        prepared.bytes,
        prepared.plaintextName,
        prepared.mimeType,
      );

      setUploadNotice("Uploading encrypted ciphertext…");
      const uploaded = await chatApi.uploadEncryptedAttachment(
        activeConversation.id,
        encryptedBytes,
        meta.ciphertextSha256,
      );

      setUploadNotice(null);
      await sendEncryptedPayload(
        {
          msgtype: meta.mimeType.startsWith("image/") ? "m.image" : "m.file",
          body: meta.plaintextName,
          attachment: {
            ...meta,
            attachmentId: uploaded.attachmentId,
          },
        },
        [uploaded.attachmentId],
      );
    } catch (err) {
      setUploadNotice(null);
      setErrorBanner((err as Error).message || "Encrypted attachment failed");
    }
  };

  const handleStartDirect = async (targetUsername: string) => {
    setErrorBanner(null);
    try {
      const res = await chatApi.createDirect(targetUsername);
      setShowNewChat(false);
      setLookupInput("");
      await refreshConversationsAndSync();
      setActiveConvId(res.conversationId);
    } catch (err) {
      setErrorBanner((err as Error).message || "Unable to open conversation");
    }
  };

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupTitle.trim()) return;
    const usernames = groupMembersInput
      .split(",")
      .map((s) => s.trim().replace(/^@/, ""))
      .filter(Boolean);
    try {
      const res = await chatApi.createGroup(groupTitle.trim(), usernames);
      setShowNewChat(false);
      setGroupTitle("");
      setGroupMembersInput("");
      await refreshConversationsAndSync();
      setActiveConvId(res.conversationId);
    } catch (err) {
      setErrorBanner((err as Error).message || "Unable to create group");
    }
  };

  const handleCopyMyUsername = async () => {
    try {
      await navigator.clipboard.writeText(`@${account.username}`);
      setCopiedMyHandle(true);
      window.setTimeout(() => setCopiedMyHandle(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleSignOutKeepKeys = async () => {
    setSigningOut(true);
    try {
      await chatApi.logout().catch(() => undefined);
      await ChatCryptoSession.deactivateActiveSession();
      broadcastTabSync({ type: "logout" });
      setShowSignOutModal(false);
      await onLoggedOut();
    } finally {
      setSigningOut(false);
    }
  };

  const handleSignOutAndEraseKeys = async () => {
    setSigningOut(true);
    try {
      await chatApi.logout().catch(() => undefined);
      await ChatCryptoSession.eraseLocalDeviceData(
        cryptoSession.storeName,
        account.id,
        cryptoSession.matrixDeviceId,
      );
      broadcastTabSync({ type: "logout" });
      setShowSignOutModal(false);
      await onLoggedOut();
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <div className="h-dvh w-full bg-[#faf9f6] flex flex-col overflow-hidden">
      {/* Storage Persistence Warning Banner */}
      {persistenceMissing && !storageWarningDismissed && (
        <div className="bg-[#fff7ed] border-b border-[#fed7aa] px-4 py-2 flex items-center justify-between gap-3 text-xs text-[#9a3412]">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldAlert className="w-4 h-4 shrink-0 text-[#ea580c]" />
            <span className="truncate">
              Keep your keys safe: avoid clearing site data or Private Browsing, and link a second device for backup.
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowDevices(true)}
              className="font-bold underline hover:text-[#7c2d12]"
            >
              Link Device
            </button>
            <button
              type="button"
              onClick={() => setStorageWarningDismissed(true)}
              aria-label="Dismiss warning"
              className="p-0.5 hover:bg-[#fed7aa]/50 rounded"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      <div className="flex-1 flex min-h-0">
        {/* Left Sidebar — Conversation Inbox */}
        <aside
          className={`w-full md:w-80 lg:w-96 border-r border-[#ede8e3] bg-white flex flex-col min-h-0 ${
            activeConvId ? "hidden md:flex" : "flex"
          }`}
        >
          <div className="px-4 py-3.5 bg-[#047857] text-white flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm font-extrabold truncate">Bitebend Chat</div>
              <div className="text-[11px] text-emerald-100 flex items-center gap-1.5 min-w-0">
                <button
                  type="button"
                  onClick={() => void handleCopyMyUsername()}
                  title="Copy your @username"
                  className="inline-flex items-center gap-1 truncate hover:text-white"
                >
                  <span className="truncate font-mono">@{account.username}</span>
                  {copiedMyHandle ? (
                    <Check className="w-3 h-3 shrink-0" />
                  ) : (
                    <Copy className="w-3 h-3 shrink-0 opacity-75" />
                  )}
                </button>
                <span className="shrink-0">· {wsConnected ? "Live Sync" : "Reconnecting…"}</span>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setShowNewChat(true)}
                title="New Chat or Group"
                className="w-8 h-8 rounded-lg bg-white/15 hover:bg-white/25 flex items-center justify-center"
              >
                <Plus className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setShowDevices(true)}
                title="Devices & Key Storage"
                className="w-8 h-8 rounded-lg bg-white/15 hover:bg-white/25 flex items-center justify-center"
              >
                <Laptop className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setShowSignOutModal(true)}
                title="Sign Out"
                className="w-8 h-8 rounded-lg bg-white/15 hover:bg-white/25 flex items-center justify-center"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-[#ede8e3]">
            {conversations.length === 0 ? (
              <div className="p-8 text-center space-y-3">
                <Lock className="w-8 h-8 text-[#059669] mx-auto opacity-80" />
                <div className="text-sm font-bold text-[#1a0a00]">No Conversations Yet</div>
                <p className="text-xs text-[#6b7280] leading-relaxed">
                  Start an end-to-end encrypted direct message or group using someone&apos;s <span className="font-mono">@username</span>.
                </p>
                <button
                  type="button"
                  onClick={() => setShowNewChat(true)}
                  className="rounded-xl bg-[#059669] px-4 py-2 text-xs font-bold text-white hover:bg-[#047857]"
                >
                  Start Encrypted Chat
                </button>
              </div>
            ) : (
              conversations.map((conv) => {
                const isSelected = conv.id === activeConvId;
                const title = formatConversationTitle(conv);
                return (
                  <button
                    key={conv.id}
                    type="button"
                    onClick={() => setActiveConvId(conv.id)}
                    className={`w-full text-left px-4 py-3.5 flex items-center gap-3 transition-colors ${
                      isSelected ? "bg-[#ecfdf5]" : "hover:bg-[#faf9f6]"
                    }`}
                  >
                    <div
                      className={`w-10 h-10 rounded-full font-extrabold text-sm flex items-center justify-center shrink-0 border ${
                        conv.kind === "system_readonly"
                          ? "bg-[#fff7ed] border-[#fed7aa] text-[#c2410c]"
                          : conv.kind === "hotel_stay_official"
                            ? "bg-[#eff6ff] border-[#bfdbfe] text-[#1d4ed8]"
                            : "bg-[#ecfdf5] border-[#a7f3d0] text-[#047857]"
                      }`}
                    >
                      {conv.kind === "system_readonly" ? (
                        <ShieldCheck className="w-5 h-5" />
                      ) : conv.kind === "hotel_stay_official" ? (
                        <Building2 className="w-5 h-5" />
                      ) : conv.kind === "group" ? (
                        <Users className="w-4 h-4" />
                      ) : (
                        title.slice(0, 2).toUpperCase()
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-bold text-[#1a0a00] truncate flex items-center gap-1.5">
                          <span className="truncate">{title}</span>
                          {conv.kind === "system_readonly" && (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-[#ffedd5] text-[#9a3412] shrink-0">
                              Official
                            </span>
                          )}
                          {conv.kind === "hotel_stay_official" && (
                            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-[#dbeafe] text-[#1e40af] shrink-0">
                              Hotel Desk
                            </span>
                          )}
                        </span>
                        {conv.unreadCount > 0 && (
                          <span className="min-w-5 h-5 px-1.5 rounded-full bg-[#059669] text-white text-[10px] font-extrabold flex items-center justify-center shrink-0">
                            {conv.unreadCount}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-[#6b7280] truncate mt-0.5">
                        {lastPreviewMap[conv.id] ||
                          (conv.kind === "system_readonly"
                            ? "Official Bitebend security alerts"
                            : conv.kind === "hotel_stay_official"
                              ? "Official hotel service channel"
                              : conv.kind === "group"
                                ? `${conv.members.length} members`
                                : "Encrypted chat ready")}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        {/* Main Thread View */}
        <main className={`flex-1 flex flex-col min-w-0 min-h-0 ${!activeConvId ? "hidden md:flex" : "flex"}`}>
          {!activeConversation ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
              <div className="w-14 h-14 rounded-2xl bg-[#ecfdf5] border border-[#a7f3d0] flex items-center justify-center">
                <Lock className="w-7 h-7 text-[#059669]" />
              </div>
              <h2 className="text-lg font-extrabold text-[#1a0a00]">End-to-End Encrypted Workspace</h2>
              <p className="text-xs text-[#6b7280] max-w-xs leading-relaxed">
                Select a conversation on the left or click <strong className="text-[#1a0a00]">+</strong> to message another Bitebend user via <span className="font-mono">@username</span>.
              </p>
            </div>
          ) : (
            <>
              {/* Conversation Header */}
              <div className="bg-white border-b border-[#ede8e3] px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <button
                    type="button"
                    onClick={() => setActiveConvId(null)}
                    className="md:hidden w-8 h-8 rounded-lg bg-[#f5f0eb] flex items-center justify-center"
                    aria-label="Back to inbox"
                  >
                    <ArrowLeft className="w-4 h-4" />
                  </button>
                  <div className="min-w-0">
                    <div className="text-sm font-extrabold text-[#1a0a00] truncate flex items-center gap-2">
                      <span className="truncate">{formatConversationTitle(activeConversation)}</span>
                      {activeConversation.kind === "system_readonly" && (
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#ffedd5] text-[#9a3412] shrink-0">
                          Read-only
                        </span>
                      )}
                      {activeConversation.kind === "hotel_stay_official" && (() => {
                        const badge = formatHotelPinBadge(
                          activeConversation.hotelStay?.pinStatus,
                          activeConversation.hotelStay?.stayStatus,
                        );
                        return (
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded border shrink-0 ${badge.tone}`}>
                            {badge.label}
                          </span>
                        );
                      })()}
                    </div>
                    {activeConversation.kind === "system_readonly" ? (
                      <div className="text-[11px] text-[#b45309] flex items-center gap-1">
                        <ShieldCheck className="w-3 h-3 shrink-0" />
                        <span>Server-signed · Not E2EE · Verified system alerts</span>
                      </div>
                    ) : activeConversation.kind === "hotel_stay_official" ? (
                      <div className="text-[11px] text-[#1d4ed8] flex items-center gap-1">
                        <Building2 className="w-3 h-3 shrink-0" />
                        <span>
                          Official hotel service channel
                          {activeConversation.hotelStay?.floorName
                            ? ` · ${activeConversation.hotelStay.floorName}`
                            : ""}
                        </span>
                      </div>
                    ) : (
                      <div className="text-[11px] text-[#059669] flex items-center gap-1">
                        <Lock className="w-3 h-3" />
                        <span>Megolm E2EE · Epoch {activeConversation.keyEpoch}</span>
                      </div>
                    )}
                  </div>
                </div>

                {activeConversation.kind === "hotel_stay_official" &&
                  activeConversation.hotelStay &&
                  activeConversation.hotelStay.stayStatus === "active" &&
                  activeConversation.hotelStay.pinStatus === "linked" && (
                    <button
                      type="button"
                      onClick={() => {
                        setCurrentRoomPin("");
                        setNewRoomPin("");
                        setConfirmNewRoomPin("");
                        setChangePinError(null);
                        setShowChangePinModal(true);
                      }}
                      className="rounded-lg border border-[#a7f3d0] bg-[#ecfdf5] px-2.5 py-1.5 text-xs font-bold text-[#047857] hover:bg-[#d1fae5] flex items-center gap-1.5 shrink-0"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      <span>Change Room PIN</span>
                    </button>
                  )}

                {activeConversation.kind === "group" && (
                  <button
                    type="button"
                    onClick={() => setShowGroupPanel((v) => !v)}
                    className="rounded-lg border border-[#ede8e3] bg-[#faf9f6] px-2.5 py-1.5 text-xs font-bold text-[#1a0a00] flex items-center gap-1.5"
                  >
                    <Users className="w-3.5 h-3.5 text-[#059669]" />
                    <span>{activeConversation.members.length}</span>
                  </button>
                )}
              </div>

              {/* Group Member Manager Drawer */}
              {showGroupPanel && activeConversation.kind === "group" && (
                <div className="bg-[#faf9f6] border-b border-[#ede8e3] px-4 py-3 space-y-2.5">
                  <div className="flex flex-wrap gap-1.5">
                    {activeConversation.members.map((m) => (
                      <span
                        key={m.accountId}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#ede8e3] bg-white px-2.5 py-1 text-xs font-semibold text-[#1a0a00]"
                      >
                        @{m.username}
                        {activeConversation.myRole === "owner" && m.accountId !== account.id && (
                          <button
                            type="button"
                            onClick={async () => {
                              await chatApi.removeGroupMember(activeConversation.id, m.accountId);
                              await refreshConversationsAndSync();
                            }}
                            title="Remove member & rotate room key"
                            className="text-[#dc2626] hover:bg-[#fef2f2] rounded p-0.5"
                          >
                            <UserMinus className="w-3 h-3" />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                  {activeConversation.myRole === "owner" && (
                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!addMemberInput.trim()) return;
                        try {
                          await chatApi.addGroupMember(activeConversation.id, addMemberInput.trim());
                          setAddMemberInput("");
                          await refreshConversationsAndSync();
                        } catch (err) {
                          setErrorBanner((err as Error).message);
                        }
                      }}
                      className="flex gap-2"
                    >
                      <input
                        type="text"
                        value={addMemberInput}
                        onChange={(e) => setAddMemberInput(e.target.value)}
                        placeholder="Add @username to group…"
                        className="flex-1 rounded-lg border border-[#ede8e3] bg-white px-3 py-1.5 text-xs focus:border-[#059669] focus:outline-none"
                      />
                      <button
                        type="submit"
                        className="rounded-lg bg-[#059669] px-3 py-1.5 text-xs font-bold text-white flex items-center gap-1"
                      >
                        <UserPlus className="w-3.5 h-3.5" /> Add
                      </button>
                    </form>
                  )}
                </div>
              )}

              {hotelSuccessBanner && (
                <div className="bg-[#ecfdf5] border-b border-[#a7f3d0] px-4 py-2 text-xs text-[#065f46] flex items-center justify-between">
                  <span className="flex items-center gap-1.5 font-semibold">
                    <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-[#059669]" />
                    {hotelSuccessBanner}
                  </span>
                  <button type="button" onClick={() => setHotelSuccessBanner(null)} className="font-bold">
                    Dismiss
                  </button>
                </div>
              )}

              {errorBanner && (
                <div className="bg-[#fef2f2] border-b border-[#fecaca] px-4 py-2 text-xs text-[#991b1b] flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    {errorBanner}
                  </span>
                  <button type="button" onClick={() => setErrorBanner(null)} className="font-bold">
                    Dismiss
                  </button>
                </div>
              )}

              {/* Messages Timeline */}
              <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
                {loadingThread ? (
                  <div className="py-12 text-center text-xs text-[#6b7280]">
                    <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-[#059669]" />
                    Decrypting messages…
                  </div>
                ) : timeline.length === 0 ? (
                  <div className="py-12 text-center text-xs text-[#6b7280]">
                    Send the first encrypted message in this thread.
                  </div>
                ) : (
                  timeline.map((row) => {
                    const isOwn = row.server.senderAccountId === account.id;
                    const senderProfile = activeConversation.members.find(
                      (m) => m.accountId === row.server.senderAccountId,
                    );
                    const timeStr = new Date(row.server.createdAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    });

                    if (row.server.eventType === SYSTEM_SECURITY_EVENT_TYPE) {
                      const verification = otpVerifications[row.server.id];
                      if (!verification) {
                        return (
                          <div key={row.server.id} className="flex justify-start">
                            <div className="max-w-md w-full rounded-2xl border border-[#ede8e3] bg-white p-4 text-xs text-[#6b7280] flex items-center gap-2">
                              <Loader2 className="w-4 h-4 animate-spin text-[#059669]" />
                              <span>Verifying Bitebend Ed25519 signature…</span>
                            </div>
                          </div>
                        );
                      }

                      if (!verification.valid) {
                        return (
                          <div key={row.server.id} className="flex justify-start">
                            <div className="max-w-md w-full rounded-2xl border border-[#fecaca] bg-[#fef2f2] p-4 space-y-1.5 shadow-xs">
                              <div className="flex items-center gap-2 text-xs font-extrabold text-[#991b1b]">
                                <ShieldAlert className="w-4 h-4 shrink-0" />
                                <span>Signature Verification Failed — OTP Hidden</span>
                              </div>
                              <p className="text-xs text-[#7f1d1d] leading-relaxed">
                                This security alert failed client-side Ed25519 signature verification ({verification.reason}). Do not trust this message.
                              </p>
                              <div className="text-[10px] text-[#b91c1c] flex items-center justify-between pt-1">
                                <span>#{row.server.serverSeq}</span>
                                <span>{timeStr}</span>
                              </div>
                            </div>
                          </div>
                        );
                      }

                      const payload = verification.payload;
                      const displayState = getOtpDisplayState({
                        valid: true,
                        payload,
                        highestValidSeq: highestValidOtpSeq,
                        serverSeq: row.server.serverSeq,
                        nowMs: otpNowMs,
                      });
                      const remainingSeconds = Math.max(
                        0,
                        Math.ceil((Date.parse(payload.expiresAt) - otpNowMs) / 1000),
                      );
                      const mins = Math.floor(remainingSeconds / 60);
                      const secs = remainingSeconds % 60;
                      const countdownText = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;

                      return (
                        <div key={row.server.id} className="flex justify-start">
                          <div
                            className={`max-w-md w-full rounded-2xl border p-4 space-y-3 shadow-xs ${
                              displayState === "active"
                                ? "bg-white border-[#a7f3d0]"
                                : "bg-[#f8fafc] border-[#e2e8f0] opacity-85"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 text-xs font-extrabold text-[#1a0a00]">
                                <ShieldCheck
                                  className={`w-4 h-4 shrink-0 ${
                                    displayState === "active" ? "text-[#059669]" : "text-[#64748b]"
                                  }`}
                                />
                                <span>Profile PIN Reset OTP</span>
                              </div>
                              {displayState === "active" ? (
                                <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded bg-[#ecfdf5] text-[#047857] border border-[#a7f3d0]">
                                  <Clock className="w-3 h-3" />
                                  {countdownText}
                                </span>
                              ) : (
                                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#e2e8f0] text-[#475569] uppercase">
                                  {displayState === "superseded" ? "Superseded" : "Expired"}
                                </span>
                              )}
                            </div>

                            <div className="text-xs text-[#4b5563]">
                              Restaurant: <strong className="text-[#1a0a00]">{payload.restaurantName}</strong>
                            </div>

                            {displayState === "active" ? (
                              <div className="rounded-xl bg-[#faf9f6] border border-[#ede8e3] px-4 py-3 flex items-center justify-between gap-3">
                                <span className="font-mono text-2xl font-black tracking-[0.28em] text-[#1a0a00]">
                                  {payload.otp}
                                </span>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    try {
                                      await navigator.clipboard.writeText(payload.otp);
                                      setCopiedOtpId(row.server.id);
                                      window.setTimeout(() => setCopiedOtpId(null), 1800);
                                    } catch {
                                      // Clipboard unavailable
                                    }
                                  }}
                                  className="rounded-lg bg-[#059669] hover:bg-[#047857] text-white px-3 py-1.5 text-xs font-bold flex items-center gap-1.5 shrink-0"
                                >
                                  {copiedOtpId === row.server.id ? (
                                    <>
                                      <Check className="w-3.5 h-3.5" />
                                      Copied
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="w-3.5 h-3.5" />
                                      Copy OTP
                                    </>
                                  )}
                                </button>
                              </div>
                            ) : (
                              <div className="rounded-xl bg-[#f1f5f9] border border-[#e2e8f0] px-4 py-2.5 text-xs text-[#64748b] flex items-center justify-between">
                                <span className="font-mono tracking-[0.25em] font-bold">••••••</span>
                                <span>
                                  {displayState === "superseded"
                                    ? "Replaced by a newer verification code"
                                    : "Code expired"}
                                </span>
                              </div>
                            )}

                            <div className="flex items-center justify-between text-[10px] text-[#6b7280] pt-0.5">
                              <span>Signed by Bitebend · Key {payload.keyId}</span>
                              <span>#{row.server.serverSeq} · {timeStr}</span>
                            </div>
                          </div>
                        </div>
                      );
                    }

                    if (row.server.eventType === HOTEL_PIN_EVENT_TYPE) {
                      const p = row.server.payloadJson ?? {};
                      const kind = typeof p["kind"] === "string" ? p["kind"] : "hotel_notice";
                      const body =
                        typeof p["body"] === "string"
                          ? p["body"]
                          : "Official Bitebend Hotel Concierge notification.";
                      const resetUrl = typeof p["resetUrl"] === "string" ? p["resetUrl"] : null;
                      const resetLinkStatus =
                        typeof p["resetLinkStatus"] === "string" ? p["resetLinkStatus"] : null;
                      const expiresAt = typeof p["expiresAt"] === "string" ? p["expiresAt"] : null;
                      const isExpired = expiresAt ? Date.parse(expiresAt) <= otpNowMs : false;
                      const isLatestResetCard = row.server.serverSeq >= highestResetLinkSeq;
                      const stayAllowsReset =
                        activeConversation.hotelStay?.stayStatus === "active" &&
                        (activeConversation.hotelStay?.pinStatus === "reset_link_sent" ||
                          activeConversation.hotelStay?.pinStatus === "reset_pending");
                      const effectiveStatus =
                        resetLinkStatus && resetLinkStatus !== "active"
                          ? resetLinkStatus
                          : !isLatestResetCard
                            ? "superseded"
                            : isExpired
                              ? "expired"
                              : activeConversation.hotelStay?.stayStatus !== "active"
                                ? "checked_out"
                                : activeConversation.hotelStay?.pinStatus === "linked"
                                  ? "completed"
                                  : activeConversation.hotelStay?.pinStatus === "reset_link_revoked" ||
                                      activeConversation.hotelStay?.pinStatus === "revoked"
                                    ? "revoked"
                                    : resetUrl && stayAllowsReset
                                      ? "active"
                                      : "superseded";
                      const canClickReset = effectiveStatus === "active" && Boolean(resetUrl);

                      return (
                        <div key={row.server.id} className="flex justify-start">
                          <div className="max-w-md w-full rounded-2xl border border-[#bfdbfe] bg-white p-4 space-y-2.5 shadow-xs">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 text-xs font-extrabold text-[#1e3a8a]">
                                <Building2 className="w-4 h-4 text-[#2563eb] shrink-0" />
                                <span>Bitebend Hotel Concierge</span>
                              </div>
                              <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-[#eff6ff] text-[#1d4ed8] border border-[#bfdbfe]">
                                Room {String(p["roomNumber"] ?? activeConversation.hotelStay?.roomNumber ?? "")}
                              </span>
                            </div>

                            <p className="text-xs text-[#374151] leading-relaxed">{body}</p>

                            {kind === "hotel_pin_reset_link" && (
                              <div className="pt-1">
                                {canClickReset && resetUrl ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      try {
                                        const parsed = new URL(resetUrl, window.location.origin);
                                        const tok = parsed.searchParams.get("token")?.trim();
                                        if (tok) {
                                          setActiveHotelTokenAction({ kind: "reset", token: tok });
                                        }
                                      } catch {
                                        setErrorBanner("Unable to parse reset link token.");
                                      }
                                    }}
                                    className="w-full rounded-xl bg-[#2563eb] hover:bg-[#1d4ed8] text-white py-2.5 px-3 text-xs font-bold flex items-center justify-center gap-1.5"
                                  >
                                    <KeyRound className="w-3.5 h-3.5" />
                                    Reset Room PIN
                                  </button>
                                ) : (
                                  <div className="rounded-lg bg-[#f8fafc] border border-[#e2e8f0] px-3 py-2 text-[11px] text-[#64748b] flex items-center justify-between gap-2">
                                    <span className="font-semibold text-[#475569]">
                                      {effectiveStatus === "superseded"
                                        ? "Superseded"
                                        : effectiveStatus === "completed"
                                          ? "Completed"
                                          : effectiveStatus === "revoked"
                                            ? "Revoked"
                                            : effectiveStatus === "expired"
                                              ? "Expired"
                                              : "Checked Out"}
                                    </span>
                                    <span>
                                      {effectiveStatus === "superseded"
                                        ? "Replaced by a newer security action."
                                        : effectiveStatus === "completed"
                                          ? "Already used — your Room PIN has been updated."
                                          : effectiveStatus === "revoked"
                                            ? "Cancelled by hotel staff."
                                            : effectiveStatus === "expired"
                                              ? "This PIN reset link has expired."
                                              : "Stay ended."}
                                    </span>
                                  </div>
                                )}
                              </div>
                            )}

                            <div className="flex items-center justify-between text-[10px] text-[#6b7280] pt-0.5">
                              <span>Official Hotel Service</span>
                              <span>
                                #{row.server.serverSeq} · {timeStr}
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    }

                    return (
                      <div key={row.server.id} className={`flex ${isOwn ? "justify-end" : "justify-start"}`}>
                        <div
                          className={`max-w-[78%] rounded-2xl px-3.5 py-2.5 shadow-xs ${
                            isOwn
                              ? "bg-[#059669] text-white rounded-br-sm"
                              : "bg-white border border-[#ede8e3] text-[#1a0a00] rounded-bl-sm"
                          }`}
                        >
                          {!isOwn && activeConversation.kind === "group" && senderProfile && (
                            <div className="text-[11px] font-bold text-[#059669] mb-0.5">
                              @{senderProfile.username}
                            </div>
                          )}

                          {row.content.decrypted ? (
                            <>
                              {row.content.body && (!row.content.attachment || row.content.body !== row.content.attachment.plaintextName) && (
                                <p className="text-sm whitespace-pre-wrap break-words leading-relaxed">
                                  {row.content.body}
                                </p>
                              )}
                              {row.content.attachment && (
                                <AttachmentMessageBubble
                                  attachment={row.content.attachment}
                                  isOwn={isOwn}
                                />
                              )}
                            </>
                          ) : (
                            <div className="text-xs italic opacity-80">
                              Unable to decrypt this message on this device (sent before this browser was linked or missing session key).
                            </div>
                          )}

                          <div
                            className={`mt-1 flex items-center justify-end gap-1 text-[10px] ${
                              isOwn ? "text-emerald-100" : "text-[#6b7280]"
                            }`}
                          >
                            <span>#{row.server.serverSeq}</span>
                            <span>·</span>
                            <span>{timeStr}</span>
                            {isOwn && <CheckCheck className="w-3 h-3" />}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
                <div ref={messagesEndRef} />
              </div>

              {uploadNotice && (
                <div className="bg-[#ecfdf5] border-t border-[#a7f3d0] px-4 py-1.5 text-xs font-semibold text-[#047857] flex items-center gap-2">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" /> {uploadNotice}
                </div>
              )}

              {/* Message Composer — strictly hidden for system_readonly & hotel_stay_official threads */}
              {activeConversation.kind === "system_readonly" ? (
                <div className="bg-[#faf9f6] border-t border-[#ede8e3] px-4 py-3 text-center text-xs text-[#6b7280] flex items-center justify-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-[#059669] shrink-0" />
                  <span>
                    Read-only Bitebend Security thread. Replies and uploads are disabled. Never share your OTP with anyone.
                  </span>
                </div>
              ) : activeConversation.kind === "hotel_stay_official" ? (
                <div className="bg-[#faf9f6] border-t border-[#ede8e3] px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs text-[#4b5563]">
                  <div className="flex items-center gap-2">
                    <Building2 className="w-4 h-4 text-[#2563eb] shrink-0" />
                    <span>
                      {activeConversation.hotelStay?.stayStatus === "checked_out" ||
                      activeConversation.hotelStay?.pinStatus === "expired"
                        ? "This stay has checked out and the Room PIN is expired."
                        : "Official hotel service channel. Use your Room PIN actions here; freeform replies are disabled."}
                    </span>
                  </div>
                  {activeConversation.hotelStay?.stayStatus === "active" &&
                    activeConversation.hotelStay?.pinStatus === "linked" && (
                      <button
                        type="button"
                        onClick={() => {
                          setCurrentRoomPin("");
                          setNewRoomPin("");
                          setConfirmNewRoomPin("");
                          setChangePinError(null);
                          setShowChangePinModal(true);
                        }}
                        className="rounded-lg bg-[#059669] hover:bg-[#047857] text-white px-3 py-1.5 text-xs font-bold flex items-center gap-1.5 shrink-0"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        Change Room PIN
                      </button>
                    )}
                </div>
              ) : (
                <form
                  onSubmit={handleSendText}
                  className="bg-white border-t border-[#ede8e3] px-3 py-2.5 flex items-center gap-2"
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*,application/pdf,text/plain,.doc,.docx"
                    onChange={handleFileSelected}
                    className="hidden"
                  />
                  <button
                    type="button"
                    disabled={sending || Boolean(uploadNotice)}
                    onClick={() => fileInputRef.current?.click()}
                    title="Send Encrypted File (up to 15 MB)"
                    className="w-10 h-10 rounded-xl border border-[#ede8e3] bg-[#faf9f6] text-[#1a0a00] hover:bg-[#f5f0eb] flex items-center justify-center shrink-0"
                  >
                    <Paperclip className="w-4 h-4" />
                  </button>
                  <input
                    type="text"
                    value={messageText}
                    onChange={(e) => setMessageText(e.target.value)}
                    placeholder="Write an encrypted message…"
                    className="flex-1 rounded-xl border border-[#ede8e3] bg-[#faf9f6] px-3.5 py-2.5 text-sm text-[#1a0a00] focus:border-[#059669] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={sending || !messageText.trim()}
                    className="w-10 h-10 rounded-xl bg-[#059669] text-white hover:bg-[#047857] disabled:opacity-50 flex items-center justify-center shrink-0"
                    aria-label="Send message"
                  >
                    {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                  </button>
                </form>
              )}
            </>
          )}
        </main>
      </div>

      {/* New Chat / Group Modal */}
      {showNewChat && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-[#ede8e3] bg-white p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-extrabold text-[#1a0a00]">New Encrypted Conversation</h3>
              <button
                type="button"
                onClick={() => setShowNewChat(false)}
                className="w-8 h-8 rounded-lg bg-[#f5f0eb] flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 rounded-xl bg-[#f5f0eb] p-1 gap-1">
              <button
                type="button"
                onClick={() => setNewChatTab("direct")}
                className={`rounded-lg py-1.5 text-xs font-bold ${
                  newChatTab === "direct" ? "bg-white text-[#1a0a00] shadow-xs" : "text-[#6b7280]"
                }`}
              >
                Direct (@username)
              </button>
              <button
                type="button"
                onClick={() => setNewChatTab("group")}
                className={`rounded-lg py-1.5 text-xs font-bold ${
                  newChatTab === "group" ? "bg-white text-[#1a0a00] shadow-xs" : "text-[#6b7280]"
                }`}
              >
                Encrypted Group
              </button>
            </div>

            {newChatTab === "direct" ? (
              <div className="space-y-3">
                <div className="relative">
                  <Search className="w-4 h-4 text-[#6b7280] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={lookupInput}
                    onChange={(e) => setLookupInput(e.target.value)}
                    placeholder="Search @username…"
                    className="w-full rounded-xl border border-[#ede8e3] bg-[#faf9f6] pl-9 pr-3 py-2.5 text-sm focus:border-[#059669] focus:outline-none"
                  />
                </div>
                {searchResults.length > 0 && (
                  <div className="divide-y divide-[#ede8e3] rounded-xl border border-[#ede8e3] max-h-48 overflow-y-auto">
                    {searchResults.map((u) => (
                      <button
                        key={u.accountId}
                        type="button"
                        onClick={() => void handleStartDirect(u.username)}
                        className="w-full text-left px-3.5 py-2.5 hover:bg-[#ecfdf5] flex items-center justify-between"
                      >
                        <div>
                          <div className="text-sm font-bold text-[#1a0a00]">{u.displayName}</div>
                          <div className="text-xs text-[#059669]">@{u.username}</div>
                        </div>
                        <span className="text-xs font-bold text-[#059669]">Message</span>
                      </button>
                    ))}
                  </div>
                )}
                {lookupInput.trim().length >= 3 && (
                  <button
                    type="button"
                    onClick={() => void handleStartDirect(lookupInput)}
                    className="w-full rounded-xl bg-[#059669] py-2.5 text-xs font-bold text-white hover:bg-[#047857]"
                  >
                    Message @{lookupInput.trim().replace(/^@/, "")}
                  </button>
                )}
              </div>
            ) : (
              <form onSubmit={handleCreateGroup} className="space-y-3">
                <div>
                  <label className="block text-xs font-semibold mb-1">Group Name</label>
                  <input
                    type="text"
                    required
                    value={groupTitle}
                    onChange={(e) => setGroupTitle(e.target.value)}
                    placeholder="e.g. Table 4 Dinner Group"
                    className="w-full rounded-xl border border-[#ede8e3] bg-[#faf9f6] px-3 py-2 text-sm focus:border-[#059669] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1">
                    Member @usernames (comma separated)
                  </label>
                  <input
                    type="text"
                    value={groupMembersInput}
                    onChange={(e) => setGroupMembersInput(e.target.value)}
                    placeholder="@friend1, @friend2"
                    className="w-full rounded-xl border border-[#ede8e3] bg-[#faf9f6] px-3 py-2 text-sm focus:border-[#059669] focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  className="w-full rounded-xl bg-[#059669] py-2.5 text-xs font-bold text-white hover:bg-[#047857]"
                >
                  Create Encrypted Group
                </button>
              </form>
            )}
          </div>
        </div>
      )}

      {showDevices && (
        <DeviceManagerModal
          cryptoSession={cryptoSession}
          onClose={() => setShowDevices(false)}
          onSyncNeeded={refreshConversationsAndSync}
        />
      )}

      {showSignOutModal && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-[#ede8e3] bg-white p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-extrabold text-[#1a0a00]">Sign Out Options</h3>
              <button
                type="button"
                disabled={signingOut}
                onClick={() => setShowSignOutModal(false)}
                className="w-8 h-8 rounded-lg bg-[#f5f0eb] flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-[#6b7280] leading-relaxed">
              Keeping your encryption keys on this browser lets you sign back in with your mobile number later and read all your existing messages.
            </p>

            <div className="space-y-2.5">
              <button
                type="button"
                disabled={signingOut}
                onClick={() => void handleSignOutKeepKeys()}
                className="w-full rounded-xl bg-[#059669] py-3 px-4 text-sm font-bold text-white hover:bg-[#047857] disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {signingOut ? <Loader2 className="w-4 h-4 animate-spin" /> : <LogOut className="w-4 h-4" />}
                Sign Out (Keep Keys on This Browser)
              </button>

              <button
                type="button"
                disabled={signingOut}
                onClick={() => void handleSignOutAndEraseKeys()}
                className="w-full rounded-xl border border-[#fecaca] bg-[#fef2f2] py-3 px-4 text-xs font-bold text-[#b91c1c] hover:bg-[#fee2e2] disabled:opacity-50 flex items-center justify-center gap-2"
              >
                <Trash2 className="w-4 h-4" />
                Sign Out &amp; Erase Local Keys
              </button>
              <p className="text-[11px] text-[#991b1b] text-center leading-relaxed">
                Warning: erasing local keys removes decryption keys from this browser. Future logins on this browser will require re-linking from another active device.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Hotel Room PIN Activation / Reset Modal */}
      {activeHotelTokenAction && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-[#ede8e3] bg-white p-5 space-y-4 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-[#ecfdf5] border border-[#a7f3d0] flex items-center justify-center shrink-0">
                  <KeyRound className="w-5 h-5 text-[#059669]" />
                </div>
                <div>
                  <h3 className="text-base font-extrabold text-[#1a0a00]">
                    {activeHotelTokenAction.kind === "invite"
                      ? "Activate Your Room PIN"
                      : "Reset Your Room PIN"}
                  </h3>
                  <p className="text-xs text-[#6b7280]">
                    {activeHotelTokenAction.kind === "invite"
                      ? "Choose a private 4-digit Room PIN for Room Service and Stay Dine-in."
                      : "Set a new 4-digit Room PIN for your current stay."}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={hotelPinSubmitting}
                onClick={() => {
                  setActiveHotelTokenAction(null);
                  onClearPendingHotelAction?.();
                }}
                className="w-8 h-8 rounded-lg bg-[#f5f0eb] flex items-center justify-center shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {hotelTokenLoading ? (
              <div className="py-8 text-center text-xs text-[#6b7280]">
                <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-[#059669]" />
                Verifying secure hotel link…
              </div>
            ) : (activeHotelTokenAction.kind === "invite" && hotelInviteMeta && !hotelInviteMeta.valid) ||
              (activeHotelTokenAction.kind === "reset" && hotelResetMeta && !hotelResetMeta.valid) ? (
              <div className="space-y-4">
                <div className="rounded-xl border border-[#fecaca] bg-[#fef2f2] p-3.5 text-xs text-[#991b1b] flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    {activeHotelTokenAction.kind === "invite"
                      ? hotelInviteMeta?.error || "Activation invite link is invalid or expired."
                      : hotelResetMeta?.error || "Reset link is invalid or expired."}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setActiveHotelTokenAction(null);
                    onClearPendingHotelAction?.();
                  }}
                  className="w-full rounded-xl bg-[#1a0a00] text-white py-2.5 text-xs font-bold"
                >
                  Close
                </button>
              </div>
            ) : (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  setHotelPinError(null);
                  if (!/^\d{4}$/.test(hotelPinInput)) {
                    setHotelPinError("Enter a valid 4-digit numeric PIN.");
                    return;
                  }
                  if (hotelPinInput !== hotelPinConfirm) {
                    setHotelPinError("Both 4-digit PIN entries must match.");
                    return;
                  }
                  setHotelPinSubmitting(true);
                  try {
                    const res =
                      activeHotelTokenAction.kind === "invite"
                        ? await chatApi.claimAndActivateHotelPin({
                            token: activeHotelTokenAction.token,
                            pin: hotelPinInput,
                            confirmPin: hotelPinConfirm,
                          })
                        : await chatApi.completeHotelPinReset({
                            token: activeHotelTokenAction.token,
                            pin: hotelPinInput,
                            confirmPin: hotelPinConfirm,
                          });

                    setActiveHotelTokenAction(null);
                    onClearPendingHotelAction?.();
                    setHotelSuccessBanner(
                      activeHotelTokenAction.kind === "invite"
                        ? `Room PIN activated for Room ${res.stay.roomNumber}.`
                        : `Room PIN reset successfully for Room ${res.stay.roomNumber}.`,
                    );
                    await refreshConversationsAndSync();
                    setActiveConvId(res.conversationId);
                    await loadConversationMessages(res.conversationId, false);
                  } catch (err) {
                    setHotelPinError((err as Error).message || "Unable to save Room PIN.");
                  } finally {
                    setHotelPinSubmitting(false);
                  }
                }}
                className="space-y-3.5"
              >
                <div className="rounded-xl border border-[#a7f3d0] bg-[#ecfdf5] p-3 text-xs text-[#065f46] space-y-0.5">
                  <div className="font-bold">
                    {activeHotelTokenAction.kind === "invite"
                      ? hotelInviteMeta?.hotelName
                      : hotelResetMeta?.hotelName}
                  </div>
                  <div>
                    Room{" "}
                    <strong>
                      {activeHotelTokenAction.kind === "invite"
                        ? hotelInviteMeta?.roomNumber
                        : hotelResetMeta?.roomNumber}
                    </strong>
                    {(activeHotelTokenAction.kind === "invite"
                      ? hotelInviteMeta?.floorName
                      : hotelResetMeta?.floorName)
                      ? ` · ${
                          activeHotelTokenAction.kind === "invite"
                            ? hotelInviteMeta?.floorName
                            : hotelResetMeta?.floorName
                        }`
                      : ""}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#1a0a00] mb-1">
                    {activeHotelTokenAction.kind === "invite"
                      ? "Create 4-Digit Room PIN"
                      : "New 4-Digit Room PIN"}
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={4}
                    autoComplete="off"
                    value={hotelPinInput}
                    onChange={(e) => setHotelPinInput(e.target.value.replace(/\D/g, "").slice(0, 4))}
                    placeholder="••••"
                    className="w-full rounded-xl border border-[#ede8e3] bg-[#faf9f6] px-3.5 py-2.5 text-center font-mono text-lg tracking-[0.4em] text-[#1a0a00] focus:border-[#059669] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-[#1a0a00] mb-1">
                    Confirm 4-Digit Room PIN
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={4}
                    autoComplete="off"
                    value={hotelPinConfirm}
                    onChange={(e) =>
                      setHotelPinConfirm(e.target.value.replace(/\D/g, "").slice(0, 4))
                    }
                    placeholder="••••"
                    className="w-full rounded-xl border border-[#ede8e3] bg-[#faf9f6] px-3.5 py-2.5 text-center font-mono text-lg tracking-[0.4em] text-[#1a0a00] focus:border-[#059669] focus:outline-none"
                  />
                </div>

                {hotelPinError && (
                  <div className="rounded-xl border border-[#fecaca] bg-[#fef2f2] p-3 text-xs text-[#991b1b] flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{hotelPinError}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={hotelPinSubmitting}
                  className="w-full rounded-xl bg-[#059669] hover:bg-[#047857] text-white py-3 text-sm font-bold disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {hotelPinSubmitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ShieldCheck className="w-4 h-4" />
                  )}
                  {activeHotelTokenAction.kind === "invite" ? "Activate Room PIN" : "Save New Room PIN"}
                </button>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Change Room PIN Modal (inside active hotel thread) */}
      {showChangePinModal && activeConversation?.hotelStay && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl border border-[#ede8e3] bg-white p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <KeyRound className="w-5 h-5 text-[#059669]" />
                <h3 className="text-base font-extrabold text-[#1a0a00]">Change Room PIN</h3>
              </div>
              <button
                type="button"
                disabled={changePinSubmitting}
                onClick={() => setShowChangePinModal(false)}
                className="w-8 h-8 rounded-lg bg-[#f5f0eb] flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-xs text-[#6b7280]">
              {activeConversation.hotelStay.hotelName} · Room{" "}
              <strong>{activeConversation.hotelStay.roomNumber}</strong>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const stay = activeConversation.hotelStay;
                if (!stay) return;
                setChangePinError(null);
                if (!/^\d{4}$/.test(currentRoomPin) || !/^\d{4}$/.test(newRoomPin)) {
                  setChangePinError("Enter your current 4-digit PIN and a valid 4-digit new PIN.");
                  return;
                }
                if (newRoomPin !== confirmNewRoomPin) {
                  setChangePinError("New Room PIN entries do not match.");
                  return;
                }
                setChangePinSubmitting(true);
                try {
                  await chatApi.changeHotelPin(stay.staySessionId, {
                    restaurantId: stay.restaurantId,
                    currentPin: currentRoomPin,
                    newPin: newRoomPin,
                    confirmPin: confirmNewRoomPin,
                  });
                  setShowChangePinModal(false);
                  setHotelSuccessBanner(`Room PIN updated for Room ${stay.roomNumber}.`);
                  await refreshConversationsAndSync();
                  await loadConversationMessages(activeConversation.id, true);
                } catch (err) {
                  setChangePinError((err as Error).message || "Unable to change Room PIN.");
                } finally {
                  setChangePinSubmitting(false);
                }
              }}
              className="space-y-3"
            >
              <div>
                <label className="block text-xs font-semibold text-[#1a0a00] mb-1">
                  Current 4-Digit Room PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={4}
                  autoComplete="off"
                  value={currentRoomPin}
                  onChange={(e) => setCurrentRoomPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                  placeholder="••••"
                  className="w-full rounded-xl border border-[#ede8e3] bg-[#faf9f6] px-3.5 py-2 text-center font-mono text-base tracking-[0.4em] focus:border-[#059669] focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-[#1a0a00] mb-1">
                  New 4-Digit Room PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={4}
                  autoComplete="off"
                  value={newRoomPin}
                  onChange={(e) => setNewRoomPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                  placeholder="••••"
                  className="w-full rounded-xl border border-[#ede8e3] bg-[#faf9f6] px-3.5 py-2 text-center font-mono text-base tracking-[0.4em] focus:border-[#059669] focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-[#1a0a00] mb-1">
                  Confirm New 4-Digit Room PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={4}
                  autoComplete="off"
                  value={confirmNewRoomPin}
                  onChange={(e) =>
                    setConfirmNewRoomPin(e.target.value.replace(/\D/g, "").slice(0, 4))
                  }
                  placeholder="••••"
                  className="w-full rounded-xl border border-[#ede8e3] bg-[#faf9f6] px-3.5 py-2 text-center font-mono text-base tracking-[0.4em] focus:border-[#059669] focus:outline-none"
                />
              </div>

              {changePinError && (
                <div className="rounded-xl border border-[#fecaca] bg-[#fef2f2] p-3 text-xs text-[#991b1b]">
                  {changePinError}
                </div>
              )}

              <button
                type="submit"
                disabled={changePinSubmitting}
                className="w-full rounded-xl bg-[#059669] hover:bg-[#047857] text-white py-2.5 text-sm font-bold disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {changePinSubmitting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <KeyRound className="w-4 h-4" />
                )}
                Update Room PIN
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
