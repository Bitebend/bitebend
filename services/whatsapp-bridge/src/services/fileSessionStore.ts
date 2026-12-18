import fs from 'fs';
import path from 'path';
import config from '../config';
import logger from '../utils/logger';

const CHROMIUM_LOCK_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'] as const;

export function assertValidRestaurantId(restaurantId: number): number {
  if (!Number.isInteger(restaurantId) || restaurantId <= 0) {
    throw new Error(`Invalid restaurantId: ${String(restaurantId)}`);
  }
  return restaurantId;
}

function resolveSessionBaseDir(): string {
  return path.resolve(config.sessionDir);
}

function assertConfinedPath(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(resolvedBase + path.sep)
  ) {
    throw new Error(`Path escapes configured sessionDir: ${resolvedTarget}`);
  }
  return resolvedTarget;
}

function sessionPath(restaurantId: number): string {
  const validId = assertValidRestaurantId(restaurantId);
  const baseDir = resolveSessionBaseDir();
  return assertConfinedPath(baseDir, path.join(baseDir, `restaurant_${validId}`));
}

export function getClientProfilePath(restaurantId: number): string {
  const validId = assertValidRestaurantId(restaurantId);
  const restDir = sessionPath(validId);
  return assertConfinedPath(restDir, path.join(restDir, `session-restaurant_${validId}`));
}

export interface SessionStorageInspection {
  exists: boolean;
  sessionSubdirExists: boolean;
  hasAuthArtifacts: boolean;
  lockFilesPresent: string[];
  lastModifiedAt: string | null;
}

function isPidAliveOnHost(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    // On Linux, also check /proc/<pid>/cmdline if readable so we don't confuse
    // an unrelated recycled PID with Chromium when running inside Docker.
    try {
      const cmdlinePath = `/proc/${pid}/cmdline`;
      if (fs.existsSync(cmdlinePath)) {
        const cmdline = fs.readFileSync(cmdlinePath, 'utf8').toLowerCase();
        if (cmdline && !cmdline.includes('chrom')) {
          return false;
        }
      }
    } catch {
      // Ignore /proc read failures on non-Linux hosts
    }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means process exists under another user; ESRCH means dead.
    return code === 'EPERM';
  }
}

function isChromiumLockHeld(lockPath: string): boolean {
  try {
    const stat = fs.lstatSync(lockPath);
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(lockPath);
      const match = target.match(/-(\d+)$/);
      if (match) {
        const pid = Number(match[1]);
        return isPidAliveOnHost(pid);
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function inspectSessionStorage(restaurantId: number): SessionStorageInspection {
  const dir = sessionPath(restaurantId);
  if (!fs.existsSync(dir)) {
    return {
      exists: false,
      sessionSubdirExists: false,
      hasAuthArtifacts: false,
      lockFilesPresent: [],
      lastModifiedAt: null,
    };
  }

  let dirEntries: string[] = [];
  try {
    dirEntries = fs.readdirSync(dir);
  } catch {
    dirEntries = [];
  }

  const profileDir = getClientProfilePath(restaurantId);
  const sessionSubdirExists = fs.existsSync(profileDir);

  let hasAuthArtifacts = false;
  const lockFilesPresent: string[] = [];
  let latestMtimeMs = 0;

  try {
    latestMtimeMs = fs.statSync(dir).mtimeMs;
  } catch {
    // ignore
  }

  if (sessionSubdirExists) {
    try {
      const profileEntries = fs.readdirSync(profileDir);
      for (const lockName of CHROMIUM_LOCK_FILES) {
        if (profileEntries.includes(lockName)) {
          lockFilesPresent.push(lockName);
        }
      }
      const defaultDir = path.join(profileDir, 'Default');
      if (fs.existsSync(defaultDir)) {
        const defaultEntries = fs.readdirSync(defaultDir);
        const authIndicators = [
          'IndexedDB',
          'Local Storage',
          'Session Storage',
          'Cookies',
          'Service Worker',
          'Preferences',
        ];
        hasAuthArtifacts = authIndicators.some((name) => defaultEntries.includes(name));
        try {
          latestMtimeMs = Math.max(latestMtimeMs, fs.statSync(defaultDir).mtimeMs);
        } catch {
          // ignore
        }
      } else {
        // Check for any non-lock entry inside profileDir
        hasAuthArtifacts = profileEntries.some(
          (entry) => !(CHROMIUM_LOCK_FILES as readonly string[]).includes(entry),
        );
      }
    } catch {
      // ignore
    }
  } else {
    hasAuthArtifacts = dirEntries.length > 0;
  }

  return {
    exists: dirEntries.length > 0,
    sessionSubdirExists,
    hasAuthArtifacts,
    lockFilesPresent,
    lastModifiedAt: latestMtimeMs > 0 ? new Date(latestMtimeMs).toISOString() : null,
  };
}

/**
 * Removes ONLY stale Chromium SingletonLock/Socket/Cookie files when no live
 * Chromium process holds them. Never deletes actual WhatsApp session files.
 */
export function cleanupStaleChromiumLocks(restaurantId: number): {
  removed: string[];
  activeLocksRemaining: string[];
} {
  const profileDir = getClientProfilePath(restaurantId);
  if (!fs.existsSync(profileDir)) {
    return { removed: [], activeLocksRemaining: [] };
  }

  const removed: string[] = [];
  const activeLocksRemaining: string[] = [];

  for (const lockName of CHROMIUM_LOCK_FILES) {
    const lockPath = assertConfinedPath(profileDir, path.join(profileDir, lockName));
    if (!fs.existsSync(lockPath)) {
      // Also handle dangling symlinks (fs.existsSync returns false for broken symlinks!)
      try {
        fs.lstatSync(lockPath);
      } catch {
        continue;
      }
    }

    if (lockName === 'SingletonLock' && isChromiumLockHeld(lockPath)) {
      activeLocksRemaining.push(lockName);
      continue;
    }

    try {
      fs.unlinkSync(lockPath);
      removed.push(lockName);
    } catch (err) {
      logger.warn(`[session-store] Failed removing stale ${lockName} for restaurant ${restaurantId}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (removed.length > 0) {
    logger.info(
      `[session-store] Cleaned stale Chromium lock file(s) for restaurant ${restaurantId}: ${removed.join(', ')}`,
    );
  }

  return { removed, activeLocksRemaining };
}

export function listSavedSessionRestaurantIds(): number[] {
  const baseDir = resolveSessionBaseDir();
  if (!fs.existsSync(baseDir)) return [];

  const ids: number[] = [];
  try {
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const match = entry.name.match(/^restaurant_(\d+)$/);
      if (!match) continue;
      const id = Number(match[1]);
      if (Number.isInteger(id) && id > 0 && sessionExists(id)) {
        ids.push(id);
      }
    }
  } catch (err) {
    logger.warn('[session-store] Failed scanning session directory', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return ids.sort((a, b) => a - b);
}

export function ensureSessionDir(restaurantId: number): void {
  const dir = sessionPath(restaurantId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    logger.debug(`Created session directory: ${dir}`);
  }
}

export function sessionExists(restaurantId: number): boolean {
  const dir = sessionPath(restaurantId);
  try {
    return fs.existsSync(dir) && fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

export function deleteSessionFiles(restaurantId: number): void {
  const dir = sessionPath(restaurantId);
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
    logger.info(`Deleted session files for restaurant ${restaurantId}`);
  }
}

export function getSessionDataPath(restaurantId: number): string {
  ensureSessionDir(restaurantId);
  return sessionPath(restaurantId);
}
