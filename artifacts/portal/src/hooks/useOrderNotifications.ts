import { useEffect, useRef } from "react";
import { useToast } from "@/hooks/use-toast";
import { API_BASE, getAuthToken } from "@/lib/api";
import { formatSingleTableLabel } from "@/lib/tableLabel";

interface OrderEvent {
  id: number;
  customerName: string | null;
  tableNumber: string | null;
  total: number;
  itemCount: number;
}

interface ScreenshotEvent {
  orderId: number;
  customerPhone: string;
  customerName: string | null;
  total: number;
}

export interface SessionScreenshotEvent {
  sessionId: number;
  billId: number;
  tableNumber: string;
  billNumber: string;
  total: number;
  customerPhone: string;
}

export interface ScreenshotInboxReceivedEvent {
  inboxId: number;
  matchStatus: "matched" | "unmatched" | "ambiguous";
  receivedAt: string;
  isDuplicate?: boolean;
}

function playNotificationSound(): void {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.type = "sine";
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(660, ctx.currentTime + 0.15);

    gain.gain.setValueAtTime(0.35, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.5);

    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.5);
    osc.onended = () => void ctx.close();
  } catch {
    // Browser autoplay / AudioContext policy may block sound.
  }
}

interface UseOrderNotificationsOptions {
  enabled: boolean;
  onNewOrder?: () => void;
  onSessionScreenshotReceived?: (sessionId: number) => void;
  /** Called when an unmatched/ambiguous screenshot arrives in the inbox */
  onScreenshotInboxReceived?: () => void;
}

function parseEventData<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function useOrderNotifications({
  enabled,
  onNewOrder,
  onSessionScreenshotReceived,
  onScreenshotInboxReceived,
}: UseOrderNotificationsOptions): void {
  const { toast } = useToast();

  const abortRef = useRef<AbortController | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryDelayRef = useRef(1000);
  const stoppedRef = useRef(false);

  const onNewOrderRef = useRef(onNewOrder);
  const onSessionScreenshotRef = useRef(onSessionScreenshotReceived);
  const onScreenshotInboxRef = useRef(onScreenshotInboxReceived);
  useEffect(() => {
    onNewOrderRef.current = onNewOrder;
  }, [onNewOrder]);

  useEffect(() => {
    onSessionScreenshotRef.current = onSessionScreenshotReceived;
  }, [onSessionScreenshotReceived]);

  useEffect(() => {
    onScreenshotInboxRef.current = onScreenshotInboxReceived;
  }, [onScreenshotInboxReceived]);

  useEffect(() => {
    if (!enabled) return;

    stoppedRef.current = false;

    const clearRetry = () => {
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };

    const scheduleReconnect = () => {
      if (stoppedRef.current || retryTimerRef.current !== null) return;

      const delay = retryDelayRef.current;
      retryDelayRef.current = Math.min(delay * 2, 30_000);

      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        void connect();
      }, delay);
    };

    const handleSseEvent = (eventName: string, rawData: string) => {
      retryDelayRef.current = 1000;

      if (eventName === "new-order") {
        const order = parseEventData<OrderEvent>(rawData);
        if (!order) return;

        playNotificationSound();

        const table = order.tableNumber
          ? formatSingleTableLabel(order.tableNumber)
          : "Take-away";
        const name = order.customerName ? ` · ${order.customerName}` : "";
        const amount = `₹${Number(order.total).toLocaleString("en-IN")}`;

        toast({
          title: "New Order!",
          description: `${table}${name} — ${order.itemCount} item${
            order.itemCount !== 1 ? "s" : ""
          } — ${amount}`,
        });

        onNewOrderRef.current?.();
      } else if (eventName === "screenshot-received") {
        const data = parseEventData<ScreenshotEvent>(rawData);
        if (!data) return;

        playNotificationSound();

        const name = data.customerName ? ` · ${data.customerName}` : "";
        const amount = `₹${Number(data.total).toLocaleString("en-IN")}`;

        toast({
          title: "📸 Payment Screenshot Received",
          description: `Order #${data.orderId}${name} — ${amount} via WhatsApp`,
        });

        onNewOrderRef.current?.();
      } else if (eventName === "session-screenshot-received") {
        const data = parseEventData<SessionScreenshotEvent>(rawData);
        if (!data) return;

        playNotificationSound();

        const tableLabel = formatSingleTableLabel(data.tableNumber);
        toast({
          title: "📸 Payment Screenshot Received",
          description: `${tableLabel} — ${data.billNumber} — ₹${Number(
            data.total,
          ).toLocaleString("en-IN")}`,
        });

        onSessionScreenshotRef.current?.(data.sessionId);
        onNewOrderRef.current?.();
      } else if (eventName === "screenshot-inbox-received") {
        const data = parseEventData<ScreenshotInboxReceivedEvent>(rawData);
        if (!data) return;

        playNotificationSound();

        if (data.matchStatus === "matched") {
          toast({
            title: "📸 Payment Screenshot Received",
            description: data.isDuplicate
              ? "Duplicate screenshot received and retained in the inbox"
              : "Payment screenshot matched successfully",
          });
        } else {
          const label = data.matchStatus === "ambiguous" ? "Ambiguous" : "Unmatched";
          toast({
            title: data.isDuplicate ? "📸 Duplicate Payment Screenshot" : "⚠️ Payment Screenshot Needs Review",
            description: `${label} screenshot received — manual review required`,
          });
        }

        onScreenshotInboxRef.current?.();
      }
    };

    async function connect() {
      if (stoppedRef.current) return;

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      const token = getAuthToken();
      const headers: Record<string, string> = {
        Accept: "text/event-stream",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };

      try {
        const res = await fetch(`${API_BASE}/owner/orders/stream`, {
          method: "GET",
          credentials: "include",
          headers,
          signal: controller.signal,
        });

        if (res.status === 401 || res.status === 403) {
          // Stop retry loop cleanly when unauthenticated/unauthorized
          return;
        }

        if (!res.ok || !res.body) {
          scheduleReconnect();
          return;
        }

        retryDelayRef.current = 1000;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!stoppedRef.current) {
          const { value, done } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          // Normalize CRLF -> LF for SSE frame splitting
          buffer = buffer.replace(/\r\n/g, "\n");

          let sepIdx: number;
          while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
            const rawFrame = buffer.slice(0, sepIdx);
            buffer = buffer.slice(sepIdx + 2);

            let eventName = "message";
            const dataLines: string[] = [];
            for (const line of rawFrame.split("\n")) {
              if (!line || line.startsWith(":")) continue;
              if (line.startsWith("event:")) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).trimStart());
              }
            }

            if (dataLines.length > 0) {
              handleSseEvent(eventName, dataLines.join("\n"));
            }
          }
        }

        if (!stoppedRef.current && !controller.signal.aborted) {
          scheduleReconnect();
        }
      } catch {
        if (!stoppedRef.current && !controller.signal.aborted) {
          scheduleReconnect();
        }
      }
    }

    void connect();

    return () => {
      stoppedRef.current = true;
      clearRetry();
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [enabled, toast]);
}
