import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { ChatCryptoSession } from "./crypto/e2eeClient";
import {
  chatApi,
  type BootstrapResponse,
  type HotelInvitePreview,
} from "./lib/api";
import { ActivationFlow } from "./components/ActivationFlow";
import { ChatWorkspace } from "./components/ChatWorkspace";

export interface PendingHotelAction {
  kind: "invite" | "reset";
  token: string;
}

const PENDING_HOTEL_STORAGE_KEY = "bb_chat_pending_hotel_action";

function capturePendingHotelActionFromLocation(): PendingHotelAction | null {
  try {
    const pathname = window.location.pathname.replace(/\/+$/, "");
    const params = new URLSearchParams(window.location.search);
    const token = params.get("token")?.trim() ?? "";

    if ((pathname === "/hotel-invite" || pathname === "/hotel-reset") && token.length >= 16) {
      const action: PendingHotelAction = {
        kind: pathname === "/hotel-invite" ? "invite" : "reset",
        token,
      };
      sessionStorage.setItem(PENDING_HOTEL_STORAGE_KEY, JSON.stringify(action));
      // Scrub sensitive raw token from address bar & history immediately
      window.history.replaceState({}, "", "/");
      return action;
    }

    const stored = sessionStorage.getItem(PENDING_HOTEL_STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored) as Partial<PendingHotelAction>;
      if (
        (parsed.kind === "invite" || parsed.kind === "reset") &&
        typeof parsed.token === "string" &&
        parsed.token.length >= 16
      ) {
        return { kind: parsed.kind, token: parsed.token };
      }
    }
  } catch {
    // Ignore storage/URL parse failures
  }
  return null;
}

export function App() {
  const [loading, setLoading] = useState(true);
  const [bootstrap, setBootstrap] = useState<BootstrapResponse>({ state: "NO_HANDOFF" });
  const [cryptoSession, setCryptoSession] = useState<ChatCryptoSession | null>(null);
  const [keyEvictionReason, setKeyEvictionReason] = useState<string | null>(null);
  const [pendingHotelAction, setPendingHotelAction] = useState<PendingHotelAction | null>(() =>
    capturePendingHotelActionFromLocation(),
  );
  const [invitePreview, setInvitePreview] = useState<HotelInvitePreview | null>(null);

  const clearPendingHotelAction = useCallback(() => {
    try {
      sessionStorage.removeItem(PENDING_HOTEL_STORAGE_KEY);
    } catch {
      // Ignore storage error
    }
    setPendingHotelAction(null);
    setInvitePreview(null);
  }, []);

  const isAuthenticatedWorkspace =
    !loading &&
    bootstrap.state === "AUTHENTICATED" &&
    Boolean(bootstrap.account) &&
    Boolean(cryptoSession) &&
    !keyEvictionReason;

  useEffect(() => {
    if (loading || isAuthenticatedWorkspace || !pendingHotelAction || pendingHotelAction.kind !== "invite") {
      setInvitePreview(null);
      return;
    }
    let cancelled = false;
    void chatApi
      .getHotelInvitePreview(pendingHotelAction.token)
      .then((res) => {
        if (!cancelled) setInvitePreview(res);
      })
      .catch((err) => {
        if (!cancelled) {
          const e = err as { status?: number; code?: string; message?: string };
          setInvitePreview({
            valid: false,
            status: e.status,
            code: e.code,
            error: e.message || "Activation link is invalid or expired.",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [loading, isAuthenticatedWorkspace, pendingHotelAction]);

  const loadBootstrap = useCallback(async () => {
    setLoading(true);
    setKeyEvictionReason(null);
    setCryptoSession(null);

    try {
      let state = await chatApi.bootstrap();

      if (state.state === "HANDOFF_READY") {
        try {
          state = await chatApi.exchangeHandoff();
        } catch (err) {
          // Graceful fallback: if exchange failed or already consumed, fall back cleanly
          state = await chatApi.bootstrap();
          if (state.state === "HANDOFF_READY") {
            state = { state: "NO_HANDOFF" };
          }
          console.warn("[chat-handoff] Fallback to clean state:", (err as Error).message);
        }
      }

      setBootstrap(state);

      if (
        (state.state === "AUTHENTICATED" || state.state === "AUTHENTICATED_WITH_PENDING_HANDOFF") &&
        state.account &&
        state.currentDevice
      ) {
        try {
          const opened = await ChatCryptoSession.openExisting(
            state.account.id,
            state.currentDevice.matrixDeviceId,
          );
          setCryptoSession(opened);
        } catch (err) {
          setKeyEvictionReason(
            (err as Error).message || "Local encryption keys could not be found in this browser.",
          );
        }
      }
    } catch {
      setBootstrap({ state: "NO_HANDOFF" });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  if (loading) {
    return (
      <div className="min-h-dvh bg-[#faf9f6] flex items-center justify-center">
        <div className="flex items-center gap-2.5 text-sm font-semibold text-[#1a0a00]">
          <Loader2 className="w-5 h-5 animate-spin text-[#059669]" />
          <span>Initializing encrypted session…</span>
        </div>
      </div>
    );
  }

  if (
    bootstrap.state === "AUTHENTICATED" &&
    bootstrap.account &&
    cryptoSession &&
    !keyEvictionReason
  ) {
    return (
      <ChatWorkspace
        account={bootstrap.account}
        cryptoSession={cryptoSession}
        onLoggedOut={loadBootstrap}
        pendingHotelAction={pendingHotelAction}
        onClearPendingHotelAction={clearPendingHotelAction}
      />
    );
  }

  return (
    <ActivationFlow
      bootstrap={bootstrap}
      keyEvictionReason={keyEvictionReason}
      pendingHotelAction={pendingHotelAction}
      invitePreview={invitePreview}
      onClearPendingHotelAction={clearPendingHotelAction}
      onAuthenticated={(acc, sess) => {
        setKeyEvictionReason(null);
        setCryptoSession(sess);
        setBootstrap({
          state: "AUTHENTICATED",
          account: acc,
          currentDevice: { id: "local", matrixDeviceId: sess.matrixDeviceId },
        });
      }}
      onRefreshBootstrap={loadBootstrap}
    />
  );
}

export default App;
