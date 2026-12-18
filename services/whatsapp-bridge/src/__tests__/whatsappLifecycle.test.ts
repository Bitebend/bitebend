import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

// Create isolated temp session & upload directories BEFORE importing config / bridge modules.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bitebend-wa-lifecycle-test-'));
const tempSessionDir = path.join(tempRoot, 'sessions');
const tempUploadsDir = path.join(tempRoot, 'uploads');
fs.mkdirSync(tempSessionDir, { recursive: true });
fs.mkdirSync(tempUploadsDir, { recursive: true });

process.env.SESSION_DIR = tempSessionDir;
process.env.UPLOADS_DIR = tempUploadsDir;
process.env.BRIDGE_API_SECRET = 'test-bridge-secret-0123456789';

class FakeBrowser extends EventEmitter {
  public closed = false;
  public killed = false;
  public isConnected() {
    return !this.closed;
  }
  public process() {
    return {
      killed: this.killed,
      exitCode: this.closed ? 0 : null,
      kill: () => {
        this.killed = true;
        this.closed = true;
      },
    };
  }
}

class FakePage extends EventEmitter {
  public closed = false;
  public isClosed() {
    return this.closed;
  }
  public async evaluate() {
    return undefined;
  }
  public async close() {
    this.closed = true;
  }
}

class FakeWhatsAppClient extends EventEmitter {
  public pupBrowser = new FakeBrowser();
  public pupPage = new FakePage();
  public initializeCalls = 0;
  public destroyCalls = 0;
  public logoutCalls = 0;
  public waState: string = 'CONNECTED';
  public initHandler: (client: FakeWhatsAppClient) => Promise<void>;

  constructor(initHandler?: (client: FakeWhatsAppClient) => Promise<void>) {
    super();
    this.initHandler = initHandler ?? (async () => undefined);
  }

  public async initialize(): Promise<void> {
    this.initializeCalls += 1;
    await this.initHandler(this);
  }

  public async destroy(): Promise<void> {
    this.destroyCalls += 1;
    this.pupBrowser.closed = true;
    this.pupPage.closed = true;
  }

  public async logout(): Promise<void> {
    this.logoutCalls += 1;
    this.waState = 'UNPAIRED';
  }

  public async getState(): Promise<string> {
    return this.waState;
  }
}

type ClientMod = typeof import('../services/whatsappClient');
type StoreMod = typeof import('../services/fileSessionStore');
type AuthMod = typeof import('../middlewares/auth');
type IndexMod = typeof import('../index');

let clientMod: ClientMod;
let storeMod: StoreMod;
let authMod: AuthMod;
let indexMod: IndexMod;

function seedFakeAuthSession(restaurantId: number, withDeadLock = false): string {
  const restDir = path.join(tempSessionDir, `restaurant_${restaurantId}`);
  const profileDir = path.join(restDir, `session-restaurant_${restaurantId}`);
  const defaultDir = path.join(profileDir, 'Default');
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.writeFileSync(path.join(defaultDir, 'Cookies'), 'mock-cookie-auth-data');
  fs.writeFileSync(path.join(defaultDir, 'Preferences'), '{"wa":"session"}');
  if (withDeadLock) {
    // Point symlink at an unreachable PID so stale lock cleanup recognizes dead process
    fs.symlinkSync('test-host-9999999', path.join(profileDir, 'SingletonLock'));
  }
  return profileDir;
}

function signTestSocketToken(restaurantId: number, secret: string, expOffsetMs = 60_000): string {
  const payload = {
    restaurantId,
    userId: 10,
    exp: Date.now() + expOffsetMs,
  };
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

describe('WhatsApp Bridge Lifecycle, Mutex, Timeout & Tenant Isolation', () => {
  before(async () => {
    storeMod = await import('../services/fileSessionStore');
    authMod = await import('../middlewares/auth');
    clientMod = await import('../services/whatsappClient');
    indexMod = await import('../index');
  });

  beforeEach(async () => {
    await clientMod.__resetAllForTests();
    clientMod.__configureRuntimeForTests(null);
    // Clean temp session dir between subtests
    for (const entry of fs.readdirSync(tempSessionDir)) {
      fs.rmSync(path.join(tempSessionDir, entry), { recursive: true, force: true });
    }
  });

  after(async () => {
    await clientMod.__resetAllForTests();
    clientMod.__configureRuntimeForTests(null);
    indexMod.io.close();
    indexMod.httpServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('detects saved sessions on disk via hydrateDiskSessions without deleting auth data', () => {
    const dir101 = seedFakeAuthSession(101);
    const discovered = clientMod.hydrateDiskSessions();
    assert.ok(discovered.includes(101));

    const diag = clientMod.getDiagnostics(101);
    assert.equal(diag.lifecycleState, 'disconnected');
    assert.equal(diag.status, 'not_initialised');
    assert.equal(diag.existingSessionDetected, true);
    assert.equal(diag.sessionHasAuthArtifacts, true);
    assert.equal(fs.existsSync(path.join(dir101, 'Default', 'Cookies')), true);
  });

  it('removes dead Chromium SingletonLock on startup while preserving saved auth artifacts', async () => {
    const dir102 = seedFakeAuthSession(102, true);
    const lockPath = path.join(dir102, 'SingletonLock');
    assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true);

    clientMod.__configureRuntimeForTests({
      clientFactory: () =>
        new FakeWhatsAppClient(async (c) => {
          setTimeout(() => c.emit('qr', 'QR_AFTER_LOCK_CLEANUP'), 10);
        }) as unknown as any,
    });

    const result = await clientMod.initClient(102, { mode: 'resume' });
    assert.equal(result.success, true);
    assert.equal(result.lifecycleState, 'qr_ready');
    assert.throws(() => fs.lstatSync(lockPath), /ENOENT/);
    assert.equal(fs.existsSync(path.join(dir102, 'Default', 'Cookies')), true);
  });

  it('enforces per-restaurant mutex & single-flight guard on concurrent double-clicks', async () => {
    let factoryCount = 0;
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });

    clientMod.__configureRuntimeForTests({
      clientFactory: () => {
        factoryCount += 1;
        return new FakeWhatsAppClient(async (c) => {
          await initGate;
          c.emit('qr', 'QR_SINGLE_FLIGHT');
        }) as unknown as any;
      },
    });

    const p1 = clientMod.initClient(103, { mode: 'resume' });
    const p2 = clientMod.initClient(103, { mode: 'resume' });
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(factoryCount, 1);
    assert.equal(r1.success, true);
    assert.equal(r2.success, true);
    assert.equal(r1.started || r2.started, true);
    assert.equal(r1.inProgress || r2.inProgress, true);

    // Triggering another resume while still in 'starting' must NOT tear down active client
    const r3 = await clientMod.initClient(103, { mode: 'resume' });
    assert.equal(factoryCount, 1);
    assert.equal(r3.started, false);
    assert.equal(r3.inProgress, true);

    releaseInit();
    await new Promise((r) => setTimeout(r, 25));
    const qrStatus = clientMod.getQrStatus(103);
    assert.equal(qrStatus.qr, 'QR_SINGLE_FLIGHT');
    assert.equal(qrStatus.lifecycleState, 'waiting_for_scan');
  });

  it('enforces bounded startup timeout, destroys hung browser, and preserves saved session', async () => {
    const dir105 = seedFakeAuthSession(105);
    let createdClient!: FakeWhatsAppClient;

    clientMod.__configureRuntimeForTests({
      startupTimeoutMs: 70,
      destroyTimeoutMs: 100,
      clientFactory: () => {
        createdClient = new FakeWhatsAppClient(async () => {
          // Intentionally never resolves and never emits QR/ready
          await new Promise(() => undefined);
        });
        return createdClient as unknown as any;
      },
    });

    const res = await clientMod.initClient(105, { mode: 'resume' });
    assert.equal(res.success, false);
    assert.equal(res.errorCode, 'STARTUP_TIMEOUT');
    assert.equal(res.lifecycleState, 'error');
    assert.equal(createdClient.destroyCalls, 1);
    assert.equal(createdClient.pupBrowser.closed, true);
    // Saved session MUST be preserved
    assert.equal(fs.existsSync(path.join(dir105, 'Default', 'Cookies')), true);
  });

  it('tracks full QR -> waiting_for_scan -> expired -> authenticating -> connected + heartbeat', async () => {
    let fakeClient!: FakeWhatsAppClient;
    clientMod.__configureRuntimeForTests({
      qrTtlMs: 60,
      clientFactory: () => {
        fakeClient = new FakeWhatsAppClient(async (c) => {
          c.emit('qr', 'QR_PAYLOAD_1');
        });
        return fakeClient as unknown as any;
      },
    });

    const initRes = await clientMod.initClient(106, { mode: 'resume' });
    assert.equal(initRes.lifecycleState, 'qr_ready');

    const poll1 = clientMod.getQrStatus(106);
    assert.equal(poll1.qr, 'QR_PAYLOAD_1');
    assert.equal(poll1.status, 'qr_pending');
    assert.equal(poll1.lifecycleState, 'waiting_for_scan');
    assert.equal(poll1.diagnostics.qrState.status, 'active');

    // Wait past 60ms TTL -> expired QR should clear automatically
    await new Promise((r) => setTimeout(r, 85));
    const pollExpired = clientMod.getQrStatus(106);
    assert.equal(pollExpired.qr, null);
    assert.equal(pollExpired.diagnostics.qrState.status, 'expired');

    // Simulate scan authentication & ready
    fakeClient.emit('authenticated');
    assert.equal(clientMod.getLifecycleState(106), 'authenticating');
    assert.equal(clientMod.getClientStatus(106), 'connecting');

    fakeClient.emit('ready');
    const diagConnected = clientMod.getDiagnostics(106);
    assert.equal(diagConnected.lifecycleState, 'connected');
    assert.equal(diagConnected.status, 'connected');
    assert.ok(diagConnected.lastConnectedAt);
    assert.ok(diagConnected.lastHeartbeatAt);

    // Heartbeat sweep updates timestamp cleanly while state is CONNECTED
    const prevHb = diagConnected.lastHeartbeatAt;
    await new Promise((r) => setTimeout(r, 15));
    await clientMod.runHeartbeatSweep();
    const diagAfterHb = clientMod.getDiagnostics(106);
    assert.notEqual(diagAfterHb.lastHeartbeatAt, prevHb);
  });

  it('transitions to session_expired on remote LOGOUT/UNPAIRED without wiping files, and only clears on explicit recovery', async () => {
    const dir107 = seedFakeAuthSession(107);
    const dir108 = seedFakeAuthSession(108);
    let client107!: FakeWhatsAppClient;

    clientMod.__configureRuntimeForTests({
      clientFactory: () => {
        client107 = new FakeWhatsAppClient(async (c) => {
          c.emit('ready');
        });
        return client107 as unknown as any;
      },
    });

    await clientMod.initClient(107, { mode: 'resume' });
    assert.equal(clientMod.getLifecycleState(107), 'connected');

    // Remote device unlinking from phone sends change_state('UNPAIRED') or disconnected('LOGOUT')
    client107.emit('change_state', 'UNPAIRED');
    await new Promise((r) => setTimeout(r, 30));

    const diagExpired = clientMod.getDiagnostics(107);
    assert.equal(diagExpired.lifecycleState, 'session_expired');
    assert.equal(diagExpired.status, 'auth_failed');
    assert.equal(diagExpired.lastError?.code, 'SESSION_EXPIRED');
    assert.equal(client107.destroyCalls, 1);
    assert.equal(fs.existsSync(path.join(dir107, 'Default', 'Cookies')), true);

    // Refresh status confirms state remains session_expired & existingSessionDetected is true
    const refreshed = await clientMod.refreshStatus(107);
    assert.equal(refreshed.lifecycleState, 'session_expired');
    assert.equal(refreshed.existingSessionDetected, true);

    // Operator chooses fresh_qr after session_expired -> wipes invalid files and generates fresh QR
    clientMod.__configureRuntimeForTests({
      clientFactory: () =>
        new FakeWhatsAppClient(async (c) => {
          c.emit('qr', 'FRESH_QR_107');
        }) as unknown as any,
    });
    const freshRes = await clientMod.initClient(107, { mode: 'fresh_qr' });
    assert.equal(freshRes.success, true);
    assert.equal(freshRes.lifecycleState, 'qr_ready');
    assert.equal(fs.existsSync(path.join(dir107, 'Default', 'Cookies')), false);
    // Tenant 108 session MUST be completely untouched!
    assert.equal(fs.existsSync(path.join(dir108, 'Default', 'Cookies')), true);
  });

  it('blocks fresh_qr when session is still active (conflict) and allows explicit disconnectClient cleanup', async () => {
    const dir109 = seedFakeAuthSession(109);
    let client109!: FakeWhatsAppClient;

    clientMod.__configureRuntimeForTests({
      clientFactory: () => {
        client109 = new FakeWhatsAppClient(async (c) => {
          c.emit('ready');
        });
        return client109 as unknown as any;
      },
    });

    await clientMod.initClient(109, { mode: 'resume' });
    assert.equal(clientMod.getLifecycleState(109), 'connected');

    const conflictRes = await clientMod.initClient(109, { mode: 'fresh_qr' });
    assert.equal(conflictRes.success, false);
    assert.equal(conflictRes.conflict, true);
    assert.equal(conflictRes.errorCode, 'SESSION_STILL_ACTIVE');
    assert.equal(client109.destroyCalls, 0);

    // Explicit disconnect performs remote logout + destroy + removes ONLY restaurant 109 files
    const discRes = await clientMod.disconnectClient(109);
    assert.equal(discRes.success, true);
    assert.equal(discRes.loggedOutRemote, true);
    assert.equal(discRes.sessionCleared, true);
    assert.equal(discRes.lifecycleState, 'disconnected');
    assert.equal(client109.logoutCalls, 1);
    assert.equal(client109.destroyCalls, 1);
    assert.equal(fs.existsSync(dir109), false);
  });

  it('enforces Socket.IO & HTTP tenant isolation and secret verification', async () => {
    // 1. Unit-test socket token signature verification
    const validTok = signTestSocketToken(201, process.env.BRIDGE_API_SECRET!);
    const expiredTok = signTestSocketToken(201, process.env.BRIDGE_API_SECRET!, -5_000);
    const tamperedTok = validTok.slice(0, -3) + 'xxx';

    assert.equal(authMod.verifySocketToken(validTok, process.env.BRIDGE_API_SECRET!)?.restaurantId, 201);
    assert.equal(authMod.verifySocketToken(expiredTok, process.env.BRIDGE_API_SECRET!), null);
    assert.equal(authMod.verifySocketToken(tamperedTok, process.env.BRIDGE_API_SECRET!), null);

    // 2. HTTP route tenant mismatch check against app
    await new Promise<void>((resolve) => {
      if (indexMod.httpServer.listening) return resolve();
      indexMod.httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = indexMod.httpServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Missing secret -> 401
    const resUnauth = await fetch(`${baseUrl}/api/whatsapp/status/201`);
    assert.equal(resUnauth.status, 401);

    // Wrong tenant header vs path param -> 403 Tenant mismatch
    const resMismatch = await fetch(`${baseUrl}/api/whatsapp/status/201`, {
      headers: {
        'x-bridge-secret': process.env.BRIDGE_API_SECRET!,
        'x-verified-restaurant-id': '999',
      },
    });
    assert.equal(resMismatch.status, 403);

    // Matching tenant -> 200
    const resOk = await fetch(`${baseUrl}/api/whatsapp/status/201`, {
      headers: {
        'x-bridge-secret': process.env.BRIDGE_API_SECRET!,
        'x-verified-restaurant-id': '201',
      },
    });
    assert.equal(resOk.status, 200);

    // 3. Socket.IO Engine.IO v4 handshake enforces tenant isolation (cross-tenant token rejected cleanly)
    const eioOpenRes = await fetch(
      `${baseUrl}/socket.io/?EIO=4&transport=polling&restaurantId=202`,
    );
    assert.equal(eioOpenRes.status, 200);
    const eioOpenText = await eioOpenRes.text();
    const sidMatch = eioOpenText.match(/"sid":"([^"]+)"/);
    assert.ok(sidMatch, `Expected Engine.IO sid in handshake response: ${eioOpenText}`);
    const sidCross = sidMatch[1];

    // Send Socket.IO CONNECT packet 40{"token":...} to namespace '/' for wrong tenant 202
    await fetch(
      `${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sidCross)}&restaurantId=202`,
      {
        method: 'POST',
        body: `40${JSON.stringify({ token: validTok })}`,
      },
    );
    const crossPoll = await fetch(
      `${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sidCross)}&restaurantId=202`,
    );
    const crossBody = await crossPoll.text();
    assert.match(crossBody, /^44.*Unauthorized/);

    // 4. Matching tenant token connects & immediately receives status + cached QR only for room 201
    clientMod.__configureRuntimeForTests({
      clientFactory: () =>
        new FakeWhatsAppClient(async (c) => {
          c.emit('qr', 'TENANT_201_SECRET_QR');
        }) as unknown as any,
    });
    await clientMod.initClient(201, { mode: 'resume' });

    const validOpenRes = await fetch(
      `${baseUrl}/socket.io/?EIO=4&transport=polling&restaurantId=201`,
    );
    assert.equal(validOpenRes.status, 200);
    const validOpenText = await validOpenRes.text();
    const validSidMatch = validOpenText.match(/"sid":"([^"]+)"/);
    assert.ok(validSidMatch);
    const validSid = validSidMatch[1];

    await fetch(
      `${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(validSid)}&restaurantId=201`,
      {
        method: 'POST',
        body: `40${JSON.stringify({ token: validTok })}`,
      },
    );

    // Poll until we receive both whatsapp:status and whatsapp:qr packets for restaurant 201
    let collected = '';
    for (let i = 0; i < 5; i += 1) {
      const pRes = await fetch(
        `${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(validSid)}&restaurantId=201`,
      );
      collected += await pRes.text();
      if (collected.includes('whatsapp:status') && collected.includes('TENANT_201_SECRET_QR')) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.match(collected, /"whatsapp:status"/);
    assert.match(collected, /"restaurantId":201/);
    assert.match(collected, /"whatsapp:qr"/);
    assert.match(collected, /TENANT_201_SECRET_QR/);

    // Also verify cached QR flipped lifecycle to waiting_for_scan on Socket.IO delivery
    assert.equal(clientMod.getLifecycleState(201), 'waiting_for_scan');

    // Also reject path-traversal restaurantId check in storeMod directly
    assert.throws(() => storeMod.assertValidRestaurantId(-1), /Invalid restaurantId/);
  });
});
