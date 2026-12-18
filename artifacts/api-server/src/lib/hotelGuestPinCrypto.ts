import crypto from "node:crypto";
import type { Request, Response } from "express";
import bcrypt from "bcryptjs";

export const HOTEL_GUEST_PIN_BCRYPT_COST = 12;
export const HOTEL_STAY_PIN_PROOF_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
export const HOTEL_ACTIVATION_INVITE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const HOTEL_RESET_INVITE_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const HOTEL_PIN_MAX_FAILED_ATTEMPTS = 5;

export const HOTEL_STAY_PIN_COOKIE = "bb_hotel_stay_pin";
export const HOTEL_STAY_PIN_HEADER = "x-hotel-stay-pin-token";

const PIN_RE = /^\d{4}$/;

const DEV_GUEST_PIN_PEPPER = "bitebend-dev-hotel-guest-pin-pepper-v1";
const DEV_GUEST_PIN_TOKEN_SECRET = "bitebend-dev-hotel-guest-pin-token-secret";

function isExternalProduction(): boolean {
  const isAiStudio = Boolean(
    process.env["APPLET_ID"] || process.env["DEFAULT_APP_PORT"],
  );
  return process.env["NODE_ENV"] === "production" && !isAiStudio;
}

export function isValidHotelGuestPinFormat(pin: unknown): pin is string {
  return typeof pin === "string" && PIN_RE.test(pin);
}

export function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

export function generateOpaqueInviteToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

function getGuestPinPepperConfig(): { currentVersion: number; peppers: Record<number, string> } {
  const isProd = isExternalProduction();
  const currentSecret = process.env["HOTEL_GUEST_PIN_PEPPER"]?.trim();
  if (!currentSecret && isProd) {
    throw new Error("FATAL: HOTEL_GUEST_PIN_PEPPER is required in production");
  }
  const parsedVersion = Number(process.env["HOTEL_GUEST_PIN_PEPPER_VERSION"] ?? "1");
  const currentVersion =
    Number.isInteger(parsedVersion) && parsedVersion > 0 ? parsedVersion : 1;

  const peppers: Record<number, string> = {};
  const prevRaw = process.env["HOTEL_GUEST_PIN_PREVIOUS_PEPPERS_JSON"]?.trim();
  if (prevRaw) {
    try {
      const parsed = JSON.parse(prevRaw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const vn = Number(k);
          if (Number.isInteger(vn) && vn > 0 && typeof v === "string" && v.trim()) {
            peppers[vn] = v.trim();
          }
        }
      }
    } catch {
      throw new Error("HOTEL_GUEST_PIN_PREVIOUS_PEPPERS_JSON must be valid JSON");
    }
  }

  peppers[currentVersion] = currentSecret || DEV_GUEST_PIN_PEPPER;
  return { currentVersion, peppers };
}

export function computeGuestPinDigest(params: {
  restaurantId: number;
  staySessionId: number;
  pin: string;
  pepper: string;
}): string {
  const domainInput = `BB-HOTEL-GUEST-PIN-V1|restaurant:${params.restaurantId}|stay:${params.staySessionId}|pin:${params.pin}`;
  return crypto
    .createHmac("sha256", params.pepper)
    .update(domainInput, "utf8")
    .digest("base64url");
}

export async function hashHotelGuestPin(params: {
  restaurantId: number;
  staySessionId: number;
  pin: string;
}): Promise<{ pinHash: string; pepperVersion: number }> {
  const cfg = getGuestPinPepperConfig();
  const pepper = cfg.peppers[cfg.currentVersion]!;
  const digest = computeGuestPinDigest({
    restaurantId: params.restaurantId,
    staySessionId: params.staySessionId,
    pin: params.pin,
    pepper,
  });
  const pinHash = await bcrypt.hash(digest, HOTEL_GUEST_PIN_BCRYPT_COST);
  return { pinHash, pepperVersion: cfg.currentVersion };
}

export async function verifyHotelGuestPinHash(params: {
  restaurantId: number;
  staySessionId: number;
  pin: string;
  storedHash: string;
  storedPepperVersion: number;
}): Promise<boolean> {
  const cfg = getGuestPinPepperConfig();
  const pepper = cfg.peppers[params.storedPepperVersion];
  if (!pepper) {
    // Timing normalization on unknown pepper version
    const dummy = computeGuestPinDigest({
      restaurantId: params.restaurantId,
      staySessionId: params.staySessionId,
      pin: params.pin,
      pepper: cfg.peppers[cfg.currentVersion]!,
    });
    await bcrypt.compare(dummy, params.storedHash).catch(() => false);
    return false;
  }
  const digest = computeGuestPinDigest({
    restaurantId: params.restaurantId,
    staySessionId: params.staySessionId,
    pin: params.pin,
    pepper,
  });
  return bcrypt.compare(digest, params.storedHash);
}

function getGuestPinTokenSigningKey(): Buffer {
  const isProd = isExternalProduction();
  const baseSecret =
    process.env["HOTEL_GUEST_PIN_TOKEN_SECRET"]?.trim() ||
    process.env["SESSION_SECRET"]?.trim();
  if (!baseSecret && isProd) {
    throw new Error("FATAL: HOTEL_GUEST_PIN_TOKEN_SECRET or SESSION_SECRET is required in production");
  }
  return crypto
    .createHmac("sha256", baseSecret || DEV_GUEST_PIN_TOKEN_SECRET)
    .update("BB-HOTEL-STAY-PIN-PROOF-V1", "utf8")
    .digest();
}

export interface HotelStayPinProofClaims {
  typ: "hotel_stay_pin_proof";
  rid: number;
  sid: number;
  pv: number;
  roomId: number;
  iat: number;
  exp: number;
}

export function signHotelStayPinProofToken(params: {
  restaurantId: number;
  staySessionId: number;
  pinVersion: number;
  roomId: number;
  ttlMs?: number;
  nowMs?: number;
}): { token: string; expiresAt: number } {
  const now = params.nowMs ?? Date.now();
  const expiresAt = now + (params.ttlMs ?? HOTEL_STAY_PIN_PROOF_TTL_MS);
  const claims: HotelStayPinProofClaims = {
    typ: "hotel_stay_pin_proof",
    rid: params.restaurantId,
    sid: params.staySessionId,
    pv: params.pinVersion,
    roomId: params.roomId,
    iat: now,
    exp: expiresAt,
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getGuestPinTokenSigningKey())
    .update(payloadB64, "utf8")
    .digest("base64url");
  return { token: `${payloadB64}.${sig}`, expiresAt };
}

export function verifyHotelStayPinProofToken(token: string): HotelStayPinProofClaims | null {
  if (typeof token !== "string" || !token.includes(".")) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payloadB64, sigB64] = parts;

  const expectedSig = crypto
    .createHmac("sha256", getGuestPinTokenSigningKey())
    .update(payloadB64, "utf8")
    .digest("base64url");

  const a = Buffer.from(sigB64, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Record<string, unknown>;
    if (
      decoded["typ"] !== "hotel_stay_pin_proof" ||
      !Number.isInteger(decoded["rid"]) ||
      !Number.isInteger(decoded["sid"]) ||
      !Number.isInteger(decoded["pv"]) ||
      !Number.isInteger(decoded["roomId"]) ||
      typeof decoded["exp"] !== "number"
    ) {
      return null;
    }
    return decoded as unknown as HotelStayPinProofClaims;
  } catch {
    return null;
  }
}

export function extractHotelStayPinProof(
  req: Request,
  restaurantId: number,
): HotelStayPinProofClaims | null {
  const headerToken = req.headers[HOTEL_STAY_PIN_HEADER];
  const cookieToken = req.cookies?.[HOTEL_STAY_PIN_COOKIE];
  const raw =
    typeof headerToken === "string" && headerToken.trim()
      ? headerToken.trim()
      : typeof cookieToken === "string" && cookieToken.trim()
        ? cookieToken.trim()
        : null;
  if (!raw) return null;
  const claims = verifyHotelStayPinProofToken(raw);
  if (!claims) return null;
  if (claims.rid !== restaurantId) return null;
  if (claims.exp <= Date.now()) return null;
  return claims;
}

export function setHotelStayPinProofCookie(
  req: Request,
  res: Response,
  token: string,
): void {
  const xfProto = String(req.headers["x-forwarded-proto"] ?? "").toLowerCase();
  const isHttps = req.secure || xfProto === "https";
  res.cookie(HOTEL_STAY_PIN_COOKIE, token, {
    httpOnly: true,
    secure: isHttps,
    sameSite: "lax",
    path: "/",
    maxAge: HOTEL_STAY_PIN_PROOF_TTL_MS,
  });
}

export function clearHotelStayPinProofCookie(res: Response): void {
  res.clearCookie(HOTEL_STAY_PIN_COOKIE, { path: "/" });
}

const PRODUCTION_CHAT_PUBLIC_URL = "https://chat.bitebend.in";
const LOCAL_CHAT_PUBLIC_URL = "http://localhost:5174";
const DEV_CHAT_PORTS = new Set(["5173", "5174", "5175", "3000", "3001", "3002", "4173", "4174", "4175"]);

function normalizeHttpBaseUrl(raw?: string | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

function isLocalhostHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h.endsWith(".localhost")
  );
}

function isPrivateIpHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h.startsWith("10.") || h.startsWith("192.168.") || h.startsWith("169.254.")) return true;
  if (h.startsWith("172.")) {
    const octet = Number(h.split(".")[1]);
    if (Number.isInteger(octet) && octet >= 16 && octet <= 31) return true;
  }
  return false;
}

function isPreviewHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h.endsWith(".replit.dev") ||
    h.endsWith(".repl.co") ||
    h.startsWith("ais-dev-") ||
    h.startsWith("ais-pre-") ||
    h.endsWith(".run.app")
  );
}

function isDisallowedProdUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:") return true;
    if (isLocalhostHostname(parsed.hostname) || isPrivateIpHostname(parsed.hostname)) return true;
    if (DEV_CHAT_PORTS.has(parsed.port)) return true;
    if (isPreviewHostname(parsed.hostname)) return true;
    return false;
  } catch {
    return true;
  }
}

function extractHostnamesFromHeaderValue(raw: string | string[] | undefined): string[] {
  const hosts: string[] = [];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val || typeof val !== "string") return hosts;
  for (const part of val.split(",")) {
    const p = part.trim().toLowerCase();
    if (!p) continue;
    try {
      if (p.startsWith("http://") || p.startsWith("https://")) {
        hosts.push(new URL(p).hostname.toLowerCase());
      } else {
        hosts.push(p.replace(/:\d+$/, ""));
      }
    } catch {
      hosts.push(p.replace(/:\d+$/, ""));
    }
  }
  return hosts;
}

function extractEnvPublicHosts(): string[] {
  const hosts: string[] = [];
  for (const key of ["SITE_URL", "MENU_URL", "PUBLIC_URL", "APP_URL"]) {
    const url = normalizeHttpBaseUrl(process.env[key]);
    if (url) {
      hosts.push(new URL(url).hostname.toLowerCase());
    }
  }
  return hosts;
}

export function resolveChatPublicBaseUrl(req?: Request): string {
  const chatOriginFirst = (process.env["CHAT_APP_ORIGIN"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .find(Boolean);

  const configuredCandidates = [
    process.env["CHAT_APP_URL"],
    process.env["CHAT_PUBLIC_URL"],
    process.env["VITE_CHAT_URL"],
    chatOriginFirst,
  ]
    .map((c) => normalizeHttpBaseUrl(c))
    .filter((c): c is string => Boolean(c));

  const configured = configuredCandidates[0] ?? null;

  const forwardedAndOriginHosts = [
    ...extractHostnamesFromHeaderValue(req?.headers["x-forwarded-host"]),
    ...extractHostnamesFromHeaderValue(req?.headers.origin),
    ...extractHostnamesFromHeaderValue(req?.headers.referer),
  ];
  const directHosts = extractHostnamesFromHeaderValue(req?.headers.host);
  const envHosts = extractEnvPublicHosts();
  const reqHosts = [...forwardedAndOriginHosts, ...directHosts];
  const allHosts = [...reqHosts, ...envHosts];

  const isBitebendDomain = allHosts.some(
    (h) => h === "bitebend.in" || h.endsWith(".bitebend.in"),
  );

  const hasExplicitNonLocalOrigin = forwardedAndOriginHosts.some(
    (h) => !isLocalhostHostname(h) && !isPrivateIpHostname(h),
  );
  const isLocalReqHost =
    !hasExplicitNonLocalOrigin &&
    directHosts.length > 0 &&
    directHosts.every((h) => isLocalhostHostname(h) || isPrivateIpHostname(h));

  const isPreviewEnv =
    reqHosts.some((h) => isPreviewHostname(h)) ||
    (!isLocalReqHost &&
      (Boolean(process.env["REPLIT_DEV_DOMAIN"]?.trim()) ||
        envHosts.some((h) => isPreviewHostname(h))));

  const isVitest = Boolean(process.env["VITEST"]);
  const isProdNode = process.env["NODE_ENV"] === "production" && !isVitest;

  // Production domain or non-preview/non-local production runtime:
  // strictly return https://chat.bitebend.in (or an explicit valid https non-local/non-preview URL).
  if (isBitebendDomain || (isProdNode && !isPreviewEnv && (!isLocalReqHost || !configured))) {
    const safeProdConfigured = configuredCandidates.find((u) => !isDisallowedProdUrl(u));
    return safeProdConfigured ?? PRODUCTION_CHAT_PUBLIC_URL;
  }

  // Preview environments (AI Studio / Replit / Cloud Run preview):
  // honor a non-local preview override if provided, otherwise fall back to https://chat.bitebend.in.
  if (isPreviewEnv) {
    const nonLocalConfigured = configuredCandidates.find((u) => {
      try {
        const hostname = new URL(u).hostname;
        return !isLocalhostHostname(hostname) && !isPrivateIpHostname(hostname);
      } catch {
        return false;
      }
    });
    return nonLocalConfigured ?? PRODUCTION_CHAT_PUBLIC_URL;
  }

  // Local development or test runner:
  return configured ?? LOCAL_CHAT_PUBLIC_URL;
}

export function buildWhatsAppShareUrl(phone: string, message: string): string {
  const digits = phone.replace(/\D/g, "");
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

export function computeProgressiveLockoutMinutes(nextLockoutLevel: number): number {
  if (nextLockoutLevel <= 1) return 5;
  if (nextLockoutLevel === 2) return 15;
  return 60;
}
