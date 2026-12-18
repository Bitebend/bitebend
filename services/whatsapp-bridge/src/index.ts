import 'dotenv/config';
import http from 'http';
import crypto from 'node:crypto';
import express, { Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'path';
import { Server as SocketIOServer } from 'socket.io';

import config from './config';
import logger from './utils/logger';
import routes from './routes';
import { verifySocketToken } from './middlewares/auth';
import {
  setSocketIO,
  getPendingQr,
  getDiagnostics,
  markQrDeliveredToSubscriber,
  hydrateDiskSessions,
  startHeartbeatMonitor,
  CHROMIUM_PATH,
  downloadMediaDirect,
} from './services/whatsappClient';
import { startRetryWorker } from './services/mediaQueue';

process.on('unhandledRejection', (reason: unknown) => {
  logger.error('[bridge] Unhandled promise rejection — bridge continues', {
    reason: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

process.on('uncaughtException', (err: Error) => {
  logger.error('[bridge] Uncaught exception — bridge continues', {
    error: err.message,
    stack: err.stack,
  });
});

const app: Express = express();
const httpServer = http.createServer(app);

const io = new SocketIOServer(httpServer, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

setSocketIO(io);

function safeSecretMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

// Enforce strict restaurant-level tenant isolation on Socket.IO room joins
io.use((socket, next) => {
  const rawId = socket.handshake.query.restaurantId;
  const restaurantId = parseInt(String(rawId ?? ''), 10);
  if (!Number.isInteger(restaurantId) || restaurantId <= 0) {
    logger.warn(`[ws:auth] Rejected socket without valid restaurantId (socketId=${socket.id})`);
    next(new Error('Invalid restaurantId'));
    return;
  }

  if (config.bridgeApiSecret) {
    const headerSecret = socket.handshake.headers['x-bridge-secret'];
    const verifiedTenantHeader = socket.handshake.headers['x-verified-restaurant-id'];
    const rawToken =
      (socket.handshake.auth?.token as string | undefined) ||
      (socket.handshake.query?.token as string | undefined);

    const proxySecretValid =
      typeof headerSecret === 'string' &&
      safeSecretMatch(headerSecret, config.bridgeApiSecret) &&
      typeof verifiedTenantHeader === 'string' &&
      Number(verifiedTenantHeader) === restaurantId;

    const tokenPayload = rawToken
      ? verifySocketToken(rawToken, config.bridgeApiSecret)
      : null;
    const tokenValid = Boolean(tokenPayload && tokenPayload.restaurantId === restaurantId);

    if (!proxySecretValid && !tokenValid) {
      logger.warn(
        `[ws:auth] Rejected unauthorized or cross-tenant socket connection (socketId=${socket.id}, restaurantId=${restaurantId})`,
      );
      next(new Error('Unauthorized'));
      return;
    }
  }

  socket.data.restaurantId = restaurantId;
  next();
});

io.on('connection', (socket) => {
  const restaurantId: number = socket.data.restaurantId;
  const transport = socket.conn.transport.name;
  const room = `restaurant_${restaurantId}`;

  socket.join(room);
  const size = io.sockets.adapter.rooms.get(room)?.size ?? 0;
  logger.info(
    `[ws:trace] Joined room ${room} — subscribers=${size} transport=${transport} socketId=${socket.id}`,
  );

  // Immediately push full current diagnostics so client reconciles state cleanly
  const diag = getDiagnostics(restaurantId);
  socket.emit('whatsapp:status', {
    restaurantId,
    status: diag.status,
    lifecycleState: diag.lifecycleState,
    diagnostics: diag,
  });

  // Re-deliver any cached non-expired QR to late-joining sockets
  const pendingQr = getPendingQr(restaurantId);
  if (pendingQr) {
    logger.info(
      `[qr:socket] QR served via Socket.IO to socket id=${socket.id} room=${room} qrLength=${pendingQr.length}`,
    );
    socket.emit('whatsapp:qr', {
      restaurantId,
      qr: pendingQr,
      generatedAt: diag.qrState.generatedAt,
      expiresAt: diag.qrState.expiresAt,
    });
    markQrDeliveredToSubscriber(restaurantId);
  }

  socket.conn.on('upgrade', (newTransport) => {
    logger.info(
      `[ws:trace] Transport upgraded ${transport} → ${newTransport.name} (socketId=${socket.id})`,
    );
  });

  socket.on('disconnect', (reason) => {
    logger.info(`[ws:trace] Socket disconnected id=${socket.id} reason=${reason}`);
  });
});

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

app.use(
  morgan('combined', {
    stream: { write: (msg) => logger.http(msg.trim()) },
    skip: (req) => req.url === '/health',
  })
);

app.use('/uploads', express.static(path.resolve(config.uploadsDir)));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'whatsapp-bridge', ts: new Date().toISOString() });
});

app.use('/api', routes);

app.use((_req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error('Unhandled error', { error: err.message, stack: err.stack });
  res.status(500).json({ success: false, error: 'Internal server error' });
});

// Perform non-destructive startup discovery of saved sessions before accepting requests
hydrateDiskSessions();

if (require.main === module) {
  httpServer.listen(config.port, () => {
    logger.info('='.repeat(60));
    logger.info(`WhatsApp Bridge running on port ${config.port} [${config.nodeEnv}]`);
    logger.info(`  Health check  : http://localhost:${config.port}/health`);
    logger.info(`  Session store : ${config.sessionStore}`);
    logger.info(`  Session dir   : ${config.sessionDir}`);
    logger.info(`  Bitebend hook : ${config.bitebendWebhookUrl}`);
    logger.info(`  Chromium      : ${CHROMIUM_PATH ?? '(auto — puppeteer bundled)'}`);
    logger.info(`  API secret    : ${config.bridgeApiSecret ? 'set' : 'NOT SET (unprotected)'}`);
    logger.info('='.repeat(60));

    startHeartbeatMonitor();
    startRetryWorker(downloadMediaDirect);
  });
}

export { app, httpServer, io };
