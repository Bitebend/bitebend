import crypto from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import config from '../config';
import logger from '../utils/logger';

function safeTimingEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export interface SocketTokenPayload {
  restaurantId: number;
  userId?: number;
  exp: number;
}

export function verifySocketToken(
  token: string,
  secret: string,
): SocketTokenPayload | null {
  if (!token || !secret) return null;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return null;
  const data = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!data || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(data)
    .digest('base64url');
  if (!safeTimingEqual(sig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(data, 'base64url').toString('utf8'),
    ) as Partial<SocketTokenPayload>;
    if (
      typeof parsed.restaurantId !== 'number' ||
      !Number.isInteger(parsed.restaurantId) ||
      parsed.restaurantId <= 0 ||
      typeof parsed.exp !== 'number' ||
      Date.now() > parsed.exp
    ) {
      return null;
    }
    return {
      restaurantId: parsed.restaurantId,
      userId: parsed.userId,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export function requireApiSecret(req: Request, res: Response, next: NextFunction): void {
  if (!config.bridgeApiSecret) {
    logger.warn('BRIDGE_API_SECRET not set – API is unprotected!');
    next();
    return;
  }

  const provided = req.headers['x-bridge-secret'];
  if (typeof provided !== 'string' || !safeTimingEqual(provided, config.bridgeApiSecret)) {
    res.status(401).json({ success: false, error: 'Unauthorised' });
    return;
  }

  // Optional defense-in-depth tenant assertion when api-server passes x-verified-restaurant-id
  const verifiedTenantRaw = req.headers['x-verified-restaurant-id'];
  if (typeof verifiedTenantRaw === 'string' && verifiedTenantRaw.trim() !== '') {
    const verifiedTenantId = Number(verifiedTenantRaw);
    const pathMatch = req.path.match(
      /^\/(?:whatsapp\/(?:status|qr-status|refresh)|diag\/(?:screenshot|idb-interceptor))\/([^/]+)$/,
    );
    const paramIdRaw = req.params?.restaurantId ?? pathMatch?.[1];
    const bodyIdRaw = req.body?.restaurantId;
    const queryIdRaw = req.query?.restaurantId;
    const rawTarget = paramIdRaw ?? bodyIdRaw ?? queryIdRaw;
    if (rawTarget !== undefined && rawTarget !== null && rawTarget !== '') {
      const targetId = Number(rawTarget);
      if (!Number.isInteger(verifiedTenantId) || !Number.isInteger(targetId) || verifiedTenantId !== targetId) {
        res.status(403).json({ success: false, error: 'Tenant mismatch' });
        return;
      }
    }
  }

  next();
}
