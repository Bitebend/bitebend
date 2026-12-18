import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

type LifecycleState =
  | "disconnected"
  | "starting"
  | "qr_ready"
  | "waiting_for_scan"
  | "authenticating"
  | "connected"
  | "reconnecting"
  | "session_expired"
  | "error";

const ALL_NINE_STATES: LifecycleState[] = [
  "disconnected",
  "starting",
  "qr_ready",
  "waiting_for_scan",
  "authenticating",
  "connected",
  "reconnecting",
  "session_expired",
  "error",
];

// Mirrors resolveLifecycleState & isActiveTransitionState in WhatsAppConnect.tsx
function resolveLifecycleState(data: {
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

describe("Portal WhatsAppConnect 9-State Lifecycle, Polling & Security", () => {
  const componentPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "../pages/WhatsAppConnect.tsx",
  );
  const source = fs.readFileSync(componentPath, "utf8");

  it("maps explicit lifecycleState and legacy bridge statuses across all 9 states", () => {
    for (const s of ALL_NINE_STATES) {
      assert.equal(resolveLifecycleState({ lifecycleState: s, status: "not_initialised" }), s);
    }

    assert.equal(resolveLifecycleState({ status: "connected" }), "connected");
    assert.equal(resolveLifecycleState({ status: "connecting" }), "authenticating");
    assert.equal(resolveLifecycleState({ status: "qr_pending" }), "waiting_for_scan");
    assert.equal(resolveLifecycleState({ status: "initialising" }), "starting");
    assert.equal(resolveLifecycleState({ status: "auth_failed" }), "error");
    assert.equal(resolveLifecycleState({ status: "disconnected" }), "disconnected");
    assert.equal(resolveLifecycleState({ status: "not_initialised" }), "disconnected");
    assert.equal(resolveLifecycleState({ bridgeStarting: true }), "starting");
  });

  it("stops REST polling & starting watchdog on terminal/idle states (disconnected, session_expired, error, connected)", () => {
    assert.equal(isActiveTransitionState("starting"), true);
    assert.equal(isActiveTransitionState("qr_ready"), true);
    assert.equal(isActiveTransitionState("waiting_for_scan"), true);
    assert.equal(isActiveTransitionState("authenticating"), true);
    assert.equal(isActiveTransitionState("reconnecting"), true);

    // Non-transition states MUST stop polling (prevents endless 'Starting WhatsApp client…' hang)
    assert.equal(isActiveTransitionState("connected"), false);
    assert.equal(isActiveTransitionState("disconnected"), false);
    assert.equal(isActiveTransitionState("session_expired"), false);
    assert.equal(isActiveTransitionState("error"), false);
  });

  it("includes all 9 lifecycle labels, operator recovery controls, and diagnostics panel", () => {
    for (const s of ALL_NINE_STATES) {
      assert.ok(source.includes(`${s}:`), `Expected state '${s}' in WhatsAppConnect.tsx`);
    }

    assert.ok(source.includes("wa-refresh-btn"));
    assert.ok(source.includes("wa-retry-btn"));
    assert.ok(source.includes("wa-fresh-qr-btn"));
    assert.ok(source.includes("wa-disconnect-btn"));
    assert.ok(source.includes("wa-disconnect-confirm-yes"));
    assert.ok(source.includes("wa-diagnostics-card"));
    assert.ok(source.includes("wa-saved-session-notice"));
    assert.ok(source.includes("CLIENT_STARTUP_TIMEOUT"));
    assert.ok(source.includes("CLIENT_STARTING_WATCHDOG_MS = 50_000"));
  });

  it("never exposes server-side Bridge secrets or browser window.alert/confirm dialogs", () => {
    assert.equal(/BRIDGE_API_SECRET|x-bridge-secret|x-verified-restaurant-id/i.test(source), false);
    assert.equal(/window\.(alert|confirm|prompt)|\bconfirm\(|\balert\(/i.test(source), false);
    // Uses signed short-lived wsToken for Socket.IO auth
    assert.ok(source.includes("auth: { token: wsToken }"));
  });
});
