import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { Client, LocalAuth, Message, MessageMedia } from 'whatsapp-web.js';
import { Server as SocketIOServer } from 'socket.io';
import config from '../config';
import logger from '../utils/logger';
import {
  assertValidRestaurantId,
  cleanupStaleChromiumLocks,
  deleteSessionFiles,
  getSessionDataPath,
  inspectSessionStorage,
  listSavedSessionRestaurantIds,
} from './fileSessionStore';
import { handleIncomingMessage } from '../webhooks/incomingMessages';

// ── Chromium auto-detection ────────────────────────────────────────────────────
// Precedence:
//   1. PUPPETEER_EXECUTABLE_PATH env var (explicit override)
//   2. `which chromium` / `which chromium-browser` / `which google-chrome`
//   3. Common Nix/Linux paths
//   4. undefined → puppeteer uses its bundled copy
const CHROMIUM_CANDIDATES = [
  '/nix/store',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium',
];

function findChromiumPath(): string | undefined {
  const explicit = process.env.PUPPETEER_EXECUTABLE_PATH?.trim();
  if (explicit && existsSync(explicit)) return explicit;

  for (const candidate of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    try {
      const found = execSync(`which ${candidate} 2>/dev/null`, { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim();
      if (found && existsSync(found)) return found;
    } catch { /* not in PATH */ }
  }

  for (const p of CHROMIUM_CANDIDATES) {
    if (p === '/nix/store') continue;
    if (existsSync(p)) return p;
  }

  return undefined;
}

export const CHROMIUM_PATH = findChromiumPath();

if (CHROMIUM_PATH) {
  logger.info(`[chromium] Using: ${CHROMIUM_PATH}`);
} else {
  logger.warn('[chromium] Not found in PATH or common locations — puppeteer will use its bundled version (may fail in headless environments)');
}

// ── Types ──────────────────────────────────────────────────────────────────────

/** Backward-compatible status values expected by existing internal API callers. */
export type ClientStatus =
  | 'initialising'
  | 'qr_pending'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'auth_failed';

/** Canonical 9-state operator-visible connection lifecycle. */
export type LifecycleState =
  | 'disconnected'
  | 'starting'
  | 'qr_ready'
  | 'waiting_for_scan'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'session_expired'
  | 'error';

export type ClientInitState =
  | 'idle'
  | 'locking_check'
  | 'launching_browser'
  | 'loading_wa_web'
  | 'injecting'
  | 'waiting_qr'
  | 'ready'
  | 'destroying';

export type ConnectMode = 'resume' | 'fresh_qr';

export interface DiagnosticError {
  code: string;
  message: string;
  recoverable: boolean;
  occurredAt: string;
}

export interface QrStatus {
  status: ClientStatus | 'not_initialised';
  lifecycleState: LifecycleState;
  qr: string | null;
  generatedAt: string | null;
  expiresAt: string | null;
  diagnostics: WhatsAppDiagnostics;
}

export interface WhatsAppDiagnostics {
  restaurantId: number;
  lifecycleState: LifecycleState;
  status: ClientStatus | 'not_initialised';
  clientInitState: ClientInitState;
  existingSessionDetected: boolean;
  sessionHasAuthArtifacts: boolean;
  lockFilesDetected: boolean;
  qrState: {
    status: 'none' | 'generating' | 'active' | 'expired';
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

export interface ConnectResult {
  success: boolean;
  started: boolean;
  inProgress?: boolean;
  conflict?: boolean;
  errorCode?: string;
  error?: string;
  restaurantId: number;
  status: ClientStatus | 'not_initialised';
  lifecycleState: LifecycleState;
  diagnostics: WhatsAppDiagnostics;
}

export interface DisconnectResult {
  success: boolean;
  restaurantId: number;
  loggedOutRemote: boolean;
  sessionCleared: boolean;
  status: ClientStatus | 'not_initialised';
  lifecycleState: LifecycleState;
  diagnostics: WhatsAppDiagnostics;
}

/** WhatsApp QR codes are valid for ~60 seconds. */
const DEFAULT_QR_TTL_MS = 60_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
const DEFAULT_DESTROY_TIMEOUT_MS = 5_000;
const DEFAULT_LOGOUT_TIMEOUT_MS = 5_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_AUTO_RECONNECT = 5;

interface QrCache {
  qr: string;
  generatedAt: Date;
  expiresAt: Date;
}

export type ErrorKind =
  | 'timeout'
  | 'detached_frame'
  | 'browser_closed'
  | 'protocol'
  | 'wa_disconnected'
  | 'unknown';

interface ManagedClient {
  restaurantId: number;
  attemptId: number;
  client: Client;
  status: ClientStatus;
  retryCount: number;
  qrCache?: QrCache;
}

interface RestaurantRecord {
  restaurantId: number;
  lifecycleState: LifecycleState;
  clientInitState: ClientInitState;
  hasEverInitialized: boolean;
  activeAttemptId: number;
  retryCount: number;
  lastHeartbeatAt: string | null;
  lastAttemptAt: string | null;
  lastConnectedAt: string | null;
  lastError: DiagnosticError | null;
  qrCache?: QrCache;
  qrExpiredSince?: boolean;
}

export interface WhatsAppClientFactoryParams {
  restaurantId: number;
  dataPath: string;
  puppeteerArgs: string[];
  chromiumPath?: string;
}

export type WhatsAppClientFactory = (params: WhatsAppClientFactoryParams) => Client;

interface RuntimeConfig {
  clientFactory: WhatsAppClientFactory;
  startupTimeoutMs: number;
  qrTtlMs: number;
  destroyTimeoutMs: number;
  logoutTimeoutMs: number;
  heartbeatIntervalMs: number;
  reconnectBaseDelayMs: number;
}

function defaultClientFactory(params: WhatsAppClientFactoryParams): Client {
  return new Client({
    authStrategy: new LocalAuth({
      clientId: `restaurant_${params.restaurantId}`,
      dataPath: params.dataPath,
    }),
    puppeteer: {
      headless: true,
      args: params.puppeteerArgs,
      protocolTimeout: 120_000,
      ...(params.chromiumPath ? { executablePath: params.chromiumPath } : {}),
    },
  });
}

let runtimeConfig: RuntimeConfig = {
  clientFactory: defaultClientFactory,
  startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
  qrTtlMs: DEFAULT_QR_TTL_MS,
  destroyTimeoutMs: DEFAULT_DESTROY_TIMEOUT_MS,
  logoutTimeoutMs: DEFAULT_LOGOUT_TIMEOUT_MS,
  heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
  reconnectBaseDelayMs: 5_000,
};

// ── State ──────────────────────────────────────────────────────────────────────

const clients = new Map<number, ManagedClient>();
const records = new Map<number, RestaurantRecord>();
const reconnectingIds = new Set<number>();
const operationLocks = new Map<number, Promise<unknown>>();
const activeInitPromises = new Map<number, Promise<ConnectResult>>();
let globalAttemptCounter = 0;
let io: SocketIOServer | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

// ── Helpers ────────────────────────────────────────────────────────────────────

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function backoffMs(attempt: number): number {
  return Math.min(runtimeConfig.reconnectBaseDelayMs * Math.pow(2, attempt - 1), 60_000);
}

function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, ms);
    promise.then(
      (val) => {
        if (timer) clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function toLegacyStatus(
  lifecycleState: LifecycleState,
  hasEverInitialized: boolean,
): ClientStatus | 'not_initialised' {
  switch (lifecycleState) {
    case 'connected':
      return 'connected';
    case 'authenticating':
      return 'connecting';
    case 'qr_ready':
    case 'waiting_for_scan':
      return 'qr_pending';
    case 'starting':
    case 'reconnecting':
      return 'initialising';
    case 'session_expired':
    case 'error':
      return 'auth_failed';
    case 'disconnected':
    default:
      return hasEverInitialized ? 'disconnected' : 'not_initialised';
  }
}

function getOrCreateRecord(restaurantId: number): RestaurantRecord {
  const validId = assertValidRestaurantId(restaurantId);
  let rec = records.get(validId);
  if (!rec) {
    rec = {
      restaurantId: validId,
      lifecycleState: 'disconnected',
      clientInitState: 'idle',
      hasEverInitialized: false,
      activeAttemptId: 0,
      retryCount: 0,
      lastHeartbeatAt: null,
      lastAttemptAt: null,
      lastConnectedAt: null,
      lastError: null,
    };
    records.set(validId, rec);
  }
  return rec;
}

/**
 * Serialize state-mutating operations per restaurant to guarantee
 * at most one client/browser lifecycle mutation runs at a time per tenant.
 */
async function withRestaurantLock<T>(restaurantId: number, fn: () => Promise<T>): Promise<T> {
  const validId = assertValidRestaurantId(restaurantId);
  const previous = operationLocks.get(validId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.catch(() => undefined).then(() => gate);
  operationLocks.set(validId, chained);

  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (operationLocks.get(validId) === chained) {
      operationLocks.delete(validId);
    }
  }
}

export function classifyError(error: unknown): ErrorKind {
  const msg = errMsg(error);
  if (/timed?\s*out|timeout/i.test(msg))                                           return 'timeout';
  if (/detached\s*frame|execution context was destroyed/i.test(msg))               return 'detached_frame';
  if (/target\s*closed|TargetCloseError|browser.*clos|session\s*closed/i.test(msg)) return 'browser_closed';
  if (/protocol\s*error/i.test(msg))                                               return 'protocol';
  return 'unknown';
}

const RECOVERABLE_ERROR_PATTERNS = [
  /Attempted to use detached Frame/i,
  /Execution context was destroyed/i,
  /Session closed/i,
  /Protocol error/i,
  /Target closed/i,
  /TargetCloseError/i,
  /timed?\s*out/i,
];

export function isRecoverableClientFailure(error: unknown): boolean {
  const message = errMsg(error);
  return RECOVERABLE_ERROR_PATTERNS.some((p) => p.test(message));
}

function isBrowserConnectedSync(client: Client | undefined): boolean {
  if (!client) return false;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const browser = (client as any).pupBrowser;
    return Boolean(browser && browser.isConnected?.());
  } catch {
    return false;
  }
}

async function isBrowserHealthy(client: Client): Promise<boolean> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const browser = (client as any).pupBrowser;
    if (!browser || !browser.isConnected?.()) return false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const page = (client as any).pupPage;
    if (!page || page.isClosed?.()) return false;
    return true;
  } catch {
    return false;
  }
}

function expireQrIfNeeded(rec: RestaurantRecord): void {
  if (rec.qrCache && rec.qrCache.expiresAt < new Date()) {
    logger.info(`[qr:cache] QR expired for restaurant ${rec.restaurantId} — clearing expired payload`);
    rec.qrCache = undefined;
    rec.qrExpiredSince = true;
    const managed = clients.get(rec.restaurantId);
    if (managed) {
      managed.qrCache = undefined;
    }
  }
}

export function buildDiagnostics(restaurantId: number): WhatsAppDiagnostics {
  const validId = assertValidRestaurantId(restaurantId);
  const rec = getOrCreateRecord(validId);
  expireQrIfNeeded(rec);

  const storage = inspectSessionStorage(validId);
  const managed = clients.get(validId);
  const legacyStatus = toLegacyStatus(rec.lifecycleState, rec.hasEverInitialized);

  let qrStatus: 'none' | 'generating' | 'active' | 'expired' = 'none';
  if (rec.qrCache) {
    qrStatus = 'active';
  } else if (rec.qrExpiredSince) {
    qrStatus = 'expired';
  } else if (rec.lifecycleState === 'starting' && rec.clientInitState === 'waiting_qr') {
    qrStatus = 'generating';
  }

  return {
    restaurantId: validId,
    lifecycleState: rec.lifecycleState,
    status: legacyStatus,
    clientInitState: rec.clientInitState,
    existingSessionDetected: storage.exists,
    sessionHasAuthArtifacts: storage.hasAuthArtifacts,
    lockFilesDetected: storage.lockFilesPresent.length > 0,
    qrState: {
      status: qrStatus,
      qr: rec.qrCache?.qr ?? null,
      generatedAt: rec.qrCache?.generatedAt.toISOString() ?? null,
      expiresAt: rec.qrCache?.expiresAt.toISOString() ?? null,
    },
    lastHeartbeatAt: rec.lastHeartbeatAt,
    lastAttemptAt: rec.lastAttemptAt,
    lastConnectedAt: rec.lastConnectedAt,
    lastError: rec.lastError,
    retryAttempt: rec.retryCount,
    maxRetryAttempts: MAX_AUTO_RECONNECT,
    activeClientPresent: Boolean(managed),
    browserConnected: isBrowserConnectedSync(managed?.client),
  };
}

function syncManagedStatus(rec: RestaurantRecord): void {
  const managed = clients.get(rec.restaurantId);
  const legacy = toLegacyStatus(rec.lifecycleState, rec.hasEverInitialized);
  if (managed && legacy !== 'not_initialised') {
    managed.status = legacy;
  }
}

function emitStatus(restaurantId: number): void {
  const diagnostics = buildDiagnostics(restaurantId);
  const payload = {
    restaurantId,
    status: diagnostics.status,
    lifecycleState: diagnostics.lifecycleState,
    diagnostics,
  };
  io?.to(`restaurant_${restaurantId}`).emit('whatsapp:status', payload);
}

/**
 * Safely destroy a whatsapp-web.js client with bounded timeouts and child-process kill fallback.
 * Never allows a dead/wedged Chromium process to remain orphaned holding SingletonLock.
 */
async function safeDestroy(client: Client, restaurantId: number): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const browser = (client as any)?.pupBrowser;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const page = (client as any)?.pupPage;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const proc: any = typeof browser?.process === 'function' ? browser.process() : null;

  try {
    if (page && !page.isClosed?.()) {
      await withTimeout(
        Promise.resolve(page.close()).catch(() => undefined),
        2_000,
        'page.close timeout',
      ).catch(() => undefined);
    }
  } catch { /* ignore */ }

  try {
    await withTimeout(
      client.destroy(),
      runtimeConfig.destroyTimeoutMs,
      'client.destroy timeout',
    );
  } catch (err) {
    const msg = errMsg(err);
    if (/TargetCloseError|Target closed|Protocol error|Session closed|timeout/i.test(msg)) {
      logger.warn(`[wa] Cleanup destroy notice for restaurant ${restaurantId}: ${msg}`);
    } else {
      logger.warn(`[wa] Unexpected error destroying client for restaurant ${restaurantId}: ${msg}`);
    }
  }

  // Ensure underlying Chromium process is terminated if browser.close() hung
  try {
    if (proc && !proc.killed && proc.exitCode === null) {
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 250));
      if (proc.exitCode === null) {
        proc.kill('SIGKILL');
      }
    }
  } catch { /* ignore already-exited process */ }

  // Remove any leftover dead lock files without touching session auth data
  try {
    cleanupStaleChromiumLocks(restaurantId);
  } catch { /* ignore */ }
}

function buildErrorExplanation(code: string, detail?: string): DiagnosticError {
  const occurredAt = new Date().toISOString();
  switch (code) {
    case 'STARTUP_TIMEOUT':
      return {
        code,
        message:
          'WhatsApp client startup timed out after 45 seconds. Saved session data was preserved. Click Retry Connection, or use Disconnect Old Session followed by Generate New QR.',
        recoverable: true,
        occurredAt,
      };
    case 'SESSION_EXPIRED':
      return {
        code,
        message:
          'WhatsApp session expired or was unlinked from your phone. Use Disconnect Old Session or Generate New QR to link again.',
        recoverable: true,
        occurredAt,
      };
    case 'AUTH_FAILURE':
      return {
        code,
        message:
          `WhatsApp rejected the saved session${detail ? ` (${detail})` : ''}. Use Disconnect Old Session and Generate New QR to re-authenticate.`,
        recoverable: true,
        occurredAt,
      };
    case 'BROWSER_LAUNCH_FAILED':
      return {
        code,
        message:
          `Failed to launch headless browser for WhatsApp${detail ? `: ${detail}` : ''}. Click Retry Connection, or Disconnect Old Session and Generate New QR.`,
        recoverable: true,
        occurredAt,
      };
    case 'RETRY_EXHAUSTED':
      return {
        code,
        message:
          `Automatic reconnection stopped after ${MAX_AUTO_RECONNECT} attempts${detail ? ` (${detail})` : ''}. Saved session was kept; click Retry Connection or Generate New QR.`,
        recoverable: true,
        occurredAt,
      };
    default:
      return {
        code,
        message: detail || 'WhatsApp client encountered an unexpected error. Try Refresh Status or Retry Connection.',
        recoverable: true,
        occurredAt,
      };
  }
}

// ── Public API ─────────────────────────────────────────────────────────────────

export function setSocketIO(socketServer: SocketIOServer): void {
  io = socketServer;
}

/** Test-only runtime override for deterministic lifecycle/timeout/concurrency testing. */
export function __configureRuntimeForTests(overrides: Partial<RuntimeConfig> | null): void {
  if (!overrides) {
    runtimeConfig = {
      clientFactory: defaultClientFactory,
      startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
      qrTtlMs: DEFAULT_QR_TTL_MS,
      destroyTimeoutMs: DEFAULT_DESTROY_TIMEOUT_MS,
      logoutTimeoutMs: DEFAULT_LOGOUT_TIMEOUT_MS,
      heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
      reconnectBaseDelayMs: 5_000,
    };
    return;
  }
  runtimeConfig = { ...runtimeConfig, ...overrides };
}

/** Test-only full in-memory reset (does not touch production files). */
export async function __resetAllForTests(): Promise<void> {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  for (const [id, managed] of Array.from(clients.entries())) {
    await safeDestroy(managed.client, id);
  }
  clients.clear();
  records.clear();
  reconnectingIds.clear();
  activeInitPromises.clear();
  operationLocks.clear();
  globalAttemptCounter = 0;
}

/**
 * Boot-time non-destructive scan of saved session directories.
 * Never modifies or deletes saved sessions; surfaces existingSessionDetected accurately.
 */
export function hydrateDiskSessions(): number[] {
  const discovered = listSavedSessionRestaurantIds();
  for (const id of discovered) {
    const rec = getOrCreateRecord(id);
    if (!clients.has(id)) {
      rec.lifecycleState = 'disconnected';
      rec.clientInitState = 'idle';
    }
  }
  if (discovered.length > 0) {
    logger.info(`[session-store] Detected ${discovered.length} saved session(s) on disk (not auto-deleted): [${discovered.join(', ')}]`);
  }
  return discovered;
}

export function startHeartbeatMonitor(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(() => {
    void runHeartbeatSweep();
  }, runtimeConfig.heartbeatIntervalMs);
  heartbeatTimer.unref?.();
}

export async function runHeartbeatSweep(): Promise<void> {
  for (const [restaurantId, managed] of Array.from(clients.entries())) {
    const rec = getOrCreateRecord(restaurantId);
    if (rec.lifecycleState !== 'connected') continue;
    try {
      await probeLiveClientHealth(restaurantId, managed, rec);
    } catch (err) {
      logger.warn(`[heartbeat] Sweep error for restaurant ${restaurantId}: ${errMsg(err)}`);
    }
  }
}

async function probeLiveClientHealth(
  restaurantId: number,
  managed: ManagedClient,
  rec: RestaurantRecord,
): Promise<void> {
  if (rec.activeAttemptId !== managed.attemptId) return;

  const healthy = await isBrowserHealthy(managed.client);
  if (!healthy) {
    logger.warn(`[heartbeat] Dead browser detected for restaurant ${restaurantId}`);
    await handleSessionDisconnect(managed, 'BROWSER_HEARTBEAT_FAILED');
    return;
  }

  let waState: string | null = null;
  try {
    waState = await withTimeout(
      Promise.resolve(managed.client.getState()),
      4_000,
      'WA getState timeout',
    );
  } catch {
    // Transient CDP slowness while browser is connected; do not evict healthy session.
    return;
  }

  if (rec.activeAttemptId !== managed.attemptId) return;

  if (waState === 'CONNECTED') {
    rec.lastHeartbeatAt = new Date().toISOString();
    return;
  }

  if (waState === 'UNPAIRED' || waState === 'UNPAIRED_IDLE') {
    await handleRemoteInvalidation(managed, waState);
  }
}

export function getClientStatus(restaurantId: number): ClientStatus | 'not_initialised' {
  const validId = assertValidRestaurantId(restaurantId);
  const rec = getOrCreateRecord(validId);
  return toLegacyStatus(rec.lifecycleState, rec.hasEverInitialized);
}

export function getLifecycleState(restaurantId: number): LifecycleState {
  return getOrCreateRecord(restaurantId).lifecycleState;
}

export function getDiagnostics(restaurantId: number): WhatsAppDiagnostics {
  return buildDiagnostics(restaurantId);
}

export function getQrStatus(restaurantId: number): QrStatus {
  const validId = assertValidRestaurantId(restaurantId);
  const rec = getOrCreateRecord(validId);
  expireQrIfNeeded(rec);

  // Transition qr_ready -> waiting_for_scan when a non-expired QR is observed via REST poll
  if (rec.lifecycleState === 'qr_ready' && rec.qrCache) {
    rec.lifecycleState = 'waiting_for_scan';
    syncManagedStatus(rec);
  }

  const diagnostics = buildDiagnostics(validId);
  return {
    status: diagnostics.status,
    lifecycleState: diagnostics.lifecycleState,
    qr: diagnostics.qrState.qr,
    generatedAt: diagnostics.qrState.generatedAt,
    expiresAt: diagnostics.qrState.expiresAt,
    diagnostics,
  };
}

export function getPendingQr(restaurantId: number): string | undefined {
  const validId = assertValidRestaurantId(restaurantId);
  const rec = getOrCreateRecord(validId);
  expireQrIfNeeded(rec);
  if (rec.qrCache && (rec.lifecycleState === 'qr_ready' || rec.lifecycleState === 'waiting_for_scan')) {
    return rec.qrCache.qr;
  }
  return undefined;
}

export function markQrDeliveredToSubscriber(restaurantId: number): void {
  const validId = assertValidRestaurantId(restaurantId);
  const rec = records.get(validId);
  if (!rec) return;
  expireQrIfNeeded(rec);
  if (rec.lifecycleState === 'qr_ready' && rec.qrCache) {
    rec.lifecycleState = 'waiting_for_scan';
    syncManagedStatus(rec);
    emitStatus(validId);
  }
}

export function getReadyClient(restaurantId: number): Client {
  const validId = assertValidRestaurantId(restaurantId);
  const rec = getOrCreateRecord(validId);
  const managed = clients.get(validId);
  if (!managed) throw new Error(`No client found for restaurant ${validId}`);
  if (rec.lifecycleState !== 'connected') {
    throw new Error(`WhatsApp not connected for restaurant ${validId} (status: ${rec.lifecycleState})`);
  }
  return managed.client;
}

export function getAllStatuses(): Record<number, ClientStatus | 'not_initialised'> {
  const result: Record<number, ClientStatus | 'not_initialised'> = {};
  for (const [id, rec] of records.entries()) {
    result[id] = toLegacyStatus(rec.lifecycleState, rec.hasEverInitialized);
  }
  return result;
}

export async function refreshStatus(restaurantId: number): Promise<WhatsAppDiagnostics> {
  const validId = assertValidRestaurantId(restaurantId);
  const rec = getOrCreateRecord(validId);
  const managed = clients.get(validId);

  if (managed && rec.lifecycleState === 'connected') {
    await probeLiveClientHealth(validId, managed, rec);
  } else if (managed && (rec.lifecycleState === 'qr_ready' || rec.lifecycleState === 'waiting_for_scan')) {
    const healthy = await isBrowserHealthy(managed.client);
    if (!healthy) {
      await cleanupDeadClient(validId, managed, 'error', buildErrorExplanation('BROWSER_LAUNCH_FAILED', 'QR browser closed unexpectedly'));
    }
  }

  return buildDiagnostics(validId);
}

async function cleanupDeadClient(
  restaurantId: number,
  managed: ManagedClient | undefined,
  nextState: LifecycleState,
  error: DiagnosticError | null,
): Promise<void> {
  const rec = getOrCreateRecord(restaurantId);
  if (managed && rec.activeAttemptId !== managed.attemptId) {
    return;
  }

  rec.activeAttemptId = ++globalAttemptCounter;
  rec.lifecycleState = nextState;
  rec.clientInitState = 'destroying';
  rec.qrCache = undefined;
  rec.qrExpiredSince = false;
  rec.lastError = error;

  if (managed) {
    clients.delete(restaurantId);
    await safeDestroy(managed.client, restaurantId);
  } else {
    cleanupStaleChromiumLocks(restaurantId);
  }

  rec.clientInitState = 'idle';
  reconnectingIds.delete(restaurantId);
  emitStatus(restaurantId);
}

/**
 * Destroy active client wrapper.
 * `wipeSession=false` preserves saved LocalAuth files.
 * `wipeSession=true` is ONLY allowed from explicit operator disconnect / fresh_qr flows.
 */
export async function destroyClient(restaurantId: number, wipeSession = false): Promise<void> {
  const validId = assertValidRestaurantId(restaurantId);
  const rec = getOrCreateRecord(validId);
  const managed = clients.get(validId);

  rec.activeAttemptId = ++globalAttemptCounter;
  rec.clientInitState = 'destroying';
  rec.qrCache = undefined;
  rec.qrExpiredSince = false;

  if (managed) {
    clients.delete(validId);
    await safeDestroy(managed.client, validId);
  } else {
    cleanupStaleChromiumLocks(validId);
  }

  reconnectingIds.delete(validId);

  if (wipeSession) {
    deleteSessionFiles(validId);
    logger.info(`[wa] Client destroyed and session wiped for restaurant ${validId}`);
  } else {
    logger.info(`[wa] Client destroyed (session kept) for restaurant ${validId}`);
  }

  rec.clientInitState = 'idle';
}

export async function disconnectClient(restaurantId: number): Promise<DisconnectResult> {
  const validId = assertValidRestaurantId(restaurantId);

  return withRestaurantLock(validId, async () => {
    const rec = getOrCreateRecord(validId);
    const managed = clients.get(validId);
    let loggedOutRemote = false;

    rec.activeAttemptId = ++globalAttemptCounter;
    rec.clientInitState = 'destroying';
    rec.qrCache = undefined;
    rec.qrExpiredSince = false;
    rec.retryCount = 0;
    reconnectingIds.delete(validId);
    emitStatus(validId);

    if (managed) {
      const healthy = await isBrowserHealthy(managed.client);
      if (healthy && (rec.lifecycleState === 'connected' || rec.lifecycleState === 'authenticating')) {
        try {
          await withTimeout(
            managed.client.logout(),
            runtimeConfig.logoutTimeoutMs,
            'logout timeout',
          );
          loggedOutRemote = true;
          logger.info(`[wa] Remote WhatsApp logout completed for restaurant ${validId}`);
        } catch (err) {
          logger.warn(`[wa] Remote logout did not complete cleanly for restaurant ${validId}: ${errMsg(err)}`);
        }
      }
      clients.delete(validId);
      await safeDestroy(managed.client, validId);
    }

    deleteSessionFiles(validId);
    rec.hasEverInitialized = true;
    rec.lifecycleState = 'disconnected';
    rec.clientInitState = 'idle';
    rec.lastError = null;
    emitStatus(validId);

    const diagnostics = buildDiagnostics(validId);
    return {
      success: true,
      restaurantId: validId,
      loggedOutRemote,
      sessionCleared: !diagnostics.existingSessionDetected,
      status: diagnostics.status,
      lifecycleState: diagnostics.lifecycleState,
      diagnostics,
    };
  });
}

// ── Init & Recovery Entrypoint ─────────────────────────────────────────────────

export interface InitClientOptions {
  mode?: ConnectMode;
}

export async function initClient(
  restaurantId: number,
  options: InitClientOptions = {},
): Promise<ConnectResult> {
  const validId = assertValidRestaurantId(restaurantId);
  const mode: ConnectMode = options.mode === 'fresh_qr' ? 'fresh_qr' : 'resume';

  // Fast idempotency check if startup is already actively running for this restaurant.
  const inFlight = activeInitPromises.get(validId);
  if (inFlight && mode === 'resume') {
    logger.info(`[wa] Startup already in progress for restaurant ${validId} — joining single-flight run`);
    const diag = buildDiagnostics(validId);
    return {
      success: true,
      started: false,
      inProgress: true,
      restaurantId: validId,
      status: diag.status,
      lifecycleState: diag.lifecycleState,
      diagnostics: diag,
    };
  }

  const runPromise = withRestaurantLock(validId, async () => {
    const rec = getOrCreateRecord(validId);
    const existing = clients.get(validId);

    if (existing) {
      const healthy = await isBrowserHealthy(existing.client);
      if (rec.lifecycleState === 'connected' && healthy) {
        if (mode === 'fresh_qr') {
          const diag = buildDiagnostics(validId);
          return {
            success: false,
            started: false,
            conflict: true,
            errorCode: 'SESSION_STILL_ACTIVE',
            error:
              'WhatsApp is currently connected. Click Disconnect Old Session first before generating a new QR code.',
            restaurantId: validId,
            status: diag.status,
            lifecycleState: diag.lifecycleState,
            diagnostics: diag,
          };
        }
        const diag = buildDiagnostics(validId);
        return {
          success: true,
          started: false,
          restaurantId: validId,
          status: diag.status,
          lifecycleState: diag.lifecycleState,
          diagnostics: diag,
        };
      }

      if (rec.lifecycleState === 'authenticating' && healthy) {
        if (mode === 'fresh_qr') {
          const diag = buildDiagnostics(validId);
          return {
            success: false,
            started: false,
            conflict: true,
            errorCode: 'AUTH_IN_PROGRESS',
            error: 'Authentication is already in progress. Wait a few seconds or Disconnect Old Session first.',
            restaurantId: validId,
            status: diag.status,
            lifecycleState: diag.lifecycleState,
            diagnostics: diag,
          };
        }
        const diag = buildDiagnostics(validId);
        return {
          success: true,
          started: false,
          inProgress: true,
          restaurantId: validId,
          status: diag.status,
          lifecycleState: diag.lifecycleState,
          diagnostics: diag,
        };
      }

      if ((rec.lifecycleState === 'starting' || rec.lifecycleState === 'reconnecting') && mode === 'resume') {
        const diag = buildDiagnostics(validId);
        return {
          success: true,
          started: false,
          inProgress: true,
          restaurantId: validId,
          status: diag.status,
          lifecycleState: diag.lifecycleState,
          diagnostics: diag,
        };
      }

      // Tear down any inactive/wedged/old-QR client cleanly BEFORE starting a new one.
      // Only wipe session files if operator explicitly selected fresh_qr.
      await destroyClient(validId, mode === 'fresh_qr');
    } else if (mode === 'fresh_qr') {
      // Confirmed no live client exists — safe to perform explicit destructive reset.
      deleteSessionFiles(validId);
    }

    // Re-verify no live client remains before launching Chromium.
    if (clients.has(validId)) {
      const diag = buildDiagnostics(validId);
      return {
        success: false,
        started: false,
        conflict: true,
        errorCode: 'CLIENT_ALREADY_EXISTS',
        error: 'An active WhatsApp client is already running for this restaurant.',
        restaurantId: validId,
        status: diag.status,
        lifecycleState: diag.lifecycleState,
        diagnostics: diag,
      };
    }

    rec.hasEverInitialized = true;
    rec.lifecycleState = 'starting';
    rec.clientInitState = 'locking_check';
    rec.lastAttemptAt = new Date().toISOString();
    rec.lastError = null;
    rec.qrCache = undefined;
    rec.qrExpiredSince = false;
    rec.retryCount = mode === 'fresh_qr' ? 0 : rec.retryCount;

    const lockCheck = cleanupStaleChromiumLocks(validId);
    if (lockCheck.activeLocksRemaining.length > 0) {
      rec.lifecycleState = 'error';
      rec.clientInitState = 'idle';
      rec.lastError = buildErrorExplanation(
        'LOCK_CONTENTION',
        'A browser profile lock is held by a running Chromium process. Click Disconnect Old Session or wait a few seconds and retry.',
      );
      emitStatus(validId);
      const diag = buildDiagnostics(validId);
      return {
        success: false,
        started: false,
        errorCode: 'LOCK_CONTENTION',
        error: rec.lastError.message,
        restaurantId: validId,
        status: diag.status,
        lifecycleState: diag.lifecycleState,
        diagnostics: diag,
      };
    }

    const attemptId = ++globalAttemptCounter;
    rec.activeAttemptId = attemptId;
    rec.clientInitState = 'launching_browser';
    emitStatus(validId);

    const dataPath = getSessionDataPath(validId);
    const puppeteerArgs = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-accelerated-2d-canvas',
      '--no-first-run',
      '--disable-gpu',
      ...(process.env.WA_PUPPETEER_SINGLE_PROCESS === 'true'
        ? ['--no-zygote', '--single-process']
        : []),
    ];

    const client = runtimeConfig.clientFactory({
      restaurantId: validId,
      dataPath,
      puppeteerArgs,
      chromiumPath: CHROMIUM_PATH,
    });

    const managed: ManagedClient = {
      restaurantId: validId,
      attemptId,
      client,
      status: 'initialising',
      retryCount: rec.retryCount,
    };

    clients.set(validId, managed);

    // Wait for either the first lifecycle milestone (qr / authenticated / ready / auth_failure / disconnected)
    // OR the bounded startup timeout.
    let resolveMilestone!: (outcome: { ok: boolean; errorCode?: string; error?: string }) => void;
    const milestonePromise = new Promise<{ ok: boolean; errorCode?: string; error?: string }>((resolve) => {
      resolveMilestone = resolve;
    });

    attachClientEventHandlers(managed, (outcome) => {
      resolveMilestone(outcome);
    });

    // Launch in background under lock protection, keeping the startup promise
    // tracked for bounded timeout cleanup without holding the mutex after launch starts.
    const launchExecution = (async () => {
      try {
        if (rec.activeAttemptId === attemptId) {
          rec.clientInitState = 'loading_wa_web';
          emitStatus(validId);
        }
        await client.initialize();
        if (rec.activeAttemptId === attemptId && rec.lifecycleState === 'starting') {
          rec.clientInitState = 'waiting_qr';
          emitStatus(validId);
        }
      } catch (err) {
        if (rec.activeAttemptId !== attemptId) return;
        const msg = errMsg(err);
        logger.error(`[wa] client.initialize() threw for restaurant ${validId}`, { error: msg });
        const errObj = buildErrorExplanation('BROWSER_LAUNCH_FAILED', msg);
        await cleanupDeadClient(validId, managed, 'error', errObj);
        resolveMilestone({ ok: false, errorCode: 'BROWSER_LAUNCH_FAILED', error: errObj.message });
      }
    })();

    // Bounded startup watchdog (default 45s) — guarantees startup never hangs forever.
    const watchdogTimer = setTimeout(() => {
      if (rec.activeAttemptId !== attemptId) return;
      if (rec.lifecycleState !== 'starting' && rec.lifecycleState !== 'reconnecting') return;

      logger.error(
        `[wa] Startup timeout (${runtimeConfig.startupTimeoutMs}ms) reached for restaurant ${validId} (initState=${rec.clientInitState})`,
      );
      const errObj = buildErrorExplanation('STARTUP_TIMEOUT');
      void cleanupDeadClient(validId, managed, 'error', errObj).finally(() => {
        resolveMilestone({ ok: false, errorCode: 'STARTUP_TIMEOUT', error: errObj.message });
      });
    }, runtimeConfig.startupTimeoutMs);
    watchdogTimer.unref?.();

    void launchExecution.finally(() => {
      // Wait for milestone or watchdog cleanup to clear timer
    });

    void milestonePromise.finally(() => {
      clearTimeout(watchdogTimer);
    });

    // Return promptly if an immediate launch error or immediate milestone happened within 150ms,
    // otherwise report `starting` immediately so HTTP /connect stays responsive while UI polls & listens via Socket.IO.
    await Promise.race([
      milestonePromise,
      new Promise((r) => setTimeout(r, 150)),
    ]);

    const diag = buildDiagnostics(validId);
    const failedImmediately = diag.lifecycleState === 'error' || diag.lifecycleState === 'session_expired';
    return {
      success: !failedImmediately,
      started: true,
      ...(failedImmediately && diag.lastError
        ? { errorCode: diag.lastError.code, error: diag.lastError.message }
        : {}),
      restaurantId: validId,
      status: diag.status,
      lifecycleState: diag.lifecycleState,
      diagnostics: diag,
    };
  });

  activeInitPromises.set(validId, runPromise);
  try {
    return await runPromise;
  } finally {
    if (activeInitPromises.get(validId) === runPromise) {
      activeInitPromises.delete(validId);
    }
  }
}

// ── Event handlers ─────────────────────────────────────────────────────────────

async function handleRemoteInvalidation(managed: ManagedClient, reason: string): Promise<void> {
  const { restaurantId, attemptId } = managed;
  const rec = getOrCreateRecord(restaurantId);
  if (rec.activeAttemptId !== attemptId) return;

  logger.warn(`[wa] Remote session invalidation for restaurant ${restaurantId}: ${reason}`);
  reconnectingIds.delete(restaurantId);
  rec.retryCount = 0;

  // Safeguard #1: never blindly delete files if unsure — only mark session_expired
  // and cleanly shut down the headless browser so the operator can inspect & trigger fresh QR.
  await cleanupDeadClient(
    restaurantId,
    managed,
    'session_expired',
    buildErrorExplanation('SESSION_EXPIRED'),
  );
}

async function handleSessionDisconnect(managed: ManagedClient, reason: string): Promise<void> {
  const { restaurantId, attemptId } = managed;
  const rec = getOrCreateRecord(restaurantId);
  if (rec.activeAttemptId !== attemptId) return;

  if (reason === 'LOGOUT' || reason === 'UNPAIRED' || reason === 'UNPAIRED_IDLE') {
    await handleRemoteInvalidation(managed, reason);
    return;
  }

  // Transient disconnect — transition to reconnecting and schedule bounded retry
  await scheduleReconnect(managed, reason);
}

function attachClientEventHandlers(
  managed: ManagedClient,
  onMilestone?: (outcome: { ok: boolean; errorCode?: string; error?: string }) => void,
): void {
  const { client, restaurantId, attemptId } = managed;
  let milestoneSettled = false;
  const settle = (outcome: { ok: boolean; errorCode?: string; error?: string }) => {
    if (!milestoneSettled) {
      milestoneSettled = true;
      onMilestone?.(outcome);
    }
  };

  client.on('qr', (qr: string) => {
    const rec = getOrCreateRecord(restaurantId);
    if (rec.activeAttemptId !== attemptId) return;

    const now = new Date();
    const expiresAt = new Date(now.getTime() + runtimeConfig.qrTtlMs);
    const cache: QrCache = { qr, generatedAt: now, expiresAt };
    rec.qrCache = cache;
    rec.qrExpiredSince = false;
    managed.qrCache = cache;
    rec.clientInitState = 'waiting_qr';
    rec.lastError = null;

    const room = `restaurant_${restaurantId}`;
    const roomSize = io?.sockets.adapter.rooms.get(room)?.size ?? 0;
    rec.lifecycleState = roomSize > 0 ? 'waiting_for_scan' : 'qr_ready';
    syncManagedStatus(rec);

    logger.info(
      `[wa:qr] QR generated for restaurant ${restaurantId} — state=${rec.lifecycleState} subscribers=${roomSize}`,
    );

    io?.to(room).emit('whatsapp:qr', {
      restaurantId,
      qr,
      generatedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    });
    emitStatus(restaurantId);
    settle({ ok: true });
  });

  client.on('authenticated', () => {
    const rec = getOrCreateRecord(restaurantId);
    if (rec.activeAttemptId !== attemptId) return;

    rec.lifecycleState = 'authenticating';
    rec.clientInitState = 'injecting';
    rec.qrCache = undefined;
    rec.qrExpiredSince = false;
    managed.qrCache = undefined;
    rec.lastError = null;
    syncManagedStatus(rec);
    logger.info(`[wa] Restaurant ${restaurantId} authenticated`);
    emitStatus(restaurantId);
    settle({ ok: true });
  });

  client.on('auth_failure', (msg: string) => {
    const rec = getOrCreateRecord(restaurantId);
    if (rec.activeAttemptId !== attemptId) return;

    logger.error(`[wa] Auth failure for restaurant ${restaurantId}: ${msg}`);
    const errObj = buildErrorExplanation('AUTH_FAILURE', msg);
    void cleanupDeadClient(restaurantId, managed, 'session_expired', errObj).finally(() => {
      settle({ ok: false, errorCode: 'AUTH_FAILURE', error: errObj.message });
    });
  });

  client.on('ready', () => {
    const rec = getOrCreateRecord(restaurantId);
    if (rec.activeAttemptId !== attemptId) return;

    rec.lifecycleState = 'connected';
    rec.clientInitState = 'ready';
    rec.retryCount = 0;
    managed.retryCount = 0;
    rec.qrCache = undefined;
    rec.qrExpiredSince = false;
    managed.qrCache = undefined;
    rec.lastError = null;
    const nowIso = new Date().toISOString();
    rec.lastConnectedAt = nowIso;
    rec.lastHeartbeatAt = nowIso;
    reconnectingIds.delete(restaurantId);
    syncManagedStatus(rec);

    logger.info(`[wa] WhatsApp ready for restaurant ${restaurantId}`);
    emitStatus(restaurantId);
    settle({ ok: true });

    attachBrowserListeners(managed);

    injectIdbInterceptor(managed).catch((err: unknown) => {
      logger.warn(`[idb-probe] injectIdbInterceptor threw for restaurant ${restaurantId}`, {
        error: errMsg(err),
      });
    });
  });

  client.on('change_state', (state: string) => {
    const rec = getOrCreateRecord(restaurantId);
    if (rec.activeAttemptId !== attemptId) return;

    if (state === 'UNPAIRED' || state === 'UNPAIRED_IDLE') {
      logger.warn(`[wa] change_state=${state} for restaurant ${restaurantId}`);
      void handleRemoteInvalidation(managed, state).finally(() => {
        settle({ ok: false, errorCode: 'SESSION_EXPIRED', error: rec.lastError?.message });
      });
    }
  });

  client.on('disconnected', async (reason: string) => {
    const rec = getOrCreateRecord(restaurantId);
    if (rec.activeAttemptId !== attemptId) return;

    try {
      logger.warn(`[wa] Restaurant ${restaurantId} disconnected: ${reason}`);
      await handleSessionDisconnect(managed, reason);
      settle({
        ok: false,
        errorCode: reason === 'LOGOUT' || reason === 'UNPAIRED' ? 'SESSION_EXPIRED' : reason,
        error: rec.lastError?.message,
      });
    } catch (err) {
      logger.error(`[wa] Error in disconnected handler for restaurant ${restaurantId}`, {
        error: errMsg(err),
      });
    }
  });

  client.on('message', async (msg: Message) => {
    const rec = getOrCreateRecord(restaurantId);
    if (rec.activeAttemptId !== attemptId) return;
    try {
      await handleIncomingMessage(restaurantId, msg);
    } catch (err) {
      logger.error(`[wa] Error handling incoming message for restaurant ${restaurantId}`, {
        error: errMsg(err),
      });
    }
  });
}

function attachBrowserListeners(managed: ManagedClient): void {
  const { client, restaurantId, attemptId } = managed;

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const browser = (client as any).pupBrowser;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const page = (client as any).pupPage;

    if (browser) {
      browser.on('disconnected', () => {
        const rec = getOrCreateRecord(restaurantId);
        if (rec.activeAttemptId !== attemptId) return;
        logger.warn(`[wa] Puppeteer browser disconnected for restaurant ${restaurantId}`);
        if (rec.lifecycleState === 'connected' || rec.lifecycleState === 'authenticating') {
          void scheduleReconnect(managed, 'BROWSER_DISCONNECTED').catch((err) => {
            logger.error(`[wa] Reconnect schedule failed after browser disconnect`, { error: errMsg(err) });
          });
        }
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      browser.on('targetdestroyed', (target: any) => {
        try {
          logger.debug(`[wa] CDP target destroyed for restaurant ${restaurantId}: ${target.type?.() ?? 'unknown'}`);
        } catch { /* ignore */ }
      });
    }

    if (page) {
      page.on('error', (err: Error) => {
        logger.warn(`[wa] WhatsApp page error for restaurant ${restaurantId}: ${err.message}`);
      });

      page.on('close', () => {
        const rec = getOrCreateRecord(restaurantId);
        if (rec.activeAttemptId !== attemptId) return;
        logger.warn(`[wa] WhatsApp page closed for restaurant ${restaurantId}`);
        if (rec.lifecycleState === 'connected' || rec.lifecycleState === 'authenticating') {
          void scheduleReconnect(managed, 'PAGE_CLOSED').catch((err) => {
            logger.error(`[wa] Reconnect schedule failed after page close`, { error: errMsg(err) });
          });
        }
      });
    }
  } catch (err) {
    logger.error(`[wa] Failed to attach browser/page listeners for restaurant ${restaurantId}`, {
      error: errMsg(err),
    });
  }
}

// ── Reconnect ──────────────────────────────────────────────────────────────────

async function scheduleReconnect(managed: ManagedClient, reason: string): Promise<void> {
  const { restaurantId, attemptId } = managed;
  const rec = getOrCreateRecord(restaurantId);
  if (rec.activeAttemptId !== attemptId) return;

  if (reconnectingIds.has(restaurantId)) {
    logger.info(`[wa] Reconnect already in progress for restaurant ${restaurantId} — skipping duplicate (reason: ${reason})`);
    return;
  }

  if (rec.retryCount >= MAX_AUTO_RECONNECT) {
    logger.warn(
      `[wa] Restaurant ${restaurantId} exceeded max reconnect attempts (${MAX_AUTO_RECONNECT}) — preserving session files, waiting for operator`,
    );
    await cleanupDeadClient(
      restaurantId,
      managed,
      'error',
      buildErrorExplanation('RETRY_EXHAUSTED', reason),
    );
    return;
  }

  rec.retryCount++;
  managed.retryCount = rec.retryCount;
  reconnectingIds.add(restaurantId);
  rec.lifecycleState = 'reconnecting';
  rec.lastError = {
    code: 'RECONNECTING',
    message: `Connection interrupted (${reason}). Reconnecting attempt ${rec.retryCount}/${MAX_AUTO_RECONNECT}…`,
    recoverable: true,
    occurredAt: new Date().toISOString(),
  };
  syncManagedStatus(rec);
  emitStatus(restaurantId);

  const delay = backoffMs(rec.retryCount);
  logger.info(
    `[wa] Reconnect attempt ${rec.retryCount}/${MAX_AUTO_RECONNECT} for restaurant ${restaurantId} in ${delay}ms (reason: ${reason})`,
  );

  await new Promise<void>((r) => setTimeout(r, delay));

  // Abort if another operator action (disconnect, fresh QR, or replacement) invalidated this attempt
  if (rec.activeAttemptId !== attemptId) {
    logger.info(`[wa] Attempt ${attemptId} superseded during backoff for restaurant ${restaurantId}`);
    reconnectingIds.delete(restaurantId);
    return;
  }

  try {
    await initClient(restaurantId, { mode: 'resume' });
  } catch (err) {
    logger.error(`[wa] initClient failed during reconnect for restaurant ${restaurantId}`, {
      error: errMsg(err),
    });
  } finally {
    reconnectingIds.delete(restaurantId);
  }
}

// ── Client sync diagnostics ────────────────────────────────────────────────────

export interface BrowserDiagnostics {
  clientStatus: string;
  browserConnected: boolean;
  pageClosed: boolean;
  pageUrl: string | null;
}

export interface ClientSyncInfo {
  clientStatus:     string;
  waState:          string | null;
  clientInfo:       unknown;
  browserConnected: boolean;
  pageClosed:       boolean;
  pageUrl:          string | null;
}

export async function getClientSyncInfo(restaurantId: number): Promise<ClientSyncInfo> {
  const validId = assertValidRestaurantId(restaurantId);
  const managed = clients.get(validId);
  const rec = getOrCreateRecord(validId);
  const fallback: ClientSyncInfo = {
    clientStatus:     toLegacyStatus(rec.lifecycleState, rec.hasEverInitialized),
    waState:          null,
    clientInfo:       null,
    browserConnected: false,
    pageClosed:       true,
    pageUrl:          null,
  };

  if (!managed) return fallback;

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const browser = (managed.client as any).pupBrowser;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const page    = (managed.client as any).pupPage;

    const browserConnected = !!browser && !!browser.isConnected?.();
    const pageClosed       = !page || !!page.isClosed?.();
    let pageUrl: string | null = null;

    if (page && !pageClosed) {
      try { pageUrl = page.url?.() ?? null; } catch { /* ignore */ }
    }

    let waState:    string | null = null;
    let clientInfo: unknown       = null;

    try { waState    = await managed.client.getState(); }  catch { /* not yet ready */ }
    try { clientInfo = managed.client.info;             }  catch { /* not yet ready */ }

    return { clientStatus: fallback.clientStatus, waState, clientInfo, browserConnected, pageClosed, pageUrl };
  } catch {
    return fallback;
  }
}

// ── Fixed media download ───────────────────────────────────────────────────────

/**
 * Structured result from downloadMediaDirect — always returned, never thrown.
 * Puppeteer serialises return values cleanly as JSON; thrown plain objects
 * (e.g. WA's {r:'r'}) become the misleading "Error: r: r" in logs.
 *
 * Failure variants carry two diagnostic fields:
 *   step        — which step in the evaluate threw (e.g. '1b_getMessagesById')
 *   msgFoundVia — whether the WA Msg object came from in-memory store, IDB, or was absent
 *   mediaDump   — all media-related fields from the WA internal message object
 *
 * These are used by downstream callers to log root-cause evidence.
 */
export type MediaDownloadResult =
  | { ok: true;  data: string; mimetype: string; filename: string | null; filesize: number | null }
  | { ok: false;
      reason: 'no_msg' | 'no_media_data' | 'reuploading' | 'no_directpath'
             | 'media_error' | 'cdn_error' | 'browser_unavailable' | 'idb_error';
      detail?: string;
      /** Which step in the evaluate produced this failure — for root-cause attribution. */
      step?: string;
      /** How the WA internal Msg object was located (or not). */
      msgFoundVia?: 'memory' | 'idb' | 'not_found' | 'error';
      /** Full dump of every media-related property on the WA internal message object. */
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mediaDump?: Record<string, any> | null;
    };

/**
 * Fixed replacement for whatsapp-web.js Message.downloadMedia().
 *
 * ROOT CAUSE OF THE "r: r" BUG (whatsapp-web.js 1.34.7, latest stable):
 *   downloadMedia() calls WA's internal msg.downloadMedia() to resolve the
 *   media, then immediately checks mediaStage — but NEVER verifies that
 *   directPath was actually written.  WA sets mediaStage = 'RESOLVED'
 *   optimistically BEFORE populating directPath.  As a result,
 *   downloadAndMaybeDecrypt({directPath: null, …}) is called → WA's CDN
 *   rejects the null-path request → throws plain object {r: 'r'} → Puppeteer
 *   serialises the non-Error thrown value as "Error: r: r".
 *
 * THE FIX:
 *   Our own pupPage.evaluate mirrors the library's logic but adds the missing
 *   step: after calling WA's internal resolution, poll until directPath is
 *   genuinely non-null before calling downloadAndMaybeDecrypt.
 *   We return structured values instead of throwing so Puppeteer never has
 *   to serialise a plain WA error object.
 *
 * @lid FIX (Step 0.5):
 *   For messages from @lid senders (WhatsApp multi-device linked-device JIDs)
 *   the WA internal Backbone store indexes messages by their resolved @c.us JID,
 *   not the raw @lid JID.  Both Msg.get() and getMessagesById() therefore fail
 *   for @lid messages — .get() returns null and getMessagesById() throws a
 *   DataError during IDB compound-key construction.
 *
 *   However, wwebjs populates msg._data BEFORE the 'message' event fires, so
 *   directPath, mediaKey, mediaKeyTimestamp, mimetype, encFilehash, filehash
 *   and type are all already present on the Node.js side at event time.
 *
 *   When these fields are passed in as mediaHints, step 0.5 constructs the
 *   download arguments directly and calls downloadAndMaybeDecrypt without
 *   touching the Backbone store or IndexedDB at all.
 */

/**
 * Pre-populated media fields extracted from msg._data at event-fire time.
 * Available for every message type; eliminates the need for IDB lookups for
 * @lid senders where the Backbone/IDB path always throws DataError.
 */
export interface MediaHints {
  directPath:        string;
  mediaKey:          string;
  mediaKeyTimestamp: number | null;
  mimetype:          string;
  encFilehash:       string | null;
  filehash:          string | null;
  type:              string;
  filesize:          number | null;
}

/**
 * Inspect magic bytes of a buffer, Uint8Array or byte array to detect image MIME type.
 * Supports:
 * - JPEG: FF D8 FF
 * - PNG:  89 50 4E 47 0D 0A 1A 0A
 * - WebP: RIFF [4 bytes] WEBP
 * - GIF:  GIF87a / GIF89a
 * Returns the detected MIME type ('image/jpeg', 'image/png', 'image/webp', 'image/gif') or null.
 */
export function detectImageMimeType(bytes: Uint8Array | Buffer | number[]): string | null {
  if (!bytes || bytes.length < 3) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: RIFF [4 bytes] WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  // GIF: GIF87a or GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }

  return null;
}

export async function resolveLidPhone(
  restaurantId: number,
  lidJid: string,
): Promise<string | null> {
  const managed = clients.get(restaurantId);
  if (!managed) return null;
  try {
    const results = await managed.client.getContactLidAndPhone([lidJid]);
    const pn = results?.[0]?.pn;
    if (!pn) return null;
    const digits = pn.replace(/@.*$/, '').replace(/\D/g, '');
    return digits.length >= 10 ? digits : null;
  } catch {
    return null;
  }
}

export async function downloadMediaDirect(
  restaurantId: number,
  msgId: string,
  mediaHints?: MediaHints | null,
): Promise<MessageMedia | MediaDownloadResult> {
  const managed = clients.get(restaurantId);
  if (!managed) {
    return { ok: false, reason: 'browser_unavailable', detail: 'no managed client' };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const page = (managed.client as any).pupPage;
  if (!page || page.isClosed()) {
    return { ok: false, reason: 'browser_unavailable', detail: 'pupPage closed or missing' };
  }

  // Run the entire download inside the browser context.
  // IMPORTANT: every code path returns a structured value — nothing throws from
  // inside evaluate — so Puppeteer always serialises a clean JSON result.
  //
  // DIAGNOSTIC INSTRUMENTATION
  // ───────────────────────────
  // Each step has its own try/catch and sets a `step` label on its failure
  // return.  This lets the Node.js logs pinpoint exactly which browser-side
  // operation produced the DataError (or any other failure).
  //
  // The `mediaDump` block captures every media-related property from the WA
  // internal Msg object immediately after it is located.  These values are
  // returned alongside any failure so that failing @lid messages can be
  // directly compared against normal messages in the log.
  //
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw: any = await page.evaluate(
    async (msgId: string, hints: MediaHints | null) => {
      // Inside pupPage.evaluate the code runs in the browser context where
      // globalThis === window.  (globalThis as any) satisfies TypeScript
      // without requiring the "dom" lib in tsconfig.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const g = globalThis as any;

      // Browser-side magic-byte detection for decrypted ArrayBuffer
      function sniffImageMime(buf: ArrayBuffer): string | null {
        if (!buf || buf.byteLength < 3) return null;
        const b = new Uint8Array(buf, 0, Math.min(buf.byteLength, 16));
        // JPEG: FF D8 FF
        if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
        // PNG: 89 50 4E 47 0D 0A 1A 0A
        if (
          b.length >= 8 &&
          b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
          b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a
        ) return 'image/png';
        // WebP: RIFF .... WEBP
        if (
          b.length >= 12 &&
          b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
          b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
        ) return 'image/webp';
        // GIF: GIF87a or GIF89a
        if (
          b.length >= 6 &&
          b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 &&
          (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61
        ) return 'image/gif';
        return null;
      }

      // ── Step 0.5: hints fast-path (bypass IDB for @lid senders) ──────────
      // When msg._data was already populated at event-fire time (which is
      // always the case for both @c.us and @lid senders), Node.js passes the
      // pre-fetched media fields in as `hints`.  If directPath + mediaKey are
      // present we can go directly to downloadAndMaybeDecrypt without touching
      // the Backbone store or IndexedDB at all.
      //
      // This is the ONLY reliable path for @lid messages because:
      //   - Msg.get(msgId)            → always null  (@lid not indexed by its
      //                                  raw JID in the Backbone store)
      //   - getMessagesById([msgId])  → always DataError (@lid JID can't be
      //                                  used to build the IDB compound key)
      const isLidMsg = msgId.includes('@lid');

      if (hints && hints.directPath && hints.mediaKey) {
        try {
          const mockQpl = {
            addAnnotations() { return this; },
            addPoint()       { return this; },
          };
          // 1. Prefer actual MIME from metadata whenever available
          // 2. Only use image/jpeg as fallback when type is image AND metadata is missing/application/octet-stream
          const isImageType = hints.type === 'image' || hints.type === 'document' || !hints.type;
          const normalizedHintMime = (hints.mimetype || '').split(';')[0].trim().toLowerCase();
          const hasUsableMime = Boolean(normalizedHintMime && normalizedHintMime !== 'application/octet-stream');
          const requestMime = hasUsableMime
            ? normalizedHintMime
            : (isImageType ? 'image/jpeg' : (normalizedHintMime || 'image/jpeg'));

          const decrypted = await g.require('WAWebDownloadManager')
            .downloadManager.downloadAndMaybeDecrypt({
              directPath:        hints.directPath,
              encFilehash:       hints.encFilehash  ?? undefined,
              filehash:          hints.filehash      ?? undefined,
              mediaKey:          hints.mediaKey,
              mediaKeyTimestamp: hints.mediaKeyTimestamp ?? undefined,
              type:              hints.type          ?? 'image',
              mimetype:          requestMime,
              signal:            new AbortController().signal,
              downloadQpl:       mockQpl,
            });

          if (!decrypted || decrypted.byteLength === 0) {
            if (isLidMsg) {
              return {
                ok: false,
                reason: 'media_error',
                step: '0.5_empty_buffer',
                detail: 'Decrypted media buffer was empty (0 bytes)',
                msgFoundVia: 'hints' as const,
              };
            }
          } else {
            // 3. Validate resulting bytes
            const detectedMime = sniffImageMime(decrypted);

            // 4. Do not blindly relabel arbitrary application/octet-stream data as JPEG.
            if (!hasUsableMime && isImageType && !detectedMime) {
              return {
                ok: false,
                reason: 'media_error',
                step: '0.5_hints_magic_bytes',
                detail: 'Decrypted data does not match JPEG, PNG, WebP or GIF signatures',
                msgFoundVia: 'hints' as const,
              };
            }

            // 5. If downloaded bytes are valid image data, accept and assign detected MIME type
            const finalMime = detectedMime ?? (hasUsableMime ? normalizedHintMime : 'image/jpeg');
            const data = await g.WWebJS.arrayBufferToBase64Async(decrypted);
            if (data && data.length > 0) {
              return {
                ok:       true,
                data,
                mimetype: finalMime,
                filename: null,
                filesize: hints.filesize ?? decrypted.byteLength ?? null,
              };
            }
            if (isLidMsg) {
              return {
                ok: false,
                reason: 'media_error',
                step: '0.5_empty_base64',
                detail: 'Converted base64 media payload was empty',
                msgFoundVia: 'hints' as const,
              };
            }
          }
        } catch (e: any) {
          // Hints-based CDN download failed. Return immediately for @lid (where
          // IDB fails), but allow non-@lid messages to fall through to Steps 1-5
          // so WA Store / IDB can provide updated media metadata.
          if (isLidMsg) {
            return {
              ok: false, reason: 'cdn_error', step: '0.5_hints_cdn',
              detail: `r=${(e as any)?.r} status=${(e as any)?.status} str=${String(e)}`,
              msgFoundVia: 'hints' as const,
            };
          }
        }
      }

      // ── Step 0: require WAWebCollections ──────────────────────────────────
      let WAWebCollections: any;
      try {
        WAWebCollections = g.require('WAWebCollections');
      } catch (e: any) {
        return { ok: false, reason: 'cdn_error', step: '0_require_collections', detail: String(e) };
      }

      // ── Step 1a: in-memory Msg store lookup ───────────────────────────────
      // WAWebCollections.Msg is a Backbone collection.  .get() is synchronous
      // and does NOT touch IndexedDB.  If it returns falsy, the message is not
      // yet indexed in the in-memory store — probably a timing race between the
      // 'message' event firing and the store being updated.
      let msg: any = null;
      let msgFoundVia: 'memory' | 'idb' | 'not_found' | 'error' = 'not_found';

      try {
        const inMemory = WAWebCollections.Msg.get(msgId);
        if (inMemory) { msg = inMemory; msgFoundVia = 'memory'; }
      } catch (e: any) {
        return {
          ok: false, reason: 'idb_error', step: '1a_Msg_get',
          detail: String(e), msgFoundVia: 'error',
        };
      }

      // ── Step 1b: IndexedDB fallback ───────────────────────────────────────
      // ONLY reached when the message is absent from the in-memory store AND
      // no hints were supplied (i.e. @c.us senders where IDB works correctly).
      if (!msg) {
        try {
          const idbResult = await WAWebCollections.Msg.getMessagesById([msgId]);
          const found = idbResult?.messages?.[0];
          if (found) { msg = found; msgFoundVia = 'idb'; }
        } catch (e: any) {
          return {
            ok: false, reason: 'idb_error', step: '1b_getMessagesById',
            detail: String(e), msgFoundVia: 'error',
          };
        }
      }

      if (!msg) return { ok: false, reason: 'no_msg', step: 'post_1b', msgFoundVia };

      // ── Media property dump ───────────────────────────────────────────────
      // Capture EVERY media-related property from the WA internal object.
      // Returned on every failure so that @lid messages can be compared with
      // normal messages that download successfully.
      //
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mediaDump: Record<string, any> = {};
      try {
        mediaDump['directPath']              = msg.directPath          ?? null;
        mediaDump['mediaKey']                = msg.mediaKey            ?? null;
        mediaDump['mediaKeyTimestamp']       = msg.mediaKeyTimestamp   ?? null;
        mediaDump['mimetype']                = msg.mimetype            ?? null;
        mediaDump['filesize']                = msg.size                ?? null;
        mediaDump['encFilehash']             = msg.encFilehash         ?? null;
        mediaDump['filehash']                = msg.filehash            ?? null;
        mediaDump['type']                    = msg.type                ?? null;
        mediaDump['mediaStage']              = msg.mediaData?.mediaStage ?? null;
        mediaDump['mediaType']               = msg.mediaType           ?? null;
        mediaDump['isViewOnce']              = msg.isViewOnce          ?? null;
        mediaDump['hasMedia_via_directPath'] = Boolean(msg.directPath);
        mediaDump['msgFoundVia']             = msgFoundVia;

        try { mediaDump['msgId_serialized'] = msg.id?._serialized ?? (typeof msg.id === 'string' ? msg.id : null); } catch { /**/ }
        try { mediaDump['msgId_remote']     = msg.id?.remote?._serialized ?? msg.id?.remote ?? null; } catch { /**/ }
        try { mediaDump['msgId_id']         = msg.id?.id         ?? null; } catch { /**/ }
        try { mediaDump['msgId_fromMe']     = msg.id?.fromMe     ?? null; } catch { /**/ }

        // Full key listing so we see every property on the WA internal object
        try { mediaDump['allMsgKeys']       = Object.keys(msg);                               } catch { /**/ }
        try { mediaDump['allMediaDataKeys'] = msg.mediaData ? Object.keys(msg.mediaData) : []; } catch { /**/ }

        // Serialise every non-function property for the complete picture
        const raw: Record<string, unknown> = {};
        try {
          for (const k of (mediaDump['allMsgKeys'] as string[] ?? [])) {
            try {
              const v = (msg as any)[k];
              if (typeof v !== 'function') raw[k] = v;
            } catch { /**/ }
          }
        } catch { /**/ }
        mediaDump['rawMsgProps'] = raw;
      } catch { /**/ }

      if (!msg.mediaData) {
        return { ok: false, reason: 'no_media_data', step: 'post_1b', msgFoundVia, mediaDump };
      }
      if (msg.mediaData.mediaStage === 'REUPLOADING') {
        return { ok: false, reason: 'reuploading', step: 'post_1b', msgFoundVia, mediaDump };
      }

      // ── Step 2: trigger WA's internal media resolution ────────────────────
      // If this throws a DataError (mediaKey === null → IDB lookup with null key),
      // the error is RECORDED in mediaDump['step2_error'] instead of silently
      // discarded.  Execution continues so the directPath poll can still succeed
      // if WA resolves the path asynchronously despite the error.
      if (msg.mediaData.mediaStage !== 'RESOLVED') {
        try {
          await msg.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1 });
        } catch (e: any) {
          // Do NOT rethrow — record and continue to the poll below.
          mediaDump['step2_error'] = String(e);
        }
      }

      // ── Step 3: poll until directPath is genuinely populated ──────────────
      // THE FIX FOR THE "r: r" BUG (whatsapp-web.js 1.34.7):
      //   WA sets mediaStage = 'RESOLVED' optimistically BEFORE writing
      //   directPath.  The library's downloadMedia() calls
      //   downloadAndMaybeDecrypt({directPath: null, …}) immediately → CDN
      //   rejects the null path → throws {r:'r'} → Puppeteer serialises it as
      //   "Error: r: r".  Our poll waits until directPath is genuinely set.
      const POLL_INTERVAL_MS = 300;
      const POLL_MAX         = 26; // up to ~8 seconds total
      let   polls            = 0;

      while (!msg.directPath && polls < POLL_MAX) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        // Refresh from the store — WA may update the same object in-place
        // or replace the reference entirely; handle both.
        const fresh = WAWebCollections.Msg.get(msgId);
        if (fresh) msg = fresh;
        polls++;
      }

      if (!msg.directPath) {
        mediaDump['directPath_after_poll'] = msg.directPath    ?? null;
        mediaDump['mediaStage_after_poll'] = msg.mediaData?.mediaStage ?? null;
        mediaDump['polls']                 = polls;
        return {
          ok: false, reason: 'no_directpath', step: 'post_3',
          detail: `mediaStage=${msg.mediaData?.mediaStage} polls=${polls}`,
          msgFoundVia, mediaDump,
        };
      }

      // ── Step 4: bail on known-bad media stages ────────────────────────────
      const stage: string = msg.mediaData.mediaStage ?? '';
      if (stage.includes('ERROR') || stage === 'FETCHING') {
        return {
          ok: false, reason: 'media_error', step: 'step_4',
          detail: `mediaStage=${stage}`, msgFoundVia, mediaDump,
        };
      }

      // ── Step 5: download and decrypt from CDN ─────────────────────────────
      try {
        const mockQpl = {
          addAnnotations() { return this; },
          addPoint()       { return this; },
        };
        const isImageType = msg.type === 'image' || msg.type === 'document' || !msg.type;
        const normalizedMsgMime = (msg.mimetype || '').split(';')[0].trim().toLowerCase();
        const hasUsableMime = Boolean(normalizedMsgMime && normalizedMsgMime !== 'application/octet-stream');
        const requestMime = hasUsableMime
          ? normalizedMsgMime
          : (isImageType ? 'image/jpeg' : (normalizedMsgMime || 'image/jpeg'));

        const decrypted = await g.require('WAWebDownloadManager')
          .downloadManager.downloadAndMaybeDecrypt({
            directPath:        msg.directPath,
            encFilehash:       msg.encFilehash,
            filehash:          msg.filehash,
            mediaKey:          msg.mediaKey,
            mediaKeyTimestamp: msg.mediaKeyTimestamp,
            type:              msg.type,
            mimetype:          requestMime,
            signal:            new AbortController().signal,
            downloadQpl:       mockQpl,
          });

        if (!decrypted || decrypted.byteLength === 0) {
          return {
            ok: false,
            reason: 'media_error',
            step: 'step_5_empty_buffer',
            detail: 'Decrypted media buffer was empty (0 bytes)',
            msgFoundVia,
            mediaDump,
          };
        }

        const detectedMime = sniffImageMime(decrypted);

        if (!hasUsableMime && isImageType && !detectedMime) {
          return {
            ok: false,
            reason: 'media_error',
            step: 'step_5_magic_bytes',
            detail: 'Decrypted data does not match JPEG, PNG, WebP or GIF signatures',
            msgFoundVia,
            mediaDump,
          };
        }

        const finalMime = detectedMime ?? (hasUsableMime ? normalizedMsgMime : 'image/jpeg');
        const data = await g.WWebJS.arrayBufferToBase64Async(decrypted);

        if (!data || data.length === 0) {
          return {
            ok: false,
            reason: 'media_error',
            step: 'step_5_empty_base64',
            detail: 'Converted base64 media payload was empty',
            msgFoundVia,
            mediaDump,
          };
        }

        return {
          ok:       true,
          data,
          mimetype: finalMime,
          filename: msg.filename ?? null,
          filesize: msg.size     ?? decrypted.byteLength ?? null,
        };
      } catch (e: any) {
        // Capture the CDN error as structured data — prevents the {r:'r'}
        // serialisation problem where Puppeteer turns a thrown plain object
        // into the misleading "Error: r: r" string.
        return {
          ok: false, reason: 'cdn_error', step: 'step_5',
          detail: `r=${e?.r} status=${e?.status} str=${String(e)}`,
          msgFoundVia, mediaDump,
        };
      }

      // NOTE: There is intentionally no outer catch.  Every code path above has
      // its own guard.  If a genuinely unexpected error escapes (e.g. a new WA
      // Web internal API change), Puppeteer surfaces it as a real exception in
      // the Node.js logs — far more useful than the previous "outer: <error>"
      // bucket that hid the step and all context.
    },
    msgId,
    mediaHints ?? null,
  );

  // ── Post-evaluate diagnostics ─────────────────────────────────────────────
  // Log the mediaDump and step label returned by the evaluate so that every
  // failed download produces a complete picture in the logs without requiring
  // a second repro.
  if (raw && !raw.ok) {
    logger.info('[media:dump] Download failed — browser-side diagnostics', {
      msgId,
      step:        raw.step        ?? null,
      reason:      raw.reason      ?? null,
      detail:      raw.detail      ?? null,
      msgFoundVia: raw.msgFoundVia ?? null,
      mediaDump:   raw.mediaDump   ?? null,
    });
  }

  if (!raw || !raw.ok) {
    return (raw as MediaDownloadResult) ?? { ok: false, reason: 'cdn_error', detail: 'null from evaluate' };
  }

  if (typeof raw.data !== 'string' || raw.data.length === 0) {
    return {
      ok: false,
      reason: 'media_error',
      step: 'node_empty_data',
      detail: 'Browser returned ok=true with empty base64 data',
    };
  }

  // Node-side magic-byte confirmation: if payload is valid base64 image data,
  // ensure the exact detected MIME type is preserved on the resulting MessageMedia.
  let finalMime = String(raw.mimetype || 'image/jpeg').split(';')[0].trim().toLowerCase() || 'image/jpeg';
  try {
    const headerBytes = Buffer.from(raw.data.slice(0, 48), 'base64');
    const detected = detectImageMimeType(headerBytes);
    if (detected) {
      finalMime = detected;
    }
  } catch {
    // Keep sanitized raw.mimetype on slice/base64 parse fallback
  }

  // MessageMedia constructor: (mimetype, data, filename?, filesize?)
  return new MessageMedia(finalMime, raw.data, raw.filename ?? undefined, raw.filesize ?? undefined);
}

export async function getBrowserDiagnostics(restaurantId: number): Promise<BrowserDiagnostics> {
  const managed = clients.get(restaurantId);
  const fallback: BrowserDiagnostics = {
    clientStatus: 'not_initialised',
    browserConnected: false,
    pageClosed: true,
    pageUrl: null,
  };

  if (!managed) return fallback;

  fallback.clientStatus = managed.status;

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const browser = (managed.client as any).pupBrowser;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const page   = (managed.client as any).pupPage;

    const browserConnected = !!browser && !!browser.isConnected?.();
    const pageClosed       = !page || !!page.isClosed?.();
    let pageUrl: string | null = null;

    if (page && !pageClosed) {
      try { pageUrl = page.url?.() ?? null; } catch { /* ignore */ }
    }

    return { clientStatus: managed.status, browserConnected, pageClosed, pageUrl };
  } catch {
    return { ...fallback, clientStatus: managed.status };
  }
}

// ── IDB interceptor ────────────────────────────────────────────────────────────

/**
 * Inject a monkey-patch of IDBObjectStore.prototype.get into the live
 * WhatsApp Web page.  Every IDB get() call — valid or invalid — is recorded
 * in window.__idbProbe so that follow-up evaluate() calls can read exactly
 * what key was passed to IndexedDB at the moment of failure.
 *
 * Called once from the 'ready' handler; safe to call again (guards against
 * double-patching with the __idbProbe.patched flag).
 */
async function injectIdbInterceptor(managed: ManagedClient): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const page = (managed.client as any).pupPage;
  if (!page || page.isClosed()) {
    logger.warn(`[idb-probe] Cannot inject IDB interceptor for restaurant ${managed.restaurantId} — page not available`);
    return;
  }
  try {
    await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const g = globalThis as any;
      if (g.__idbProbe?.patched) {
        console.log('[idb-probe] already patched — skipping');
        return;
      }
      g.__idbProbe = { calls: [], errors: [], patched: false };

      // Access IDBObjectStore through globalThis to avoid TypeScript DOM-lib errors.
      // This code runs inside pupPage.evaluate() — it executes in the browser, not Node.js.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const IDBObjectStoreProto = (g.IDBObjectStore as any).prototype;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const origGet = IDBObjectStoreProto.get;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      IDBObjectStoreProto.get = function(query: any) {
        const isInvalid =
          query === undefined ||
          query === null ||
          (Array.isArray(query) && query.some((k: unknown) => k === undefined || k === null));

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const entry: any = {
          ts:           Date.now(),
          storeName:    this.name,
          queryType:    typeof query,
          isArray:      Array.isArray(query),
          isInvalid,
          queryPreview: (() => {
            try { return JSON.stringify(query); } catch(_) { return String(query); }
          })(),
        };

        if (isInvalid) {
          try { entry.stack = new Error('idb-probe: invalid key').stack; } catch(_) { /**/ }
          g.__idbProbe.errors.push(entry);
        }

        g.__idbProbe.calls.push(entry);
        // Rolling window — keep the last 1 000 calls
        if (g.__idbProbe.calls.length > 1000) {
          g.__idbProbe.calls.splice(0, g.__idbProbe.calls.length - 1000);
        }

        return origGet.call(this, query);
      };

      g.__idbProbe.patched = true;
      console.log('[idb-probe] IDBObjectStore.prototype.get patched — monitoring all IDB gets');
    });
    logger.info(`[idb-probe] IDB interceptor injected for restaurant ${managed.restaurantId}`);
  } catch (err) {
    logger.warn(`[idb-probe] Failed to inject IDB interceptor for restaurant ${managed.restaurantId}`, {
      error: errMsg(err),
    });
  }
}

// ── Message IDB probe ──────────────────────────────────────────────────────────

/** Shape of a serialised WA internal Msg object returned by the probe. */
export interface WaMsgSnapshot {
  found:             boolean;
  error:             string | null;
  msgId_serialized:  string | null;
  msgId_remote:      string | null;
  msgId_id:          string | null;
  msgId_fromMe:      boolean | null;
  directPath:        string | null;
  mediaKey:          string | null;
  mediaKeyTimestamp: number | null;
  mimetype:          string | null;
  mediaStage:        string | null;
  allKeys:           string[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rawProps:          Record<string, any> | null;
}

export interface MsgIdbProbeResult {
  msgId:       string;
  /** Result of WAWebCollections.Msg.get(msgId) — synchronous, in-memory only. */
  mem:         WaMsgSnapshot;
  /** Result of WAWebCollections.Msg.getMessagesById([msgId]) — async, hits IndexedDB. */
  idb:         WaMsgSnapshot;
  /** IDB key(s) passed to objectStore.get() during the getMessagesById() call. */
  interceptor: {
    patched:             boolean;
    totalCallsEver:      number;
    /** Every IDB get() call that fired while getMessagesById([msgId]) was running. */
    callsDuringGetById:  Array<{
      storeName:    string;
      queryPreview: string;
      queryType:    string;
      isArray:      boolean;
      isInvalid:    boolean;
    }>;
    /** Every invalid-key call recorded since the interceptor was injected. */
    allInvalidKeyCalls: Array<{
      storeName:    string;
      queryPreview: string;
      stack?:       string;
    }>;
  };
}

/**
 * TEST 4 core: run in the live page to probe the WA internal Msg store.
 *
 * Called automatically before every IMAGE download (incomingMessages.ts) and
 * on-demand via POST /api/diag/idb-probe.
 *
 * Returns:
 *   mem  — what WAWebCollections.Msg.get(msgId) found (in-memory, no IDB)
 *   idb  — what getMessagesById([msgId]) found or threw (IndexedDB)
 *   interceptor — the exact IDB key(s) that were passed to objectStore.get()
 *                 during the getMessagesById() call
 */
export async function probeMsgIdb(
  restaurantId: number,
  msgId:        string,
): Promise<MsgIdbProbeResult | { error: string }> {
  const managed = clients.get(restaurantId);
  if (!managed) return { error: 'no managed client' };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const page = (managed.client as any).pupPage;
  if (!page || page.isClosed()) return { error: 'pupPage closed or missing' };

  try {
    const result: MsgIdbProbeResult = await page.evaluate(async (msgId: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const g   = globalThis as any;
      const WAC = g.require('WAWebCollections');

      /** Safely serialise a WA internal Msg object to a plain object. */
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      function snap(msg: any, error: string | null): any {
        if (!msg) {
          return {
            found: false, error,
            msgId_serialized: null, msgId_remote: null, msgId_id: null,
            msgId_fromMe: null, directPath: null, mediaKey: null,
            mediaKeyTimestamp: null, mimetype: null, mediaStage: null,
            allKeys: [], rawProps: null,
          };
        }
        const allKeys: string[] = [];
        try { allKeys.push(...Object.keys(msg)); } catch(_) { /**/ }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rawProps: Record<string, any> = {};
        for (const k of allKeys) {
          try {
            const v = msg[k];
            if (typeof v !== 'function') rawProps[k] = v;
          } catch(_) { /**/ }
        }

        return {
          found: true,
          error: null,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          msgId_serialized:  (() => { try { return (msg as any).id?._serialized ?? null; }  catch(_) { return null; } })(),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          msgId_remote:      (() => { try { const r = (msg as any).id?.remote; return r?._serialized ?? r ?? null; } catch(_) { return null; } })(),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          msgId_id:          (() => { try { return (msg as any).id?.id      ?? null; }  catch(_) { return null; } })(),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          msgId_fromMe:      (() => { try { return (msg as any).id?.fromMe  ?? null; }  catch(_) { return null; } })(),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          directPath:        (msg as any).directPath          ?? null,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          mediaKey:          (msg as any).mediaKey            ?? null,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          mediaKeyTimestamp: (msg as any).mediaKeyTimestamp   ?? null,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          mimetype:          (msg as any).mimetype            ?? null,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          mediaStage:        (msg as any).mediaData?.mediaStage ?? null,
          allKeys,
          rawProps,
        };
      }

      // ── Step 1: in-memory synchronous lookup (NO IndexedDB) ────────────────
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let memMsg: any  = null;
      let memErr: string | null = null;
      try   { memMsg = WAC.Msg.get(msgId) || null; }
      catch (e: any) { memErr = String(e); }
      const memSnap = snap(memMsg, memErr);

      // ── Capture IDB call count before IDB lookup ────────────────────────────
      const callsBefore: number = g.__idbProbe?.calls?.length ?? 0;

      // ── Step 2: IndexedDB async lookup ─────────────────────────────────────
      // THIS IS THE SUSPECTED DataError SOURCE:
      // For @lid IDs (false_<LID>@lid_<HEXID>), WA Web builds a composite IDB
      // key [remoteJid, localId].  If remoteJid normalisation returns undefined,
      // IDBObjectStore.get([undefined, localId]) throws:
      //   DataError: Failed to execute 'get' on 'IDBObjectStore':
      //              No key or key range specified.
      // The IDB interceptor records exactly what key was constructed.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let idbMsg: any  = null;
      let idbErr: string | null = null;
      try {
        const r = await WAC.Msg.getMessagesById([msgId]);
        idbMsg = r?.messages?.[0] || null;
      } catch (e: any) { idbErr = String(e); }
      const idbSnap = snap(idbMsg, idbErr);

      // ── Read IDB interceptor state ─────────────────────────────────────────
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const allCalls: any[]   = g.__idbProbe?.calls   ?? [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const allErrors: any[]  = g.__idbProbe?.errors  ?? [];
      const callsDuringGetById = allCalls.slice(callsBefore).map((c: any) => ({
        storeName:    c.storeName    as string,
        queryPreview: c.queryPreview as string,
        queryType:    c.queryType    as string,
        isArray:      c.isArray      as boolean,
        isInvalid:    c.isInvalid    as boolean,
      }));

      return {
        msgId,
        mem:  memSnap,
        idb:  idbSnap,
        interceptor: {
          patched:            g.__idbProbe?.patched     ?? false,
          totalCallsEver:     allCalls.length,
          callsDuringGetById,
          allInvalidKeyCalls: allErrors.map((e: any) => ({
            storeName:    e.storeName    as string,
            queryPreview: e.queryPreview as string,
            stack:        e.stack        as string | undefined,
          })),
        },
      };
    }, msgId);

    return result;
  } catch (err) {
    return { error: `evaluate threw: ${errMsg(err)}` };
  }
}

// ── Read accumulated IDB interceptor state ────────────────────────────────────

export interface IdbInterceptorState {
  patched:            boolean;
  totalCallsEver:     number;
  recentCalls:        Array<{ storeName: string; queryPreview: string; isArray: boolean; isInvalid: boolean }>;
  allInvalidKeyCalls: Array<{ storeName: string; queryPreview: string; stack?: string }>;
}

/**
 * Read window.__idbProbe from the live page.
 * Returns null if no client / page is available.
 */
export async function readIdbInterceptorState(
  restaurantId: number,
): Promise<IdbInterceptorState | null> {
  const managed = clients.get(restaurantId);
  if (!managed) return null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const page = (managed.client as any).pupPage;
  if (!page || page.isClosed()) return null;

  try {
    return await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const g = globalThis as any;
      const probe = g.__idbProbe;
      if (!probe) return { patched: false, totalCallsEver: 0, recentCalls: [], allInvalidKeyCalls: [] };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const recentCalls = (probe.calls as any[]).slice(-50).map((c: any) => ({
        storeName:    c.storeName    as string,
        queryPreview: c.queryPreview as string,
        isArray:      c.isArray      as boolean,
        isInvalid:    c.isInvalid    as boolean,
      }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const allInvalidKeyCalls = (probe.errors as any[]).map((e: any) => ({
        storeName:    e.storeName    as string,
        queryPreview: e.queryPreview as string,
        stack:        e.stack        as string | undefined,
      }));
      return {
        patched:         probe.patched as boolean,
        totalCallsEver:  (probe.calls  as unknown[]).length,
        recentCalls,
        allInvalidKeyCalls,
      };
    });
  } catch (err) {
    logger.warn(`[idb-probe] readIdbInterceptorState failed for restaurant ${restaurantId}`, {
      error: errMsg(err),
    });
    return null;
  }
}

// ── Page screenshot ────────────────────────────────────────────────────────────

/**
 * TEST 3: capture a PNG screenshot of the live WhatsApp Web page.
 * Returns base64-encoded PNG, or null if the page is unavailable.
 */
export async function capturePageScreenshot(restaurantId: number): Promise<string | null> {
  const managed = clients.get(restaurantId);
  if (!managed) return null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const page = (managed.client as any).pupPage;
  if (!page || page.isClosed()) return null;

  try {
    const buf = await page.screenshot({ type: 'png', fullPage: false }) as Buffer;
    return buf.toString('base64');
  } catch (err) {
    logger.warn(`[diag] screenshot failed for restaurant ${restaurantId}`, { error: errMsg(err) });
    return null;
  }
}

export async function reportClientFailure(restaurantId: number, error: unknown): Promise<boolean> {
  if (!isRecoverableClientFailure(error)) return false;

  const validId = assertValidRestaurantId(restaurantId);
  const managed = clients.get(validId);
  const rec = getOrCreateRecord(validId);
  if (!managed || rec.activeAttemptId !== managed.attemptId) return false;
  if (rec.lifecycleState === 'reconnecting' || rec.lifecycleState === 'session_expired') return false;

  const kind = classifyError(error);
  const msg  = errMsg(error);

  if (kind === 'timeout' || kind === 'detached_frame') {
    const healthy = await isBrowserHealthy(managed.client);
    if (healthy) {
      logger.warn(
        `[wa] Transient Puppeteer error for restaurant ${validId} — browser is healthy, skipping reconnect`,
        { kind, error: msg }
      );
      return true;
    }
  }

  logger.error(
    `[wa] Dead Puppeteer page/frame detected for restaurant ${validId} — scheduling reconnect`,
    { kind, error: msg }
  );

  scheduleReconnect(managed, kind === 'browser_closed' ? 'BROWSER_CLOSED' : 'FRAME_DETACHED').catch((err) => {
    logger.error(`[wa] Error in scheduleReconnect triggered by reportClientFailure for restaurant ${validId}`, {
      error: errMsg(err),
    });
  });

  return true;
}
