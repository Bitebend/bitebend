import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import { pool } from "@workspace/db";
import router from "./routes";
import { logger } from "./lib/logger";
import { createProxyMiddleware } from "http-proxy-middleware";
import { waitForStartupReady } from "./lib/startupGate";
import { getWhatsAppBridgeConfig } from "./lib/whatsappConfig";
import {
  authorizeWhatsAppProxyRequest,
  attachVerifiedProxyHeaders,
} from "./lib/whatsappSocketAuth";

const PgSession = connectPgSimple(session);

const app: Express = express();

// Trust reverse proxy
app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    autoLogging: {
      ignore: (req) => {
        const url = req.url?.split("?")[0];
        return url === "/healthz" || url === "/api/healthz" || url === "/robots.txt";
      },
    },
    customLogLevel(req, res, err) {
      if (res.statusCode >= 500 || err) return "error";
      if (res.statusCode >= 400) return "warn";
      return "info";
    },
    customSuccessMessage(req, res) {
      return `${req.method} ${req.url?.split("?")[0]} - ${res.statusCode}`;
    },
    customErrorMessage(req, res, err) {
      return `${req.method} ${req.url?.split("?")[0]} - ${res.statusCode} ${err?.message ? `(${err.message})` : ""}`;
    },
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);

app.use(
  cors({
    origin: true,
    credentials: true,
  }),
);

app.use(
  express.json({
    limit: "25mb",
    verify: (req, _res, buf) => {
      if (buf.length > 0) {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString("utf8");
      }
    },
  }),
);
app.use(express.urlencoded({ extended: true, limit: "25mb" }));

const httpsSessionStore = new PgSession({
  pool,
  tableName: "sessions",
  createTableIfMissing: false,
});
const localHttpSessionStore = new PgSession({
  pool,
  tableName: "sessions",
  createTableIfMissing: false,
  pruneSessionInterval: false,
});
const sessionSecret = process.env.SESSION_SECRET ?? "dev-secret-change-in-prod";
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const httpsSessionMiddleware = session({
  store: httpsSessionStore,
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: true,
    maxAge: SESSION_MAX_AGE_MS,
    sameSite: "none",
    partitioned: true,
  } as any,
});

const localHttpSessionMiddleware = session({
  store: localHttpSessionStore,
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: false,
    maxAge: SESSION_MAX_AGE_MS,
    sameSite: "lax",
  },
});

app.use((req, res, next) => {
  const xfProto = String(req.headers["x-forwarded-proto"] ?? "")
    .toLowerCase()
    .split(",")[0]
    .trim();
  const isHttps = req.secure || xfProto === "https";
  const rawHost = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const hostHeader = rawHost.startsWith("[")
    ? (rawHost.match(/^\[([^\]]+)\]/)?.[1] ?? rawHost)
    : rawHost.split(":")[0];
  const isLocalHost =
    hostHeader === "localhost" || hostHeader === "127.0.0.1" || hostHeader === "::1";
  const useLocalHttpCookie =
    !isHttps && (isLocalHost || process.env.NODE_ENV !== "production");

  return (useLocalHttpCookie ? localHttpSessionMiddleware : httpsSessionMiddleware)(
    req,
    res,
    next,
  );
});

// Ensure DB migrations/seed finish before handling API traffic (except liveness probe)
app.use("/api", async (req, _res, next) => {
  if (req.path === "/healthz") {
    return next();
  }
  try {
    await waitForStartupReady();
    next();
  } catch (err) {
    next(err);
  }
});

// API routes
app.use("/api", router);

// ── WhatsApp Bridge proxy ────────────────────────────────────────────────────
// Handles tenant-authenticated REST + Socket.IO communication with WhatsApp Bridge.
export const whatsappBridgeProxy = createProxyMiddleware({
  target: getWhatsAppBridgeConfig().bridgeUrl,
  changeOrigin: true,
  ws: false, // Upgrades are explicitly authenticated in server upgrade handler before calling whatsappBridgeProxy.upgrade
  pathFilter: (path) => path.startsWith("/whatsapp-bridge"),
  pathRewrite: {
    "^/whatsapp-bridge": "",
  },
  router: () => getWhatsAppBridgeConfig().bridgeUrl,
  on: {
    proxyReq: (proxyReq, req) => {
      attachVerifiedProxyHeaders(proxyReq, req);
    },
    proxyReqWs: (proxyReq, req) => {
      attachVerifiedProxyHeaders(proxyReq, req);
    },
    error: (_err, _req, res) => {
      if (res && "status" in res && !(res as express.Response).headersSent) {
        (res as express.Response).status(503).json({
          status: "unavailable",
          error: "WhatsApp Bridge service is not currently available",
        });
      }
    },
  },
});

app.use("/whatsapp-bridge", async (req, res, next) => {
  const auth = await authorizeWhatsAppProxyRequest(req);
  if (!auth.ok) {
    res.status(auth.status).json({ error: auth.error });
    return;
  }
  (req as express.Request & { verifiedWhatsAppRestaurantId?: number }).verifiedWhatsAppRestaurantId =
    auth.restaurantId;
  next();
});

app.use(whatsappBridgeProxy);

import path from "node:path";
import fs from "node:fs";
import { WORKSPACE_ROOT } from "./lib/workspace";

// ── Frontend static assets & SPA routing ──────────────────────────────────────
function getHomeDistPath(): string {
  return path.join(WORKSPACE_ROOT, "artifacts/home/dist");
}

function getMenuDistPath(): string {
  const p1 = path.join(WORKSPACE_ROOT, "artifacts/menu/dist/public");
  if (fs.existsSync(p1)) return p1;
  const p2 = path.join(WORKSPACE_ROOT, "artifacts/menu/dist");
  if (fs.existsSync(p2)) return p2;
  return p1;
}

function getPortalDistPath(): string {
  const p = path.join(WORKSPACE_ROOT, "artifacts/portal/dist");
  return p;
}

function sendFrontendBuildingPage(res: express.Response, appLabel: string): void {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.status(200).type("html").send(
    `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>BiteBend — Starting</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#0f172a;color:#f8fafc}main{text-align:center;padding:2rem}</style></head><body><main><h1>Starting ${appLabel}</h1><p>Preparing frontend bundle, refreshing automatically…</p></main></body></html>`,
  );
}

// Static assets
app.use("/home", express.static(path.join(WORKSPACE_ROOT, "artifacts/home/dist"), { redirect: false }));
app.use("/menu", express.static(path.join(WORKSPACE_ROOT, "artifacts/menu/dist/public"), { redirect: false }));
app.use("/menu", express.static(path.join(WORKSPACE_ROOT, "artifacts/menu/dist"), { redirect: false }));
app.use(express.static(path.join(WORKSPACE_ROOT, "artifacts/portal/dist")));

// Home SPA catch-all
app.get(/^\/home(\/.*)?$/, (_req, res) => {
  const homeDist = getHomeDistPath();
  const indexHtml = path.join(homeDist, "index.html");
  if (fs.existsSync(indexHtml)) {
    return res.sendFile(indexHtml);
  }
  sendFrontendBuildingPage(res, "Home application");
});

// Menu SPA catch-all
app.get(/^\/menu(\/.*)?$/, (req, res) => {
  const host = (req.headers.host || "").toLowerCase().split(":")[0];
  if (
    (host === "www.bitebend.in" || host === "bitebend.in") &&
    req.path !== "/menu" &&
    req.path !== "/menu/"
  ) {
    return res.redirect(302, `https://menu.bitebend.in${req.originalUrl}`);
  }
  const menuDist = getMenuDistPath();
  const indexHtml = path.join(menuDist, "index.html");
  if (fs.existsSync(indexHtml)) {
    return res.sendFile(indexHtml);
  }
  sendFrontendBuildingPage(res, "Menu application");
});

// Portal / Root SPA catch-all (handles all non-api, non-whatsapp-bridge routes)
// Supports multi-domain host header resolution:
// - bitebend.in -> artifacts/home
// - menu.bitebend.in -> artifacts/menu
// - www.bitebend.in (or default) -> artifacts/portal
app.get(/^\/(?!api|whatsapp-bridge).*/, (req, res) => {
  const host = (req.headers.host || "").toLowerCase().split(":")[0];

  if (host === "bitebend.in" || host.startsWith("home.")) {
    const homeDist = getHomeDistPath();
    const indexHtml = path.join(homeDist, "index.html");
    if (fs.existsSync(indexHtml)) {
      return res.sendFile(indexHtml);
    }
  } else if (host === "menu.bitebend.in") {
    const menuDist = getMenuDistPath();
    const indexHtml = path.join(menuDist, "index.html");
    if (fs.existsSync(indexHtml)) {
      return res.sendFile(indexHtml);
    }
  }

  const portalDist = getPortalDistPath();
  const indexHtml = path.join(portalDist, "index.html");
  if (fs.existsSync(indexHtml)) {
    return res.sendFile(indexHtml);
  }
  sendFrontendBuildingPage(res, "BiteBend Portal");
});

app.get("/robots.txt", (_req, res) => {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.end("User-agent: *\nAllow: /\n");
});

// 404 for unhandled API endpoints or non-GET unhandled routes
app.use((_req, res) => {
  res.status(404).json({
    error: "Route not found",
  });
});

// ── JSON error handler ──────────────────────────────────────────────────────

app.use(
  (
    _err: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction,
  ) => {
    const status =
      typeof _err === "object" && _err !== null && "status" in _err
        ? Number((_err as { status: unknown }).status)
        : 500;

    const message =
      typeof _err === "object" && _err !== null && "message" in _err
        ? String((_err as { message: unknown }).message)
        : "Internal Server Error";

    logger.error({ err: _err }, message);

    res.status(status).json({
      error: message,
    });
  },
);

export default app;
