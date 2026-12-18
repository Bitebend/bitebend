import { Request, Response } from 'express';
import {
  initClient,
  disconnectClient,
  getAllStatuses,
  getDiagnostics,
  getQrStatus,
  refreshStatus,
  type ConnectMode,
} from '../services/whatsappClient';
import logger from '../utils/logger';

function parsePositiveId(raw: unknown): number | null {
  const num = typeof raw === 'number' ? raw : parseInt(String(raw ?? ''), 10);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

export async function connectWhatsApp(req: Request, res: Response): Promise<void> {
  const restaurantId = parsePositiveId(req.body?.restaurantId);
  if (!restaurantId) {
    res.status(400).json({ success: false, error: 'Valid restaurantId is required' });
    return;
  }

  const rawMode = req.body?.mode;
  let mode: ConnectMode = 'resume';
  if (rawMode !== undefined) {
    if (rawMode !== 'resume' && rawMode !== 'fresh_qr') {
      res.status(400).json({
        success: false,
        error: 'mode must be either "resume" or "fresh_qr"',
      });
      return;
    }
    mode = rawMode;
  }

  try {
    const result = await initClient(restaurantId, { mode });
    if (result.conflict) {
      res.status(409).json(result);
      return;
    }
    if (!result.success) {
      res.status(502).json(result);
      return;
    }
    res.json({
      ...result,
      message: result.inProgress
        ? 'WhatsApp connection is already starting.'
        : 'WhatsApp client initialising. Listen for QR and status updates.',
    });
  } catch (err) {
    const msg = (err as Error).message;
    logger.error('connectWhatsApp error', { restaurantId, error: msg });
    res.status(500).json({ success: false, error: msg });
  }
}

export async function disconnectWhatsApp(req: Request, res: Response): Promise<void> {
  const restaurantId = parsePositiveId(req.body?.restaurantId);
  if (!restaurantId) {
    res.status(400).json({ success: false, error: 'Valid restaurantId is required' });
    return;
  }

  try {
    const result = await disconnectClient(restaurantId);
    res.json({
      ...result,
      message: `Restaurant ${restaurantId} disconnected`,
    });
  } catch (err) {
    const msg = (err as Error).message;
    logger.error('disconnectWhatsApp error', { restaurantId, error: msg });
    res.status(500).json({ success: false, error: msg });
  }
}

export function getStatus(req: Request, res: Response): void {
  const restaurantId = parsePositiveId(req.params.restaurantId);
  if (!restaurantId) {
    res.status(400).json({ success: false, error: 'Valid restaurantId is required' });
    return;
  }
  const diagnostics = getDiagnostics(restaurantId);
  res.json({
    success: true,
    restaurantId,
    status: diagnostics.status,
    lifecycleState: diagnostics.lifecycleState,
    diagnostics,
  });
}

export async function refreshStatusHandler(req: Request, res: Response): Promise<void> {
  const restaurantId = parsePositiveId(req.params.restaurantId);
  if (!restaurantId) {
    res.status(400).json({ success: false, error: 'Valid restaurantId is required' });
    return;
  }
  try {
    const diagnostics = await refreshStatus(restaurantId);
    res.json({
      success: true,
      restaurantId,
      status: diagnostics.status,
      lifecycleState: diagnostics.lifecycleState,
      diagnostics,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
}

export function getAllStatus(_req: Request, res: Response): void {
  const statuses = getAllStatuses();
  res.json({ success: true, statuses });
}

export function getQrStatusHandler(req: Request, res: Response): void {
  const restaurantId = parsePositiveId(req.params.restaurantId);
  if (!restaurantId) {
    res.status(400).json({ success: false, error: 'Valid restaurantId is required' });
    return;
  }
  const result = getQrStatus(restaurantId);
  if (result.qr) {
    logger.info(
      `[qr:rest] QR served via REST for restaurant ${restaurantId} — state=${result.lifecycleState} expiresAt=${result.expiresAt}`,
    );
  } else {
    logger.debug(
      `[qr:rest] QR status polled for restaurant ${restaurantId} — state=${result.lifecycleState} qr=null`,
    );
  }
  res.json({ success: true, restaurantId, ...result });
}
