import { describe, expect, it } from "vitest";
import http from "node:http";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../..");
const proxyScriptPath = path.join(repoRoot, "chat-frontend-server.js");

type BuildProxyHeadersFn = (
  req: {
    headers: Record<string, string | string[] | undefined>;
    socket?: { encrypted?: boolean; remoteAddress?: string };
  },
  activeTargetUrl?: URL,
) => Record<string, string | string[] | undefined>;

async function loadBuildProxyHeaders(): Promise<BuildProxyHeadersFn> {
  const modUrl = pathToFileURL(proxyScriptPath).href;
  const mod = (await import(/* @vite-ignore */ modUrl)) as {
    buildProxyHeaders: BuildProxyHeadersFn;
  };
  return mod.buildProxyHeaders;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not resolve ephemeral port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForServer(url: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

describe("chat-frontend-server.js proxy header sanitization", () => {
  it("strips Cloudflare, Railway, client-IP, and hop-by-hop headers while preserving app and forwarding headers", async () => {
    const buildProxyHeaders = await loadBuildProxyHeaders();
    const targetUrl = new URL("https://chat-api.bitebend.in");

    const headers = buildProxyHeaders(
      {
        headers: {
          host: "chat.bitebend.in",
          origin: "https://chat.bitebend.in",
          referer: "https://chat.bitebend.in/hotel-invite?token=redacted",
          cookie: "bb_chat_sess=test-cookie",
          "content-type": "application/json",
          "x-custom-app": "keep-me",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "chat.bitebend.in",
          "x-forwarded-for": "203.0.113.10",
          // Edge / proxy headers that must be stripped
          "cf-connecting-ip": "104.21.0.1",
          "cf-connecting-ipv6": "2001:db8::1",
          "cf-ray": "deadbeef-HKG",
          "cf-ipcountry": "IN",
          "cf-visitor": '{"scheme":"https"}',
          "cdn-loop": "cloudflare",
          "true-client-ip": "104.21.0.1",
          "x-real-ip": "104.21.0.1",
          "x-client-ip": "104.21.0.1",
          "x-hikari-trace": "trace-id",
          "x-railway-edge": "hkg1",
          "x-railway-request-id": "req-123",
          // Hop-by-hop headers including custom header named in Connection
          connection: "keep-alive, x-hop-secret",
          "keep-alive": "timeout=5",
          "proxy-authorization": "Basic abc",
          "transfer-encoding": "chunked",
          "x-hop-secret": "should-not-forward",
        },
        socket: { encrypted: false, remoteAddress: "10.0.0.5" },
      },
      targetUrl,
    );

    // Stripped headers
    for (const forbidden of [
      "cf-connecting-ip",
      "cf-connecting-ipv6",
      "cf-ray",
      "cf-ipcountry",
      "cf-visitor",
      "cdn-loop",
      "true-client-ip",
      "x-real-ip",
      "x-client-ip",
      "x-hikari-trace",
      "x-railway-edge",
      "x-railway-request-id",
      "connection",
      "keep-alive",
      "proxy-authorization",
      "transfer-encoding",
      "x-hop-secret",
    ]) {
      expect(headers[forbidden], `Expected header "${forbidden}" to be stripped`).toBeUndefined();
    }

    // Preserved & normalized headers
    expect(headers["host"]).toBe("chat-api.bitebend.in");
    expect(headers["origin"]).toBe("https://chat.bitebend.in");
    expect(headers["referer"]).toBe("https://chat.bitebend.in/hotel-invite?token=redacted");
    expect(headers["cookie"]).toBe("bb_chat_sess=test-cookie");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["x-custom-app"]).toBe("keep-me");
    expect(headers["x-forwarded-proto"]).toBe("https");
    expect(headers["x-forwarded-host"]).toBe("chat.bitebend.in");
    expect(headers["x-forwarded-for"]).toBe("203.0.113.10, 10.0.0.5");
  });

  it("proxies HTTP API requests and WebSocket upgrades without forwarding cf-connecting-ip or custom Connection headers", async () => {
    let seenHttpHeaders: http.IncomingHttpHeaders | null = null;
    let seenUpgradeHeaders: http.IncomingHttpHeaders | null = null;

    const stubUpstream = http.createServer((req, res) => {
      seenHttpHeaders = req.headers;
      // Simulate Cloudflare Error 1000 if cf-connecting-ip leaks through
      if (req.headers["cf-connecting-ip"]) {
        res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><title>DNS points to prohibited IP</title>error code: 1000</html>");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state: "NO_HANDOFF" }));
    });

    stubUpstream.on("upgrade", (req, socket) => {
      seenUpgradeHeaders = req.headers;
      if (req.headers["cf-connecting-ip"]) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nerror code: 1000");
        socket.destroy();
        return;
      }
      const key = req.headers["sec-websocket-key"];
      const acceptKey = typeof key === "string"
        ? requireCryptoAccept(key)
        : "";
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`,
      );
      socket.on("error", () => {});
    });

    const { createHash } = await import("node:crypto");
    const requireCryptoAccept = (secKey: string) =>
      createHash("sha1")
        .update(`${secKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");

    await new Promise<void>((resolve) => stubUpstream.listen(0, "127.0.0.1", resolve));
    const upstreamAddr = stubUpstream.address() as { port: number };
    const proxyPort = await getFreePort();

    let proxyChild: ChildProcess | null = null;
    try {
      proxyChild = spawn(process.execPath, [proxyScriptPath], {
        cwd: repoRoot,
        env: {
          ...process.env,
          CHAT_API_TARGET_URL: `http://127.0.0.1:${upstreamAddr.port}`,
          PORT: String(proxyPort),
          CHAT_FRONTEND_PORT: String(proxyPort),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const proxyBase = `http://127.0.0.1:${proxyPort}`;
      await waitForServer(`${proxyBase}/healthz`);

      // 1) HTTP proxy request with Cloudflare & hop-by-hop headers
      const httpRes = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
        const req = http.request(
          `${proxyBase}/api/chat/session/bootstrap`,
          {
            method: "GET",
            headers: {
              host: "chat.bitebend.in",
              origin: "https://chat.bitebend.in",
              cookie: "bb_chat_sess=abc123",
              "cf-connecting-ip": "104.21.0.1",
              "cf-ray": "ray-test",
              "cdn-loop": "cloudflare",
              "x-railway-edge": "hkg1",
              "x-forwarded-proto": "https",
              "x-forwarded-host": "chat.bitebend.in",
              "x-forwarded-for": "198.51.100.22",
              connection: "keep-alive, x-hop-drop",
              "x-hop-drop": "secret",
            },
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => {
              body += chunk.toString();
            });
            res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.end();
      });

      expect(httpRes.statusCode).toBe(200);
      expect(JSON.parse(httpRes.body)).toEqual({ state: "NO_HANDOFF" });
      expect(seenHttpHeaders).not.toBeNull();
      expect(seenHttpHeaders!["cf-connecting-ip"]).toBeUndefined();
      expect(seenHttpHeaders!["cf-ray"]).toBeUndefined();
      expect(seenHttpHeaders!["cdn-loop"]).toBeUndefined();
      expect(seenHttpHeaders!["x-railway-edge"]).toBeUndefined();
      expect(seenHttpHeaders!["x-hop-drop"]).toBeUndefined();
      expect(seenHttpHeaders!["cookie"]).toBe("bb_chat_sess=abc123");
      expect(seenHttpHeaders!["origin"]).toBe("https://chat.bitebend.in");
      expect(seenHttpHeaders!["x-forwarded-proto"]).toBe("https");
      expect(seenHttpHeaders!["x-forwarded-host"]).toBe("chat.bitebend.in");
      expect(seenHttpHeaders!["x-forwarded-for"]).toContain("198.51.100.22");
      expect(seenHttpHeaders!["host"]).toBe(`127.0.0.1:${upstreamAddr.port}`);

      // 2) WebSocket upgrade (raw HTTP upgrade so ws client does not overwrite Connection header)
      await new Promise<void>((resolve, reject) => {
        const upgradeReq = http.request({
          hostname: "127.0.0.1",
          port: proxyPort,
          path: "/api/chat/ws",
          method: "GET",
          headers: {
            host: "chat.bitebend.in",
            origin: "https://chat.bitebend.in",
            cookie: "bb_chat_sess=abc123",
            "cf-connecting-ip": "104.21.0.1",
            "x-railway-edge": "hkg1",
            connection: "Upgrade, x-ws-hop-drop",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "x-ws-hop-drop": "drop-me",
          },
        });
        upgradeReq.on("upgrade", (_res, socket) => {
          socket.destroy();
          resolve();
        });
        upgradeReq.on("response", (res) => {
          reject(new Error(`Unexpected non-upgrade HTTP status ${res.statusCode}`));
        });
        upgradeReq.on("error", reject);
        upgradeReq.end();
        setTimeout(() => reject(new Error("WS proxy open timeout")), 3000);
      });

      expect(seenUpgradeHeaders).not.toBeNull();
      expect(seenUpgradeHeaders!["cf-connecting-ip"]).toBeUndefined();
      expect(seenUpgradeHeaders!["x-railway-edge"]).toBeUndefined();
      expect(seenUpgradeHeaders!["x-ws-hop-drop"]).toBeUndefined();
      expect(seenUpgradeHeaders!["connection"]).toBe("Upgrade");
      expect(seenUpgradeHeaders!["upgrade"]?.toLowerCase()).toBe("websocket");
      expect(seenUpgradeHeaders!["cookie"]).toBe("bb_chat_sess=abc123");
    } finally {
      proxyChild?.kill("SIGTERM");
      stubUpstream.close();
    }
  }, 15_000);
});
