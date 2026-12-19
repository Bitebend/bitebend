import crypto from "node:crypto";
import { sha256Hex } from "./crypto";
import { logger } from "./logger";
import { getChatInternalHmacSecret } from "./securityConfig";

export interface HandoffVerificationResult {
  valid: boolean;
  code?: string;
  handoffId?: string;
  restaurantId?: number;
  customerName?: string;
  customerPhone?: string;
  issuedAt?: string;
}

const PRODUCTION_API_SERVER_URL = "https://api.bitebend.in";

function isAiStudioEnv(): boolean {
  return Boolean(process.env["APPLET_ID"] || process.env["DEFAULT_APP_PORT"]);
}

function isExternalProductionEnv(): boolean {
  return process.env["NODE_ENV"] === "production" && !isAiStudioEnv();
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h.endsWith(".localhost") ||
    h.endsWith(".internal") ||
    h.endsWith(".local")
  ) {
    return true;
  }
  if (h.startsWith("10.") || h.startsWith("192.168.") || h.startsWith("169.254.")) {
    return true;
  }
  if (h.startsWith("172.")) {
    const octet = Number(h.split(".")[1]);
    if (Number.isInteger(octet) && octet >= 16 && octet <= 31) return true;
  }
  return false;
}

export function normalizeInternalServiceUrl(raw: string | undefined): {
  url: string;
  isPrivateOrLocal: boolean;
} | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    const hostPart = candidate.split("/")[0]?.split(":")[0] ?? "";
    const scheme = isPrivateOrLocalHostname(hostPart) ? "http" : "https";
    candidate = `${scheme}://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const isPrivateOrLocal = isPrivateOrLocalHostname(parsed.hostname);
  // Enforce HTTPS for public hosts (especially *.bitebend.in) to protect S2S HMAC & PIN payloads
  const protocol = !isPrivateOrLocal ? "https:" : parsed.protocol;
  const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\/api$/i, "");
  return {
    url: `${protocol}//${parsed.host}${cleanPath}`,
    isPrivateOrLocal,
  };
}

export function resolveApiServerCandidates(): string[] {
  const candidates: string[] = [];
  const pushUnique = (u: string) => {
    if (!candidates.includes(u)) candidates.push(u);
  };

  const explicitRaw =
    process.env["API_SERVER_INTERNAL_URL"]?.trim() ||
    process.env["API_SERVER_URL"]?.trim();
  const normalizedExplicit = normalizeInternalServiceUrl(explicitRaw);

  if (normalizedExplicit) {
    pushUnique(normalizedExplicit.url);
    // In live external production (outside Vitest), if an operator left a local/private
    // internal URL that is unreachable across separate services, allow fallback to public HTTPS API.
    if (
      isExternalProductionEnv() &&
      !process.env["VITEST"] &&
      normalizedExplicit.isPrivateOrLocal
    ) {
      pushUnique(PRODUCTION_API_SERVER_URL);
    }
    return candidates;
  }

  if (isExternalProductionEnv()) {
    pushUnique(PRODUCTION_API_SERVER_URL);
    return candidates;
  }

  const localPort = process.env["DEFAULT_APP_PORT"]?.trim() || "3000";
  pushUnique(isAiStudioEnv() ? `http://127.0.0.1:${localPort}` : "http://localhost:3000");
  return candidates;
}

export function getApiServerUrl(): string {
  return resolveApiServerCandidates()[0]!;
}

export async function verifyAndConsumeHandoffToken(
  rawToken: string,
): Promise<HandoffVerificationResult> {
  const secret = getChatInternalHmacSecret();
  if (!secret) {
    logger.error("CHAT_INTERNAL_HMAC_SECRET missing in production");
    return { valid: false, code: "HMAC_NOT_CONFIGURED" };
  }

  const endpointPath = "/api/internal/messaging/handoff/verify-consume";
  const bodyCanonical = JSON.stringify({ rawToken });
  const targets = resolveApiServerCandidates();

  for (let i = 0; i < targets.length; i++) {
    const baseUrl = targets[i]!;
    const ts = String(Date.now());
    const nonce = crypto.randomBytes(24).toString("hex");
    const signingInput = `POST\n${endpointPath}\n${ts}\n${nonce}\n${sha256Hex(bodyCanonical)}`;
    const sig = crypto.createHmac("sha256", secret).update(signingInput, "utf8").digest("hex");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);

    try {
      const res = await fetch(`${baseUrl}${endpointPath}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-bitebend-ts": ts,
          "x-bitebend-nonce": nonce,
          "x-bitebend-sig": sig,
        },
        body: bodyCanonical,
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => ({}))) as HandoffVerificationResult;
      if (!res.ok || !data.valid) {
        return { valid: false, code: data.code ?? `HTTP_${res.status}` };
      }
      return data;
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      logger.warn(
        { err: e.message, causeCode: e.cause?.code, baseUrl },
        "Failed to reach api-server for handoff verify-consume",
      );
      if (i === targets.length - 1) {
        return { valid: false, code: "HANDOFF_VERIFIER_UNREACHABLE" };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return { valid: false, code: "HANDOFF_VERIFIER_UNREACHABLE" };
}

async function callApiServerInternal<T>(
  method: "GET" | "POST",
  endpointPath: string,
  payload?: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; data: T }> {
  const secret = getChatInternalHmacSecret();
  if (!secret) {
    logger.error({ endpointPath }, "CHAT_INTERNAL_HMAC_SECRET missing for S2S call");
    return {
      ok: false,
      status: 503,
      data: { code: "HMAC_NOT_CONFIGURED", error: "HMAC secret missing" } as unknown as T,
    };
  }

  const bodyCanonical = method === "GET" ? "" : JSON.stringify(payload ?? {});
  const targets = resolveApiServerCandidates();

  for (let i = 0; i < targets.length; i++) {
    const baseUrl = targets[i]!;
    const ts = String(Date.now());
    const nonce = crypto.randomBytes(24).toString("hex");
    const signingInput = `${method}\n${endpointPath}\n${ts}\n${nonce}\n${sha256Hex(bodyCanonical)}`;
    const sig = crypto.createHmac("sha256", secret).update(signingInput, "utf8").digest("hex");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(`${baseUrl}${endpointPath}`, {
        method,
        headers: {
          ...(bodyCanonical ? { "Content-Type": "application/json" } : {}),
          Accept: "application/json",
          "x-bitebend-ts": ts,
          "x-bitebend-nonce": nonce,
          "x-bitebend-sig": sig,
        },
        ...(method === "GET" ? {} : { body: bodyCanonical }),
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => ({}))) as T;
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      logger.warn(
        { err: e.message, causeCode: e.cause?.code, baseUrl, endpointPath },
        "S2S call to api-server failed",
      );
      if (i === targets.length - 1) {
        return {
          ok: false,
          status: 503,
          data: { code: "API_SERVER_UNREACHABLE", error: "Hotel security service unreachable" } as unknown as T,
        };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    status: 503,
    data: { code: "API_SERVER_UNREACHABLE", error: "Hotel security service unreachable" } as unknown as T,
  };
}

export function inspectHotelInviteS2S(rawToken: string, chatAccountId?: string | null) {
  return callApiServerInternal<Record<string, unknown>>(
    "POST",
    "/api/internal/hotel-pin/invites/inspect",
    { rawToken, ...(chatAccountId ? { chatAccountId } : {}) },
  );
}

export function activateHotelPinS2S(params: {
  rawToken: string;
  chatAccountId: string;
  pin: string;
  confirmPin: string;
}) {
  return callApiServerInternal<Record<string, unknown>>(
    "POST",
    "/api/internal/hotel-pin/activate",
    params,
  );
}

export function inspectHotelResetS2S(rawToken: string, chatAccountId: string) {
  return callApiServerInternal<Record<string, unknown>>(
    "POST",
    "/api/internal/hotel-pin/resets/inspect",
    { rawToken, chatAccountId },
  );
}

export function completeHotelResetS2S(params: {
  rawToken: string;
  chatAccountId: string;
  pin: string;
  confirmPin: string;
}) {
  return callApiServerInternal<Record<string, unknown>>(
    "POST",
    "/api/internal/hotel-pin/reset",
    params,
  );
}

export function changeHotelPinS2S(params: {
  restaurantId: number;
  staySessionId: number;
  chatAccountId: string;
  currentPin: string;
  newPin: string;
  confirmPin: string;
}) {
  return callApiServerInternal<Record<string, unknown>>(
    "POST",
    "/api/internal/hotel-pin/change",
    params,
  );
}

