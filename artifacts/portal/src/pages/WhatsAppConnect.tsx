import { useState, useEffect, useRef, useCallback } from "react";
import { Redirect } from "wouter";
import { io, Socket } from "socket.io-client";
import { QRCodeSVG } from "qrcode.react";
import { AppShell } from "@/components/layout/AppShell";
import { useAuth } from "@/contexts/AuthContext";
import {
  Wifi,
  WifiOff,
  Loader2,
  Smartphone,
  CheckCircle2,
  XCircle,
  RefreshCw,
  LogOut,
  AlertTriangle,
  QrCode,
  RotateCcw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { API_BASE, API_ORIGIN, getAuthToken } from "@/lib/api";

function buildAuthHeaders(): Record<string, string> {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export type LifecycleState =
  | "disconnected"
  | "starting"
  | "qr_ready"
  | "waiting_for_scan"
  | "authenticating"
  | "connected"
  | "reconnecting"
  | "session_expired"
  | "error";

type ClientInitState =
  | "idle"
  | "locking_check"
  | "launching_browser"
  | "loading_wa_web"
  | "injecting"
  | "waiting_qr"
  | "ready"
  | "destroying";

interface DiagnosticError {
  code: string;
  message: string;
  recoverable: boolean;
  occurredAt: string;
}

interface WhatsAppDiagnostics {
  restaurantId: number;
  lifecycleState: LifecycleState;
  status: string;
  clientInitState: ClientInitState;
  existingSessionDetected: boolean;
  sessionHasAuthArtifacts?: boolean;
  lockFilesDetected?: boolean;
  qrState: {
    status: "none" | "generating" | "active" | "expired";
    qr: string | null;
    generatedAt: string | null;
    expiresAt: string | null;
  };
  lastHeartbeatAt: string | null;
  lastAttemptAt: string | null;
  lastConnectedAt: string | null;
  lastError: DiagnosticError | null;
  retryAttempt: number;
  maxRetryAttempts: number;
  activeClientPresent: boolean;
  browserConnected: boolean;
}

interface StatusApiResponse {
  success?: boolean;
  restaurantId?: number;
  status?: string;
  lifecycleState?: LifecycleState;
  diagnostics?: WhatsAppDiagnostics;
  lastError?: DiagnosticError | null;
  error?: string;
  code?: string;
  wsToken?: string;
  bridgeReachable?: boolean;
  bridgeStarting?: boolean;
  qr?: string | null;
  generatedAt?: string | null;
  expiresAt?: string | null;
}

const LIFECYCLE_LABEL: Record<LifecycleState, string> = {
  disconnected:     "Disconnected",
  starting:         "Starting WhatsApp client…",
  qr_ready:         "QR Code Ready",
  waiting_for_scan: "Waiting for Scan",
  authenticating:   "Authenticating…",
  connected:        "Connected",
  reconnecting:     "Reconnecting…",
  session_expired:  "Session Expired",
  error:            "Error",
};

const LIFECYCLE_COLOR: Record<LifecycleState, string> = {
  disconnected:     "text-muted-foreground",
  starting:         "text-orange-600",
  qr_ready:         "text-amber-600",
  waiting_for_scan: "text-amber-600",
  authenticating:   "text-blue-600",
  connected:        "text-green-600",
  reconnecting:     "text-orange-600",
  session_expired:  "text-red-600",
  error:            "text-red-600",
};

const INIT_STEP_LABEL: Record<ClientInitState, string> = {
  idle:              "Idle",
  locking_check:     "Checking session locks",
  launching_browser: "Launching browser",
  loading_wa_web:    "Opening WhatsApp Web",
  injecting:         "Syncing session",
  waiting_qr:        "Waiting for QR scan",
  ready:             "Client ready",
  destroying:        "Cleaning up browser",
};

const QR_STATUS_LABEL: Record<"none" | "generating" | "active" | "expired", string> = {
  none:       "None",
  generating: "Generating…",
  active:     "Active",
  expired:    "Expired — refreshing",
};

/** Maps legacy or partial backend responses to the 9-state lifecycle enum. */
export function resolveLifecycleState(data: {
  lifecycleState?: LifecycleState;
  status?: string;
  bridgeStarting?: boolean;
}): LifecycleState {
  if (data.lifecycleState) return data.lifecycleState;
  if (data.bridgeStarting) return "starting";
  switch (data.status) {
    case "connected":
      return "connected";
    case "connecting":
      return "authenticating";
    case "qr_pending":
      return "waiting_for_scan";
    case "initialising":
      return "starting";
    case "auth_failed":
      return "error";
    case "disconnected":
    case "not_initialised":
    default:
      return "disconnected";
  }
}

function isActiveTransitionState(state: LifecycleState): boolean {
  return (
    state === "starting" ||
    state === "qr_ready" ||
    state === "waiting_for_scan" ||
    state === "authenticating" ||
    state === "reconnecting"
  );
}

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

const CLIENT_STARTING_WATCHDOG_MS = 50_000;

export default function WhatsAppConnect() {
  const { user, loading: authLoading } = useAuth();
  const restaurantId = user?.restaurantId;

  const [lifecycleState, setLifecycleState] = useState<LifecycleState>("disconnected");
  const [diagnostics, setDiagnostics] = useState<WhatsAppDiagnostics | null>(null);
  const [bridgeReachable, setBridgeReachable] = useState<boolean | null>(null);
  const [bridgeStarting, setBridgeStarting] = useState(false);
  const [qrString, setQrString] = useState<string | null>(null);
  const [qrExpiresAt, setQrExpiresAt] = useState<string | null>(null);
  const [qrSecondsLeft, setQrSecondsLeft] = useState<number | null>(null);
  const [wsToken, setWsToken] = useState<string | null>(null);
  const [socketConnected, setSocketConnected] = useState(false);
  const [busyAction, setBusyAction] = useState<null | "refresh" | "retry" | "fresh_qr" | "disconnect">(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [actionError, setActionError] = useState<DiagnosticError | null>(null);

  const socketRef = useRef<Socket | null>(null);
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const watchdogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightActionRef = useRef(false);
  const socketAdvancedRef = useRef(false);

  const stopPolling = useCallback(() => {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  }, []);

  const clearStartingWatchdog = useCallback(() => {
    if (watchdogTimerRef.current) {
      clearTimeout(watchdogTimerRef.current);
      watchdogTimerRef.current = null;
    }
  }, []);

  const applyServerSnapshot = useCallback(
    (data: StatusApiResponse) => {
      if (data.wsToken) {
        setWsToken(data.wsToken);
      }
      if (typeof data.bridgeReachable === "boolean") {
        setBridgeReachable(data.bridgeReachable);
      }
      setBridgeStarting(Boolean(data.bridgeStarting));

      const diag = data.diagnostics ?? null;
      if (diag) {
        setDiagnostics(diag);
      }

      const nextState = resolveLifecycleState({
        lifecycleState: diag?.lifecycleState ?? data.lifecycleState,
        status: data.status,
        bridgeStarting: data.bridgeStarting,
      });
      setLifecycleState(nextState);

      const resolvedQr = data.qr ?? diag?.qrState?.qr ?? null;
      const resolvedExp = data.expiresAt ?? diag?.qrState?.expiresAt ?? null;
      if (resolvedQr && (nextState === "qr_ready" || nextState === "waiting_for_scan")) {
        setQrString(resolvedQr);
        setQrExpiresAt(resolvedExp);
      } else if (nextState !== "qr_ready" && nextState !== "waiting_for_scan") {
        setQrString(null);
        setQrExpiresAt(null);
      }

      const serverErr =
        diag?.lastError ??
        data.lastError ??
        (data.error
          ? {
              code: data.code ?? "CONNECTION_ERROR",
              message: data.error,
              recoverable: true,
              occurredAt: new Date().toISOString(),
            }
          : null);

      setActionError(serverErr);

      if (!isActiveTransitionState(nextState) && !data.bridgeStarting) {
        stopPolling();
        clearStartingWatchdog();
      } else if (nextState !== "starting") {
        clearStartingWatchdog();
      }
    },
    [clearStartingWatchdog, stopPolling],
  );

  const fetchStatus = useCallback(async (): Promise<StatusApiResponse | null> => {
    try {
      const r = await fetch(`${API_BASE}/owner/whatsapp/status`, {
        credentials: "include",
        headers: buildAuthHeaders(),
      });
      const data = (await r.json().catch(() => ({}))) as StatusApiResponse;
      applyServerSnapshot(data);

      if (data.bridgeStarting) {
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        retryTimerRef.current = setTimeout(() => {
          void fetchStatus();
        }, 6_000);
      }
      return data;
    } catch {
      setBridgeReachable(false);
      setActionError({
        code: "NETWORK_ERROR",
        message: "Could not reach Bitebend API server to check WhatsApp status.",
        recoverable: true,
        occurredAt: new Date().toISOString(),
      });
      return null;
    }
  }, [applyServerSnapshot]);

  const startPolling = useCallback(() => {
    stopPolling();
    pollIntervalRef.current = setInterval(async () => {
      try {
        const r = await fetch(`${API_BASE}/owner/whatsapp/qr-status`, {
          credentials: "include",
          headers: buildAuthHeaders(),
        });
        const data = (await r.json().catch(() => ({}))) as StatusApiResponse;
        if (!r.ok && !data.error) return;
        applyServerSnapshot(data);
      } catch {
        // Keep polling on transient network blip; watchdog protects against infinite hang
      }
    }, 2_000);
  }, [applyServerSnapshot, stopPolling]);

  const armStartingWatchdog = useCallback(() => {
    clearStartingWatchdog();
    watchdogTimerRef.current = setTimeout(async () => {
      stopPolling();
      const latest = await fetchStatus();
      const stateAfter = latest ? resolveLifecycleState(latest) : "error";
      if (stateAfter === "starting") {
        setLifecycleState("error");
        setActionError({
          code: "CLIENT_STARTUP_TIMEOUT",
          message:
            "WhatsApp client did not produce a QR code or connect within 50 seconds. Saved session data was not deleted. Click Retry Connection, or Disconnect Old Session and Generate New QR.",
          recoverable: true,
          occurredAt: new Date().toISOString(),
        });
      }
    }, CLIENT_STARTING_WATCHDOG_MS);
  }, [clearStartingWatchdog, fetchStatus, stopPolling]);

  // Keep polling synchronized whenever we are in an active transition state
  useEffect(() => {
    if (isActiveTransitionState(lifecycleState) || bridgeStarting) {
      if (!pollIntervalRef.current) {
        startPolling();
      }
      if (lifecycleState === "starting" && !watchdogTimerRef.current) {
        armStartingWatchdog();
      }
    }
  }, [armStartingWatchdog, bridgeStarting, lifecycleState, startPolling]);

  // Live QR expiry countdown
  useEffect(() => {
    if (!qrExpiresAt || !qrString) {
      setQrSecondsLeft(null);
      return;
    }
    const updateCountdown = () => {
      const diffSec = Math.max(0, Math.ceil((new Date(qrExpiresAt).getTime() - Date.now()) / 1000));
      setQrSecondsLeft(diffSec);
    };
    updateCountdown();
    const t = setInterval(updateCountdown, 1_000);
    return () => clearInterval(t);
  }, [qrExpiresAt, qrString]);

  // Initial status fetch
  useEffect(() => {
    if (!restaurantId) return;
    void fetchStatus();
    return () => {
      stopPolling();
      clearStartingWatchdog();
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    };
  }, [restaurantId, fetchStatus, stopPolling, clearStartingWatchdog]);

  // Socket.IO connection with signed tenant token
  useEffect(() => {
    if (!restaurantId || !wsToken) return;

    const socketOrigin = API_ORIGIN || window.location.origin;
    const socket = io(socketOrigin, {
      path: "/whatsapp-bridge/socket.io",
      auth: { token: wsToken },
      query: { restaurantId: String(restaurantId), token: wsToken },
      transports: ["websocket", "polling"],
      reconnectionAttempts: 10,
      withCredentials: true,
    });
    socketRef.current = socket;

    socket.on("connect", () => {
      setSocketConnected(true);
      void fetchStatus();
    });

    socket.on("whatsapp:qr", (payload: { qr: string; generatedAt?: string; expiresAt?: string }) => {
      socketAdvancedRef.current = true;
      setQrString(payload.qr);
      setQrExpiresAt(payload.expiresAt ?? null);
      setLifecycleState("waiting_for_scan");
      setBridgeReachable(true);
      setBridgeStarting(false);
      setActionError(null);
      clearStartingWatchdog();
    });

    socket.on(
      "whatsapp:status",
      (payload: {
        status?: string;
        lifecycleState?: LifecycleState;
        diagnostics?: WhatsAppDiagnostics;
      }) => {
        if (
          payload.lifecycleState === "qr_ready" ||
          payload.lifecycleState === "waiting_for_scan" ||
          payload.lifecycleState === "authenticating" ||
          payload.lifecycleState === "connected"
        ) {
          socketAdvancedRef.current = true;
        }
        applyServerSnapshot({
          status: payload.status,
          lifecycleState: payload.lifecycleState,
          diagnostics: payload.diagnostics,
          bridgeReachable: true,
          bridgeStarting: false,
        });
      },
    );

    socket.on("disconnect", () => {
      setSocketConnected(false);
    });

    socket.on("connect_error", () => {
      setSocketConnected(false);
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
      setSocketConnected(false);
    };
  }, [restaurantId, wsToken, applyServerSnapshot, clearStartingWatchdog, fetchStatus]);

  // ── Recovery Actions ──────────────────────────────────────────────────────────

  const handleRefreshStatus = async () => {
    if (inFlightActionRef.current) return;
    inFlightActionRef.current = true;
    setBusyAction("refresh");
    setConfirmDisconnect(false);
    try {
      const r = await fetch(`${API_BASE}/owner/whatsapp/refresh`, {
        method: "POST",
        credentials: "include",
        headers: buildAuthHeaders(),
      });
      const data = (await r.json().catch(() => ({}))) as StatusApiResponse;
      if (!r.ok && !data.error) {
        setActionError({
          code: "REFRESH_FAILED",
          message: "Failed to refresh WhatsApp status.",
          recoverable: true,
          occurredAt: new Date().toISOString(),
        });
      } else {
        applyServerSnapshot(data);
      }
    } catch {
      setBridgeReachable(false);
      setActionError({
        code: "BRIDGE_UNREACHABLE",
        message: "Could not reach the WhatsApp service to refresh status.",
        recoverable: true,
        occurredAt: new Date().toISOString(),
      });
    } finally {
      inFlightActionRef.current = false;
      setBusyAction(null);
    }
  };

  const handleConnectMode = async (mode: "resume" | "fresh_qr") => {
    if (inFlightActionRef.current) return;
    inFlightActionRef.current = true;
    socketAdvancedRef.current = false;
    setBusyAction(mode === "fresh_qr" ? "fresh_qr" : "retry");
    setConfirmDisconnect(false);
    setActionError(null);
    setQrString(null);
    setQrExpiresAt(null);
    setLifecycleState("starting");
    armStartingWatchdog();
    startPolling();

    try {
      const r = await fetch(`${API_BASE}/owner/whatsapp/connect`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          ...buildAuthHeaders(),
        },
        body: JSON.stringify({ mode }),
      });
      const data = (await r.json().catch(() => ({}))) as StatusApiResponse;

      if (!r.ok || data.success === false) {
        stopPolling();
        clearStartingWatchdog();
        applyServerSnapshot({
          ...data,
          lifecycleState: data.diagnostics?.lifecycleState ?? (r.status === 409 ? "connected" : "error"),
          error: data.error ?? "Failed to start WhatsApp connection.",
          code: data.code ?? "CONNECT_FAILED",
        });
      } else {
        const resolved = resolveLifecycleState(data);
        if (socketAdvancedRef.current && resolved === "starting") {
          if (data.diagnostics) setDiagnostics(data.diagnostics);
        } else {
          applyServerSnapshot(data);
        }
      }
    } catch {
      stopPolling();
      clearStartingWatchdog();
      setLifecycleState("error");
      setActionError({
        code: "BRIDGE_UNREACHABLE",
        message: "Could not reach the WhatsApp service. Please verify the Bridge is running and try again.",
        recoverable: true,
        occurredAt: new Date().toISOString(),
      });
    } finally {
      inFlightActionRef.current = false;
      setBusyAction(null);
    }
  };

  const handleDisconnectOldSession = async () => {
    if (inFlightActionRef.current) return;
    inFlightActionRef.current = true;
    setBusyAction("disconnect");
    setConfirmDisconnect(false);
    stopPolling();
    clearStartingWatchdog();

    try {
      const r = await fetch(`${API_BASE}/owner/whatsapp/disconnect`, {
        method: "POST",
        credentials: "include",
        headers: buildAuthHeaders(),
      });
      const data = (await r.json().catch(() => ({}))) as StatusApiResponse;
      if (!r.ok) {
        setActionError({
          code: data.code ?? "DISCONNECT_FAILED",
          message: data.error ?? "Failed to disconnect WhatsApp session cleanly.",
          recoverable: true,
          occurredAt: new Date().toISOString(),
        });
        await fetchStatus();
      } else {
        setQrString(null);
        setQrExpiresAt(null);
        setActionError(null);
        applyServerSnapshot(data);
      }
    } catch {
      setActionError({
        code: "BRIDGE_UNREACHABLE",
        message: "Could not reach WhatsApp service to disconnect the session.",
        recoverable: true,
        occurredAt: new Date().toISOString(),
      });
    } finally {
      inFlightActionRef.current = false;
      setBusyAction(null);
    }
  };

  if (!authLoading && !user) {
    return <Redirect to="/restaurant/auth" />;
  }

  const hasSavedSession = Boolean(diagnostics?.existingSessionDetected);
  const isConnected = lifecycleState === "connected";
  const isQrActive = (lifecycleState === "qr_ready" || lifecycleState === "waiting_for_scan") && Boolean(qrString);
  const isStarting = lifecycleState === "starting" || bridgeStarting;
  const isAuthenticating = lifecycleState === "authenticating";
  const isReconnecting = lifecycleState === "reconnecting";
  const isExpiredOrError = lifecycleState === "session_expired" || lifecycleState === "error";
  const canGenerateFreshQr = !isConnected && !isAuthenticating;
  const canDisconnectOld = isConnected || hasSavedSession || isExpiredOrError || isStarting || isQrActive;
  const isBusy = busyAction !== null;

  return (
    <AppShell>
      <div className="p-4 sm:p-6 max-w-3xl mx-auto space-y-5">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-foreground">WhatsApp Connection</h1>
            <p className="text-muted-foreground mt-1 text-sm">
              Connect and monitor your restaurant&apos;s WhatsApp session for customer updates and payment receipts.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleRefreshStatus()}
            disabled={isBusy}
            data-testid="wa-refresh-btn"
          >
            {busyAction === "refresh" ? (
              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
            ) : (
              <RefreshCw className="w-4 h-4 mr-2" />
            )}
            Refresh Status
          </Button>
        </div>

        {/* Status Card */}
        <div
          className="rounded-xl border border-border bg-card p-5 flex flex-wrap items-center gap-4"
          data-testid="wa-status-card"
        >
          <div
            className={`flex-shrink-0 rounded-full p-2.5 ${
              isConnected
                ? "bg-green-50"
                : isExpiredOrError
                  ? "bg-red-50"
                  : "bg-muted"
            }`}
          >
            {isConnected ? (
              <Wifi className="w-6 h-6 text-green-600" />
            ) : isStarting || isAuthenticating || isReconnecting ? (
              <Loader2 className="w-6 h-6 text-orange-500 animate-spin" />
            ) : (
              <WifiOff className="w-6 h-6 text-muted-foreground" />
            )}
          </div>

          <div className="flex-1 min-w-0">
            <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">
              Connection State
            </p>
            <p
              className={`text-base font-semibold ${LIFECYCLE_COLOR[lifecycleState]}`}
              data-testid="wa-lifecycle-label"
            >
              {LIFECYCLE_LABEL[lifecycleState]}
            </p>
            {diagnostics?.clientInitState && diagnostics.clientInitState !== "idle" && (
              <p className="text-xs text-muted-foreground mt-0.5">
                Step: {INIT_STEP_LABEL[diagnostics.clientInitState] ?? diagnostics.clientInitState}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isConnected && (
              <span className="inline-flex items-center gap-1.5 text-xs text-green-700 font-medium bg-green-50 border border-green-200 px-2.5 py-1 rounded-full">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Active
              </span>
            )}
            {lifecycleState === "session_expired" && (
              <span className="inline-flex items-center gap-1.5 text-xs text-red-700 font-medium bg-red-50 border border-red-200 px-2.5 py-1 rounded-full">
                <AlertTriangle className="w-3.5 h-3.5" />
                Session Expired
              </span>
            )}
            {lifecycleState === "error" && (
              <span className="inline-flex items-center gap-1.5 text-xs text-red-700 font-medium bg-red-50 border border-red-200 px-2.5 py-1 rounded-full">
                <XCircle className="w-3.5 h-3.5" />
                Action Required
              </span>
            )}
            <span className="text-xs text-muted-foreground bg-muted px-2.5 py-1 rounded-full">
              {socketConnected ? "Live updates" : "REST sync"}
            </span>
          </div>
        </div>

        {/* Saved session detected hint on Disconnected */}
        {lifecycleState === "disconnected" && hasSavedSession && (
          <div
            className="rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-sm px-4 py-3 flex items-start gap-2.5"
            data-testid="wa-saved-session-notice"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0 text-amber-600" />
            <div>
              <p className="font-semibold">Saved WhatsApp session found on server</p>
              <p className="mt-0.5 text-amber-800">
                Click <strong>Retry Connection</strong> to resume without scanning a QR code. If you unlinked this device from WhatsApp on your phone, click <strong>Disconnect Old Session</strong> and then <strong>Generate New QR</strong>.
              </p>
            </div>
          </div>
        )}

        {/* Last Error Banner */}
        {actionError && (
          <div
            className="rounded-lg bg-red-50 border border-red-200 text-red-800 text-sm px-4 py-3 flex items-start gap-2.5"
            data-testid="wa-error-banner"
          >
            <XCircle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
            <div className="min-w-0">
              <p className="font-semibold">{actionError.code.replace(/_/g, " ")}</p>
              <p className="mt-0.5 text-red-700 break-words">{actionError.message}</p>
            </div>
          </div>
        )}

        {/* QR Code Panel */}
        {isQrActive && qrString && (
          <div
            className="rounded-xl border border-border bg-card p-6 flex flex-col items-center gap-4"
            data-testid="wa-qr-panel"
          >
            <div className="flex items-center gap-2 text-amber-700 font-semibold text-sm">
              <Smartphone className="w-4 h-4" />
              Scan with WhatsApp on your phone
            </div>
            <div className="p-4 bg-white rounded-xl border border-border shadow-sm">
              <QRCodeSVG value={qrString} size={220} />
            </div>
            <ol className="text-sm text-muted-foreground space-y-1 list-decimal list-inside text-left w-full max-w-xs">
              <li>Open WhatsApp on your phone</li>
              <li>Tap <strong>Menu</strong> (⋮) → <strong>Linked Devices</strong></li>
              <li>Tap <strong>Link a Device</strong></li>
              <li>Point your phone at this QR code</li>
            </ol>
            <p className="text-xs text-muted-foreground">
              {qrSecondsLeft !== null && qrSecondsLeft > 0
                ? `QR expires in ${qrSecondsLeft}s. A refreshed QR will load automatically.`
                : "Refreshing QR code…"}
            </p>
          </div>
        )}

        {/* Starting / Authenticating / Reconnecting spinner */}
        {(isStarting || isAuthenticating || isReconnecting) && !isQrActive && (
          <div
            className="rounded-xl border border-border bg-card p-6 flex flex-col items-center gap-2.5 text-center"
            data-testid="wa-pending-panel"
          >
            <Loader2 className="w-8 h-8 text-orange-500 animate-spin" />
            <p className="text-sm font-medium text-foreground">
              {bridgeStarting
                ? "WhatsApp service is booting…"
                : isStarting
                  ? "Starting WhatsApp client…"
                  : isAuthenticating
                    ? "Authenticated — syncing WhatsApp session…"
                    : `Reconnecting WhatsApp (attempt ${diagnostics?.retryAttempt ?? 1}/${diagnostics?.maxRetryAttempts ?? 5})…`}
            </p>
            <p className="text-xs text-muted-foreground">
              {diagnostics?.clientInitState && diagnostics.clientInitState !== "idle"
                ? `${INIT_STEP_LABEL[diagnostics.clientInitState] ?? diagnostics.clientInitState} · `
                : ""}
              Bounded 45-second startup timeout protects against stuck sessions.
            </p>
          </div>
        )}

        {/* Connected Panel */}
        {isConnected && (
          <div className="rounded-xl border border-green-200 bg-green-50 p-5 flex items-start gap-3">
            <CheckCircle2 className="w-5 h-5 text-green-600 mt-0.5 shrink-0" />
            <div>
              <p className="text-sm font-semibold text-green-800">WhatsApp is connected</p>
              <p className="text-sm text-green-700 mt-0.5">
                Order confirmations, Room PIN invitations, and payment screenshot matching are active.
              </p>
            </div>
          </div>
        )}

        {/* Operator Recovery Actions */}
        <div className="space-y-3">
          <div className="flex flex-wrap gap-3">
            {!isConnected && !isStarting && !isAuthenticating && !isQrActive && (
              <Button
                onClick={() => void handleConnectMode("resume")}
                disabled={isBusy}
                className="bg-green-600 hover:bg-green-700 text-white"
                data-testid="wa-retry-btn"
              >
                {busyAction === "retry" ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : (
                  <RotateCcw className="w-4 h-4 mr-2" />
                )}
                {hasSavedSession || isExpiredOrError ? "Retry Connection" : "Connect WhatsApp"}
              </Button>
            )}

            {canGenerateFreshQr && (hasSavedSession || isExpiredOrError || isQrActive || lifecycleState === "disconnected") && (
              <Button
                variant="outline"
                onClick={() => void handleConnectMode("fresh_qr")}
                disabled={isBusy}
                data-testid="wa-fresh-qr-btn"
              >
                {busyAction === "fresh_qr" ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : (
                  <QrCode className="w-4 h-4 mr-2" />
                )}
                {isQrActive ? "Regenerate QR" : "Generate New QR"}
              </Button>
            )}

            {canDisconnectOld && !confirmDisconnect && (
              <Button
                variant="outline"
                onClick={() => setConfirmDisconnect(true)}
                disabled={isBusy}
                className="text-red-600 border-red-200 hover:bg-red-50"
                data-testid="wa-disconnect-btn"
              >
                <LogOut className="w-4 h-4 mr-2" />
                Disconnect Old Session
              </Button>
            )}
          </div>

          {confirmDisconnect && (
            <div
              className="rounded-lg border border-red-200 bg-red-50 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              data-testid="wa-disconnect-confirm"
            >
              <p className="text-xs sm:text-sm text-red-800">
                This will log out the browser session cleanly and delete saved session files for your restaurant so you can link a new QR.
              </p>
              <div className="flex items-center gap-2 shrink-0">
                <Button
                  size="sm"
                  variant="destructive"
                  onClick={() => void handleDisconnectOldSession()}
                  disabled={isBusy}
                  data-testid="wa-disconnect-confirm-yes"
                >
                  {busyAction === "disconnect" && <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />}
                  Confirm Disconnect
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setConfirmDisconnect(false)}
                  disabled={isBusy}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </div>

        {/* Diagnostic Details Card */}
        <div
          className="rounded-xl border border-border bg-card p-5 space-y-3"
          data-testid="wa-diagnostics-card"
        >
          <p className="text-sm font-semibold text-foreground">Session &amp; Connection Diagnostics</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
            <div className="rounded-lg bg-muted/40 px-3 py-2">
              <p className="text-xs text-muted-foreground">Connection State</p>
              <p className="font-medium text-foreground">{LIFECYCLE_LABEL[lifecycleState]}</p>
            </div>
            <div className="rounded-lg bg-muted/40 px-3 py-2">
              <p className="text-xs text-muted-foreground">Client Initialization</p>
              <p className="font-medium text-foreground">
                {diagnostics?.clientInitState
                  ? INIT_STEP_LABEL[diagnostics.clientInitState] ?? diagnostics.clientInitState
                  : "Idle"}
              </p>
            </div>
            <div className="rounded-lg bg-muted/40 px-3 py-2">
              <p className="text-xs text-muted-foreground">Saved Session Detected</p>
              <p className="font-medium text-foreground" data-testid="wa-diag-saved-session">
                {diagnostics ? (diagnostics.existingSessionDetected ? "Yes" : "No") : "Unknown"}
                {diagnostics?.lockFilesDetected ? " (stale lock detected)" : ""}
              </p>
            </div>
            <div className="rounded-lg bg-muted/40 px-3 py-2">
              <p className="text-xs text-muted-foreground">QR Generation State</p>
              <p className="font-medium text-foreground" data-testid="wa-diag-qr-state">
                {diagnostics?.qrState
                  ? QR_STATUS_LABEL[diagnostics.qrState.status]
                  : isQrActive
                    ? "Active"
                    : "None"}
              </p>
            </div>
            <div className="rounded-lg bg-muted/40 px-3 py-2">
              <p className="text-xs text-muted-foreground">Last Successful Heartbeat</p>
              <p className="font-medium text-foreground">{formatTimestamp(diagnostics?.lastHeartbeatAt)}</p>
            </div>
            <div className="rounded-lg bg-muted/40 px-3 py-2">
              <p className="text-xs text-muted-foreground">Last Connection Attempt</p>
              <p className="font-medium text-foreground">{formatTimestamp(diagnostics?.lastAttemptAt)}</p>
            </div>
            <div className="rounded-lg bg-muted/40 px-3 py-2">
              <p className="text-xs text-muted-foreground">Last Successful Connection</p>
              <p className="font-medium text-foreground">{formatTimestamp(diagnostics?.lastConnectedAt)}</p>
            </div>
            <div className="rounded-lg bg-muted/40 px-3 py-2">
              <p className="text-xs text-muted-foreground">Bridge Service Reachable</p>
              <p className="font-medium text-foreground">
                {bridgeReachable === null ? "Checking…" : bridgeReachable ? "Reachable" : "Unreachable"}
              </p>
            </div>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
