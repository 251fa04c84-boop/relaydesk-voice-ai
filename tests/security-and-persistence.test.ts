import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDatabase } from '../server/db.ts';
import { RelayDeskStore } from '../server/store.ts';
import { WebSocket } from 'ws';
import { createRelayDeskServer, type RelayDeskServerOptions } from '../server/app.ts';
import { resolveListenHost } from '../server/config.ts';
import { buildCandidateWebhookUrls, computeTwilioSignature, getClientIp, parseUpgradeRequestUrl, SlidingWindowRateLimiter } from '../server/security.ts';

test('health reports SQLite readiness and fails closed when the database is unavailable', async () => {
  const srv = await startTempServer();
  try {
    const healthy = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(healthy.status, 200);
    assert.equal((await healthy.json() as Record<string, unknown>).databaseReady, true);

    // Simulate a database handle failure without exposing the underlying error.
    (srv.store as unknown as { db: DatabaseSync }).db.close();
    const unavailable = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { ok: false, databaseReady: false });
  } finally {
    await srv.cleanup();
  }
});

test('Twilio legacy form signature calculation deduplicates repeated array values', () => {
  const url = 'https://relaydesk.example/twilio/voice';
  const repeated = computeTwilioSignature('test-token', url, { To: ['+14155550123', '+14155550123'] });
  const single = computeTwilioSignature('test-token', url, { To: ['+14155550123'] });
  assert.equal(repeated, single);
});

test('rate limiter enforces a hard key cap and evicts least-recently-used buckets', () => {
  const limiter = new SlidingWindowRateLimiter(2);
  assert.equal(limiter.check('client-a', 1, 10_000, 100).allowed, true);
  assert.equal(limiter.check('client-b', 1, 10_000, 100).allowed, true);
  assert.equal(limiter.check('client-a', 1, 10_000, 101).allowed, false);
  // A is now most-recently used; adding C evicts B, not A.
  assert.equal(limiter.check('client-c', 1, 10_000, 102).allowed, true);
  assert.equal(limiter.check('client-a', 1, 10_000, 103).allowed, false);
  assert.equal(limiter.check('client-b', 1, 10_000, 104).allowed, true);
});

test('WebSocket upgrade URL parsing rejects malformed Host values without throwing', () => {
  assert.equal(parseUpgradeRequestUrl('/ws/events?ticket=abc', 'bad host'), null);
  assert.equal(parseUpgradeRequestUrl('/ws/events', 'relaydesk.example')?.pathname, '/ws/events');
});

test('listen host defaults to loopback only in production and honors explicit overrides', () => {
  assert.equal(resolveListenHost(undefined, 'production'), '127.0.0.1');
  assert.equal(resolveListenHost(undefined, 'development'), '0.0.0.0');
  assert.equal(resolveListenHost('127.0.0.1', 'development'), '127.0.0.1');
  assert.equal(resolveListenHost('0.0.0.0', 'production'), '0.0.0.0');
});

test('Twilio webhook candidates ignore forwarded protocol unless the trusted Cloudflare request validates', () => {
  const malformedCloudflare = {
    headers: {
      host: 'relaydesk.example',
      'x-forwarded-proto': 'https',
      'cf-connecting-ip': 'not-an-ip',
      'cf-ray': 'invalid',
    },
    protocol: 'https',
    socket: { remoteAddress: '127.0.0.1' },
  } as never;
  const malformedUrls = buildCandidateWebhookUrls(
    'http://relaydesk.example',
    '/twilio/voice',
    malformedCloudflare,
    '127.0.0.1',
  );
  assert.deepEqual(malformedUrls, ['http://relaydesk.example/twilio/voice']);

  const missingCloudflare = {
    headers: { host: 'relaydesk.example', 'x-forwarded-proto': 'https' },
    protocol: 'https',
    socket: { remoteAddress: '127.0.0.1' },
  } as never;
  const missingUrls = buildCandidateWebhookUrls(
    'http://relaydesk.example',
    '/twilio/voice',
    missingCloudflare,
    '127.0.0.1',
  );
  assert.equal(missingUrls.includes('https://relaydesk.example/twilio/voice'), false);

  const validCloudflare = {
    headers: {
      host: 'relaydesk.internal',
      'x-forwarded-host': 'relaydesk.example',
      'x-forwarded-proto': 'https',
      'cf-connecting-ip': '198.51.100.22',
      'cf-ray': '6aabcdef12345678-SJC',
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as never;
  const validUrls = buildCandidateWebhookUrls(
    'http://relaydesk.internal',
    '/twilio/voice',
    validCloudflare,
    '127.0.0.1',
  );
  assert.equal(validUrls.includes('https://relaydesk.example/twilio/voice'), true);
});

test('client IP ignores spoofed forwarding headers from untrusted peers and validates Cloudflare proxy requests', () => {
  const spoofedRequest = {
    headers: {
      'x-forwarded-for': '198.51.100.44',
      'cf-connecting-ip': '198.51.100.44',
      'cf-ray': '6aabcdef12345678-SJC',
    },
    socket: { remoteAddress: '203.0.113.8' },
  } as never;
  assert.equal(getClientIp(spoofedRequest, '127.0.0.1'), '203.0.113.8');

  const legitimateProxyRequest = {
    headers: {
      'x-forwarded-for': '192.0.2.200',
      'cf-connecting-ip': '198.51.100.22',
      'cf-ray': '6aabcdef12345678-SJC',
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as never;
  assert.equal(getClientIp(legitimateProxyRequest, '127.0.0.1'), '198.51.100.22');

  const malformedProxyRequest = {
    headers: {
      'x-forwarded-for': '198.51.100.44',
      'cf-connecting-ip': 'not-an-ip',
      'cf-ray': 'invalid',
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as never;
  assert.equal(getClientIp(malformedProxyRequest, '127.0.0.1'), '127.0.0.1');
});

function generateSetupToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

async function startTempServer(options: RelayDeskServerOptions = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-test-'));
  const dbPath = options.dbPath ?? path.join(tempDir, 'test.sqlite');
  const instance = await createRelayDeskServer({
    dbPath,
    mountViteDev: false,
    nodeEnv: options.nodeEnv ?? 'test',
    ...options,
  });

  await new Promise<void>((resolve) => {
    instance.server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = instance.server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

  return {
    ...instance,
    tempDir,
    dbPath,
    baseUrl,
    wsBaseUrl,
    cleanup: async () => {
      await instance.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function stageAuthorizedDispatch(
  store: RelayDeskStore,
  callId: string,
  details: { issue: string; location: string; severity: string; vehicle?: string },
): Record<string, unknown> {
  const args = { vehicle: details.vehicle ?? 'blue Honda Civic', ...details };
  const staged = store.executeToolAction(callId, 'prepareDispatch', args);
  assert.equal(staged.ok, true, 'dispatch details should stage for confirmation');
  store.appendCallMessage(callId, {
    speaker: 'tool', text: 'prepareDispatch staged details', toolName: 'prepareDispatch',
    toolArgs: args, toolResult: staged,
  });
  store.appendCallMessage(callId, { speaker: 'agent', text: String(staged.readBackText) });
  store.appendCallMessage(callId, { speaker: 'caller', text: 'Yes, please.' });
  return { ...args, confirmationToken: staged.confirmationToken };
}

function connectWs(
  url: string,
  headers?: Record<string, string>
): Promise<{ ok: true; ws: WebSocket; messages: string[] } | { ok: false; statusCode?: number }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    const messages: string[] = [];
    ws.on('message', (data) => messages.push(data.toString()));

    let settled = false;
    const finish = (val: { ok: true; ws: WebSocket; messages: string[] } | { ok: false; statusCode?: number }) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    ws.once('open', () => {
      finish({ ok: true, ws, messages });
    });
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      finish({ ok: false, statusCode: res.statusCode });
    });
    ws.once('error', () => {
      finish({ ok: false });
    });
  });
}

test('auth protects operator APIs, hides private data from /api/health, and locks first-run setup', async () => {
  const setupToken = generateSetupToken();
  const srv = await startTempServer({
    operatorPassword: '',
    twilioPhoneNumber: '+14155550101',
    operatorSetupToken: setupToken,
  });
  try {
    // Public health check exposes readiness booleans only — no phone numbers, transcripts, or setup secrets
    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthRaw = await healthRes.text();
    assert.equal(healthRaw.includes(setupToken), false);
    const healthBody = JSON.parse(healthRaw) as Record<string, unknown>;
    assert.equal(healthBody.ok, true);
    assert.equal('twilioPhoneNumber' in healthBody, false);
    assert.equal('calls' in healthBody, false);

    // Every protected endpoint rejects unauthenticated requests with 401
    const protectedChecks: Array<[string, RequestInit]> = [
      ['/api/state', { method: 'GET' }],
      ['/api/config', { method: 'GET' }],
      ['/api/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'X', systemPrompt: 'Y' }) }],
      ['/api/agents/harborline-dispatch', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Hack' }) }],
      ['/api/agents/harborline-dispatch', { method: 'DELETE' }],
      ['/api/calls', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agentId: 'harborline-dispatch' }) }],
      ['/api/calls/nonexistent/end', { method: 'POST' }],
      ['/api/relay/turn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hello' }) }],
      ['/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hello' }) }],
      ['/api/actions/foghorn', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: true }) }],
      ['/api/actions/ticket/t1', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'resolved' }) }],
      ['/api/actions/ticket/t1', { method: 'DELETE' }],
      ['/api/hackathon/draft', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'description' }) }],
      ['/api/twilio/call', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: '+14155550199' }) }],
      ['/api/auth/ws-ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ purpose: 'events' }) }],
    ];

    for (const [route, init] of protectedChecks) {
      const res = await fetch(`${srv.baseUrl}${route}`, init);
      assert.equal(res.status, 401, `Expected 401 on ${init.method} ${route}, got ${res.status}`);
    }

    // Weak setup password (< 12 chars) rejected even with valid setup token
    const weakRes = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupToken, password: 'short-pwd' }),
    });
    assert.equal(weakRes.status, 400);

    // Valid first-run setup succeeds and issues token
    const setupRes = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupToken, password: 'StrongOperatorPassword!42' }),
    });
    assert.equal(setupRes.status, 201);
    const setupBody = (await setupRes.json()) as { token: string };
    assert.ok(setupBody.token.length > 20);

    // Setup is permanently locked afterward even with the original setup token
    const repeatSetup = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupToken, password: 'AnotherPassword!42' }),
    });
    assert.equal(repeatSetup.status, 409);

    // Outbound Twilio calls stay disabled by default even for signed-in operators
    const outboundBlocked = await fetch(`${srv.baseUrl}/api/twilio/call`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${setupBody.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ to: '+14155550199' }),
    });
    assert.equal(outboundBlocked.status, 403);

    // Wrong login rejected
    const badLogin = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'WrongPassword!42' }),
    });
    assert.equal(badLogin.status, 401);

    // Authenticated /api/config masks phone number
    const cfgRes = await fetch(`${srv.baseUrl}/api/config`, {
      headers: { Authorization: `Bearer ${setupBody.token}` },
    });
    assert.equal(cfgRes.status, 200);
    const cfg = (await cfgRes.json()) as { twilioPhoneNumber: string };
    assert.equal(cfg.twilioPhoneNumber, '+14•••0101');

    // Logout revokes token immediately
    const logoutRes = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${setupBody.token}` },
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await fetch(`${srv.baseUrl}/api/state`, {
      headers: { Authorization: `Bearer ${setupBody.token}` },
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    await srv.cleanup();
  }
});

test('/api/relay/turn rejects ended and mismatched call sessions without restoring their context', async () => {
  const srv = await startTempServer({ operatorPassword: 'StrongOperatorPassword!42' });
  try {
    const login = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'StrongOperatorPassword!42' }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json() as { token: string };
    const details = { issue: 'Flat tire', location: 'I-90 mile 14', severity: 'priority' };
    const ended = srv.store.createCallSession({ agentId: 'harborline-dispatch', source: 'relay-sim' });
    srv.store.appendCallMessage(ended.id, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    const staleArgs = stageAuthorizedDispatch(srv.store, ended.id, details);
    srv.store.endCallSession(ended.id, 'completed');

    const mismatched = srv.store.createCallSession({ agentId: 'harborline-dispatch', source: 'relay-sim' });
    const callCount = srv.store.getSnapshot().calls.length;
    const requestTurn = (callId: string, agentId: string) => fetch(`${srv.baseUrl}/api/relay/turn`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ callId, agentId, text: 'Continue this call.' }),
    });

    const endedResponse = await requestTurn(ended.id, 'harborline-dispatch');
    assert.equal(endedResponse.status, 409);
    assert.equal(srv.store.getSnapshot().calls.length, callCount);

    const mismatchedResponse = await requestTurn(mismatched.id, 'lighthouse-marek');
    assert.equal(mismatchedResponse.status, 409);
    assert.equal(srv.store.getSnapshot().calls.length, callCount);
    const staleDispatch = srv.store.executeToolAction(ended.id, 'dispatchUnit', staleArgs);
    assert.equal(staleDispatch.ok, false);
    assert.equal(srv.store.getSnapshot().tickets.some((ticket) => ticket.callId === ended.id), false);
  } finally {
    await srv.cleanup();
  }
});

test('bootstrap setup fails closed without high-entropy secret, hides secret, and rate-limits guesses', async () => {
  // 1) Missing OPERATOR_SETUP_TOKEN and OPERATOR_PASSWORD fails closed with 503
  const missingSrv = await startTempServer({ operatorPassword: '', operatorSetupToken: '' });
  try {
    const statusRes = await fetch(`${missingSrv.baseUrl}/api/auth/status`);
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as { setupRequired: boolean; bootstrapConfigured: boolean };
    assert.equal(status.setupRequired, true);
    assert.equal(status.bootstrapConfigured, false);

    const attempt = await fetch(`${missingSrv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'FirstVisitorPassword!99' }),
    });
    assert.equal(attempt.status, 503);
  } finally {
    await missingSrv.cleanup();
  }

  // 2) Short / weak OPERATOR_SETUP_TOKEN (< 24 chars) fails closed with 503
  const weakToken = 'too-short-secret';
  const weakSrv = await startTempServer({ operatorPassword: '', operatorSetupToken: weakToken });
  try {
    const statusRes = await fetch(`${weakSrv.baseUrl}/api/auth/status`);
    const statusRaw = await statusRes.text();
    assert.equal(statusRaw.includes(weakToken), false);
    const status = JSON.parse(statusRaw) as { setupRequired: boolean; bootstrapConfigured: boolean };
    assert.equal(status.setupRequired, true);
    assert.equal(status.bootstrapConfigured, false);

    const attempt = await fetch(`${weakSrv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupToken: weakToken, password: 'ValidOperatorPassword!99' }),
    });
    const attemptRaw = await attempt.text();
    assert.equal(attempt.status, 503);
    assert.equal(attemptRaw.includes(weakToken), false);
  } finally {
    await weakSrv.cleanup();
  }

  // 3) Configured high-entropy secret rejects missing/wrong secrets and rate-limits after 5 attempts
  const setupToken = generateSetupToken();
  const guardedSrv = await startTempServer({ operatorPassword: '', operatorSetupToken: setupToken });
  try {
    const healthRaw = await (await fetch(`${guardedSrv.baseUrl}/api/health`)).text();
    const statusRaw = await (await fetch(`${guardedSrv.baseUrl}/api/auth/status`)).text();
    assert.equal(healthRaw.includes(setupToken), false);
    assert.equal(statusRaw.includes(setupToken), false);
    const status = JSON.parse(statusRaw) as { setupRequired: boolean; bootstrapConfigured: boolean };
    assert.equal(status.setupRequired, true);
    assert.equal(status.bootstrapConfigured, true);

    // Attempt 1: missing setupToken in request body
    const missingBodyToken = await fetch(`${guardedSrv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'ValidOperatorPassword!99' }),
    });
    assert.equal(missingBodyToken.status, 401);
    assert.equal((await missingBodyToken.text()).includes(setupToken), false);

    // Attempts 2-5: wrong setupToken values
    for (let i = 0; i < 4; i++) {
      const wrong = await fetch(`${guardedSrv.baseUrl}/api/auth/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setupToken: `${generateSetupToken()}-wrong-${i}`,
          password: 'ValidOperatorPassword!99',
        }),
      });
      assert.equal(wrong.status, 401);
      assert.equal((await wrong.text()).includes(setupToken), false);
    }

    // Attempt 6: per-IP rate limit kicks in (even with the correct token)
    const rateLimited = await fetch(`${guardedSrv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        setupToken,
        password: 'ValidOperatorPassword!99',
      }),
    });
    assert.equal(rateLimited.status, 429);
    assert.ok(rateLimited.headers.get('retry-after'));
  } finally {
    await guardedSrv.cleanup();
  }
});

test('concurrent bootstrap attempts allow strictly one winner and block token replay across restart and recovery', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-race-'));
  const dbPath = path.join(tempDir, 'race.sqlite');
  const setupToken = generateSetupToken();

  try {
    // Boot #1: fire 5 simultaneous valid setup attempts (matches per-IP limit of 5)
    const first = await createRelayDeskServer({
      dbPath,
      mountViteDev: false,
      nodeEnv: 'test',
      operatorPassword: '',
      operatorSetupToken: setupToken,
    });
    await new Promise<void>((resolve) => first.server.listen(0, '127.0.0.1', () => resolve()));
    const addr1 = first.server.address();
    assert.ok(addr1 && typeof addr1 === 'object');
    const url1 = `http://127.0.0.1:${addr1.port}`;

    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        fetch(`${url1}/api/auth/setup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            setupToken,
            password: `ConcurrentPassword!${idx}234`,
          }),
        }).then(async (res) => ({ status: res.status, body: await res.text() }))
      )
    );

    const winners = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);
    assert.equal(winners.length, 1, `Expected exactly 1 setup winner, got statuses: ${responses.map((r) => r.status).join(',')}`);
    assert.equal(conflicts.length, 4);
    for (const r of responses) {
      assert.equal(r.body.includes(setupToken), false);
    }

    await first.close();

    // Boot #2: same DB and same OPERATOR_SETUP_TOKEN — bootstrap stays permanently closed
    const second = await createRelayDeskServer({
      dbPath,
      mountViteDev: false,
      nodeEnv: 'test',
      operatorPassword: '',
      operatorSetupToken: setupToken,
    });
    await new Promise<void>((resolve) => second.server.listen(0, '127.0.0.1', () => resolve()));
    const addr2 = second.server.address();
    assert.ok(addr2 && typeof addr2 === 'object');
    const url2 = `http://127.0.0.1:${addr2.port}`;

    const statusAfterRestart = (await (await fetch(`${url2}/api/auth/status`)).json()) as {
      setupRequired: boolean;
      bootstrapConfigured: boolean;
    };
    assert.equal(statusAfterRestart.setupRequired, false);
    assert.equal(statusAfterRestart.bootstrapConfigured, false);

    const replayAfterRestart = await fetch(`${url2}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupToken, password: 'ReplayAfterRestart!99' }),
    });
    assert.equal(replayAfterRestart.status, 409);
    await second.close();

    // Recovery safeguard: if operator_password_hash and operator_setup_completed are removed
    // WITHOUT rotating OPERATOR_SETUP_TOKEN, the consumed token hash still blocks reuse.
    const rawDb = new DatabaseSync(dbPath);
    rawDb
      .prepare('DELETE FROM meta WHERE key IN (?, ?)')
      .run('operator_password_hash', 'operator_setup_completed');
    rawDb.close();

    const thirdSameToken = await createRelayDeskServer({
      dbPath,
      mountViteDev: false,
      nodeEnv: 'test',
      operatorPassword: '',
      operatorSetupToken: setupToken,
    });
    await new Promise<void>((resolve) => thirdSameToken.server.listen(0, '127.0.0.1', () => resolve()));
    const addr3 = thirdSameToken.server.address();
    assert.ok(addr3 && typeof addr3 === 'object');
    const url3 = `http://127.0.0.1:${addr3.port}`;

    const statusUnrotated = (await (await fetch(`${url3}/api/auth/status`)).json()) as {
      setupRequired: boolean;
      bootstrapConfigured: boolean;
    };
    assert.equal(statusUnrotated.setupRequired, true);
    assert.equal(statusUnrotated.bootstrapConfigured, false);

    const unrotatedReplay = await fetch(`${url3}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupToken, password: 'RecoveredPassword!99' }),
    });
    assert.equal(unrotatedReplay.status, 409);

    // Wrong token during recovery still returns 401 (does not leak consumed-token state)
    const wrongDuringRecovery = await fetch(`${url3}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupToken: generateSetupToken(), password: 'RecoveredPassword!99' }),
    });
    assert.equal(wrongDuringRecovery.status, 401);
    await thirdSameToken.close();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('WebSocket /ws/events enforces origin checks and single-use auth tickets', async () => {
  const srv = await startTempServer({ operatorPassword: 'EnvOperatorPassword!99' });
  try {
    // Missing ticket rejected
    const noTicket = await connectWs(`${srv.wsBaseUrl}/ws/events`, { Origin: srv.baseUrl });
    assert.equal(noTicket.ok, false);
    assert.equal(noTicket.statusCode, 401);

    // Login & mint single-use ticket
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'EnvOperatorPassword!99' }),
    });
    const { token } = (await loginRes.json()) as { token: string };

    const ticketRes = await fetch(`${srv.baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'events' }),
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    // Cross-origin rejected before consuming ticket
    const badOrigin = await connectWs(
      `${srv.wsBaseUrl}/ws/events?ticket=${encodeURIComponent(ticket)}`,
      { Origin: 'https://evil.example.com' }
    );
    assert.equal(badOrigin.ok, false);
    assert.equal(badOrigin.statusCode, 403);

    // Valid origin + ticket succeeds
    const valid = await connectWs(
      `${srv.wsBaseUrl}/ws/events?ticket=${encodeURIComponent(ticket)}`,
      { Origin: srv.baseUrl }
    );
    assert.equal(valid.ok, true);
    const snapshotMsg =
      valid.messages[0] ??
      (await new Promise<string>((resolve) => {
        valid.ws.once('message', (data) => resolve(data.toString()));
      }));
    assert.equal(JSON.parse(snapshotMsg).type, 'state:snapshot');
    valid.ws.close();

    // Replay of same ticket rejected
    const replay = await connectWs(
      `${srv.wsBaseUrl}/ws/events?ticket=${encodeURIComponent(ticket)}`,
      { Origin: srv.baseUrl }
    );
    assert.equal(replay.ok, false);
    assert.equal(replay.statusCode, 401);
  } finally {
    await srv.cleanup();
  }
});

test('operator logout invalidates outstanding WebSocket tickets from that session', async () => {
  const srv = await startTempServer({ operatorPassword: 'EnvOperatorPassword!99' });
  try {
    const login = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'EnvOperatorPassword!99' }),
    });
    assert.equal(login.status, 200);
    const { token } = await login.json() as { token: string };

    const ticketResponse = await fetch(`${srv.baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'events' }),
    });
    assert.equal(ticketResponse.status, 200);
    const { ticket } = await ticketResponse.json() as { ticket: string };

    const activeTicketResponse = await fetch(`${srv.baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'events' }),
    });
    const { ticket: activeTicket } = await activeTicketResponse.json() as { ticket: string };
    const activeConnection = await connectWs(
      `${srv.wsBaseUrl}/ws/events?ticket=${encodeURIComponent(activeTicket)}`,
      { Origin: srv.baseUrl },
    );
    assert.equal(activeConnection.ok, true);
    if (!activeConnection.ok) return;
    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket remained open after logout')), 1000);
      activeConnection.ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const logout = await fetch(`${srv.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(logout.status, 200);
    await closed;
    assert.equal(activeConnection.ws.readyState, WebSocket.CLOSED);

    const replay = await connectWs(
      `${srv.wsBaseUrl}/ws/events?ticket=${encodeURIComponent(ticket)}`,
      { Origin: srv.baseUrl },
    );
    assert.equal(replay.ok, false);
    assert.equal(replay.statusCode, 401);
  } finally {
    await srv.cleanup();
  }
});

test('authenticated operator ticket status PATCH overrides freely and broadcasts only actual changes', async () => {
  const srv = await startTempServer({ operatorPassword: 'EnvOperatorPassword!99' });
  const dbHandle = openDatabase(srv.dbPath);
  try {
    dbHandle.db.prepare(`INSERT INTO tickets (
      id, code, call_id, caller_issue, location, vehicle_or_unit, severity,
      assigned_unit, eta_minutes, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('operator-status-ticket', 'HD-OP01', 'a-different-call', 'Tow needed', 'Pier 3', 'Sedan', 'priority', 'Unit 04', 18, 'dispatched', new Date().toISOString());

    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'EnvOperatorPassword!99' }),
    });
    assert.equal(loginRes.status, 200);
    const { token } = (await loginRes.json()) as { token: string };
    const ticketRes = await fetch(`${srv.baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'events' }),
    });
    const { ticket: wsTicket } = (await ticketRes.json()) as { ticket: string };
    const connected = await connectWs(`${srv.wsBaseUrl}/ws/events?ticket=${encodeURIComponent(wsTicket)}`, { Origin: srv.baseUrl });
    assert.equal(connected.ok, true);
    if (!connected.ok) return;
    const ws = connected.ws;
    const messages = connected.messages;
    const eventCount = () => messages.map((raw) => JSON.parse(raw) as { type: string }).filter((event) => event.type === 'ticket:upserted').length;
    const patch = (status: string, authenticated = true) => fetch(`${srv.baseUrl}/api/actions/ticket/operator-status-ticket`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(authenticated ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ status }),
    });
    const settleEvents = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

    const unauthorized = await patch('resolved', false);
    assert.equal(unauthorized.status, 401);
    assert.equal(eventCount(), 0);

    const jumpToResolved = await patch('resolved');
    assert.equal(jumpToResolved.status, 200);
    assert.equal((await jumpToResolved.json() as { status: string }).status, 'resolved');
    await settleEvents();
    assert.equal(eventCount(), 1);

    const repeated = await patch('resolved');
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json() as { status: string }).status, 'resolved');
    await settleEvents();
    assert.equal(eventCount(), 1, 'same-status update must not broadcast another ticket:upserted event');

    const resetToDispatched = await patch('dispatched');
    assert.equal(resetToDispatched.status, 200);
    await settleEvents();
    assert.equal(eventCount(), 2);
    const jumpToEnRoute = await patch('en_route');
    assert.equal(jumpToEnRoute.status, 200);
    await settleEvents();
    assert.equal(eventCount(), 3);

    const invalid = await patch('cancelled');
    assert.equal(invalid.status, 400);
    const missing = await fetch(`${srv.baseUrl}/api/actions/ticket/no-such-ticket`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved' }),
    });
    assert.equal(missing.status, 404);
    await settleEvents();
    assert.equal(eventCount(), 3);
    ws.close();
  } finally {
    dbHandle.close();
    await srv.cleanup();
  }
});

test('Twilio webhooks and ConversationRelay WS fail closed in production without auth token', async () => {
  const srv = await startTempServer({ nodeEnv: 'production', twilioAuthToken: '' });
  try {
    const voiceRes = await fetch(`${srv.baseUrl}/twilio/voice`, { method: 'POST' });
    assert.equal(voiceRes.status, 503);

    const statusRes = await fetch(`${srv.baseUrl}/twilio/status`, { method: 'POST' });
    assert.equal(statusRes.status, 503);

    const wsAttempt = await connectWs(`${srv.wsBaseUrl}/twilio/relay?agentId=harborline-dispatch`);
    assert.equal(wsAttempt.ok, false);
    assert.equal(wsAttempt.statusCode, 503);
  } finally {
    await srv.cleanup();
  }
});

test('Twilio HTTP webhooks and ConversationRelay WS validate X-Twilio-Signature and handle interrupt', async () => {
  const authToken = 'test_twilio_auth_token_12345';
  const srv = await startTempServer({
    nodeEnv: 'production',
    twilioAuthToken: authToken,
    agentTurnRunner: async ({ callerText, store, callId }) => {
      if (callerText.includes('slow')) {
        await new Promise((r) => setTimeout(r, 120));
      }
      store.executeToolAction(callId, 'recordLighthouseClue', {
        category: 'clue',
        title: 'Flare Logged',
        detail: callerText,
      });
      return { replyText: `Ack: ${callerText}`, latencyMs: 12, toolsExecuted: [] };
    },
  });

  try {
    const voicePath = '/twilio/voice?agentId=lighthouse-marek';
    const fullVoiceUrl = `${srv.baseUrl}${voicePath}`;
    const bodyParams = { CallSid: 'CA123', From: '+14155550123' };
    const formBody = new URLSearchParams(bodyParams).toString();

    // Missing signature fails with 403
    const missingSig = await fetch(fullVoiceUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody,
    });
    assert.equal(missingSig.status, 403);

    // Tampered signature fails with 403
    const badSig = await fetch(fullVoiceUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': 'forged-signature',
      },
      body: formBody,
    });
    assert.equal(badSig.status, 403);

    // Valid signature returns ConversationRelay TwiML
    const validVoiceSig = computeTwilioSignature(authToken, fullVoiceUrl, bodyParams);
    const validRes = await fetch(fullVoiceUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': validVoiceSig,
      },
      body: formBody,
    });
    assert.equal(validRes.status, 200);
    const twiml = await validRes.text();
    assert.match(twiml, /<ConversationRelay/);
    assert.match(twiml, /interruptible="true"/);

    // Unsigned WS handshake rejected with 401
    const relayPath = '/twilio/relay?agentId=lighthouse-marek';
    const unsignedWs = await connectWs(`${srv.wsBaseUrl}${relayPath}`);
    assert.equal(unsignedWs.ok, false);
    assert.equal(unsignedWs.statusCode, 401);

    // Signed WS handshake succeeds and suppresses interrupted turn
    const validWsSig = computeTwilioSignature(authToken, `${srv.wsBaseUrl}${relayPath}`, {});
    const signedWs = await connectWs(`${srv.wsBaseUrl}${relayPath}`, {
      'X-Twilio-Signature': validWsSig,
    });
    assert.equal(signedWs.ok, true);

    const received: string[] = [];
    signedWs.ws.on('message', (data) => received.push(data.toString()));

    signedWs.ws.send(JSON.stringify({ type: 'setup', callSid: 'CA999', from: '+14155550155' }));
    signedWs.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'slow first prompt' }));
    await new Promise((r) => setTimeout(r, 25));
    signedWs.ws.send(JSON.stringify({ type: 'interrupt' }));
    signedWs.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'urgent second prompt' }));

    await new Promise((r) => setTimeout(r, 220));
    signedWs.ws.close();

    assert.equal(received.length, 1);
    const parsed = JSON.parse(received[0]) as { type: string; token: string; last: boolean };
    assert.equal(parsed.type, 'text');
    assert.equal(parsed.token, 'Ack: urgent second prompt');
    assert.equal(parsed.last, true);
  } finally {
    await srv.cleanup();
  }
});

test('ConversationRelay discards a delayed stale tool action after interruption and allows the newer turn', async () => {
  let releaseStale!: () => void;
  const staleGate = new Promise<void>((resolve) => { releaseStale = resolve; });
  let staleRunnerStarted!: () => void;
  const staleStarted = new Promise<void>((resolve) => { staleRunnerStarted = resolve; });
  let staleResult: Record<string, unknown> | undefined;
  let preparedArgs: Record<string, unknown> | undefined;
  const srv = await startTempServer({
    nodeEnv: 'production',
    twilioAuthToken: 'test_twilio_auth_token_12345',
    agentTurnRunner: async ({ callerText, store, callId }) => {
      if (callerText === 'slow stale turn') {
        staleRunnerStarted();
        await staleGate;
        staleResult = store.executeToolAction(callId, 'dispatchUnit', {
          vehicle: 'blue Honda Civic', issue: 'Towing required', location: 'I-90 mile 14', severity: 'priority',
        });
      } else if (callerText === 'new current turn') {
        const details = {
          vehicle: 'blue Honda Civic', issue: 'Towing required', location: 'I-90 mile 14', severity: 'priority',
        };
        const prepared = store.executeToolAction(callId, 'prepareDispatch', details);
        preparedArgs = { ...details, confirmationToken: prepared.confirmationToken };
        store.appendCallMessage(callId, {
          speaker: 'tool', text: 'prepareDispatch staged details', toolName: 'prepareDispatch',
          toolArgs: details, toolResult: prepared,
        });
        return { replyText: String(prepared.readBackText), latencyMs: 1, toolsExecuted: [] };
      } else if (callerText === 'Yes, please.' && preparedArgs) {
        const confirmed = store.executeToolAction(callId, 'dispatchUnit', preparedArgs);
        store.appendCallMessage(callId, {
          speaker: 'tool', text: confirmed.ok === true ? 'dispatchUnit executed' : 'dispatchUnit rejected',
          toolName: 'dispatchUnit', toolArgs: preparedArgs, toolResult: confirmed,
        });
        return { replyText: confirmed.ok === true ? 'Simulated dispatch request created.' : 'No request was created.', latencyMs: 1, toolsExecuted: [] };
      }
      return { replyText: `Ack: ${callerText}`, latencyMs: 1, toolsExecuted: [] };
    },
  });
  const ticketEvents: unknown[] = [];
  const unsubscribe = srv.store.subscribeEvents((event) => {
    if (event.type === 'ticket:upserted') ticketEvents.push(event);
  });
  const waitForRelay = async (predicate: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for Relay turn condition.');
  };
  try {
    const relayPath = '/twilio/relay?agentId=harborline-dispatch';
    const signature = computeTwilioSignature(
      'test_twilio_auth_token_12345', `${srv.wsBaseUrl}${relayPath}`, {},
    );
    const connection = await connectWs(`${srv.wsBaseUrl}${relayPath}`, { 'X-Twilio-Signature': signature });
    assert.equal(connection.ok, true);
    if (!connection.ok) return;
    connection.ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-RD07', from: '+14155550123' }));
    connection.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: "I'm in a safe place away from traffic." }));
    await waitForRelay(() => connection.messages.some((raw) => JSON.parse(raw).token === "Ack: I'm in a safe place away from traffic."));

    connection.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'slow stale turn' }));
    await staleStarted;
    connection.ws.send(JSON.stringify({ type: 'interrupt' }));
    connection.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'new current turn' }));
    await waitForRelay(() => connection.messages.some((raw) =>
      JSON.parse(raw).token === 'Please confirm this simulated dispatch request: vehicle blue Honda Civic; issue Towing required; location I-90 mile 14. Should I create this simulated dispatch request? Please say yes or no.'
    ));
    assert.equal(srv.store.getSnapshot().tickets.length, 0);
    assert.equal(ticketEvents.length, 0);

    releaseStale();
    await waitForRelay(() => staleResult !== undefined);
    assert.equal(staleResult?.ok, false);
    assert.equal(staleResult?.errorCode, 'TURN_CANCELLED');

    connection.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Yes, please.' }));
    await waitForRelay(() => connection.messages.some((raw) => JSON.parse(raw).token === 'Simulated dispatch request created.'));
    assert.equal(srv.store.getSnapshot().tickets.length, 1);
    assert.equal(ticketEvents.length, 1);
    connection.ws.close();
  } finally {
    releaseStale();
    unsubscribe();
    await srv.cleanup();
  }
});

test('ConversationRelay restores bounded history for the same Twilio call and isolates other calls', async () => {
  const observed: Array<{ callId: string; history: Array<{ speaker: string; text: string }> }> = [];
  const srv = await startTempServer({
    nodeEnv: 'production', twilioAuthToken: 'test_twilio_auth_token_12345',
    agentTurnRunner: async ({ callId, history, callerText }) => {
      observed.push({ callId, history: [...history] });
      return { replyText: `Reply to ${callerText}`, latencyMs: 1, toolsExecuted: [] };
    },
  });
  const connectRelay = async () => {
    const relayPath = '/twilio/relay?agentId=harborline-dispatch';
    const signature = computeTwilioSignature('test_twilio_auth_token_12345', `${srv.wsBaseUrl}${relayPath}`, {});
    return connectWs(`${srv.wsBaseUrl}${relayPath}`, { 'X-Twilio-Signature': signature });
  };
  const waitForReply = async (connection: Extract<Awaited<ReturnType<typeof connectWs>>, { ok: true }>, reply: string) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (connection.messages.some((raw) => JSON.parse(raw).token === reply)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for ConversationRelay reply.');
  };
  try {
    const first = await connectRelay();
    assert.equal(first.ok, true);
    if (!first.ok) return;
    first.ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-RD08-SAME', from: '+14155550123' }));
    first.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'I have a flat tire at I-90 mile 14.' }));
    await waitForReply(first, 'Reply to I have a flat tire at I-90 mile 14.');
    const firstCallId = observed[0]?.callId;

    const resumed = await connectRelay();
    assert.equal(resumed.ok, true);
    if (!resumed.ok) return;
    resumed.ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-RD08-SAME', from: '+14155550123' }));
    resumed.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'The vehicle is a blue Honda Civic.' }));
    await waitForReply(resumed, 'Reply to The vehicle is a blue Honda Civic.');
    assert.equal(observed[1]?.callId, firstCallId);
    assert.match(observed[1]?.history[0]?.text ?? '', /Harborline Dispatch demo/);
    assert.deepEqual(observed[1]?.history.slice(-2).map((item) => item.text), [
      'I have a flat tire at I-90 mile 14.', 'Reply to I have a flat tire at I-90 mile 14.',
    ]);
    first.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'stale connection must not write this.' }));
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(observed.length, 2);
    resumed.ws.close();
    first.ws.close();

    const separate = await connectRelay();
    assert.equal(separate.ok, true);
    if (!separate.ok) return;
    separate.ws.send(JSON.stringify({ type: 'setup', callSid: 'CA-RD08-OTHER', from: '+14155550123' }));
    separate.ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'This is another call.' }));
    await waitForReply(separate, 'Reply to This is another call.');
    assert.notEqual(observed[2]?.callId, firstCallId);
    assert.equal(observed[2]?.history.some((item) => item.text.includes('flat tire at I-90 mile 14')), false);
    assert.equal(observed[2]?.history.some((item) => item.text.includes('Reply to I have a flat tire')), false);
    separate.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test('outbound /api/twilio/call enforces opt-in, E.164, allowlist, cooldown, and rate limits without real calls', async () => {
  const fetchCalls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    fetchCalls.push(String(input));
    return new Response(JSON.stringify({ sid: `CA_MOCK_${fetchCalls.length}`, status: 'queued' }), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  // 1) Disabled by default
  const disabledSrv = await startTempServer({
    operatorPassword: 'StrongOutboundPassword!1',
    enableOutboundCalls: false,
    twilioAccountSid: 'AC_TEST',
    twilioAuthToken: 'TOKEN_TEST',
    twilioPhoneNumber: '+14155550100',
    fetchImpl: fakeFetch,
  });
  try {
    const login = await fetch(`${disabledSrv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'StrongOutboundPassword!1' }),
    });
    const { token } = (await login.json()) as { token: string };
    const blocked = await fetch(`${disabledSrv.baseUrl}/api/twilio/call`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '+14155550199' }),
    });
    assert.equal(blocked.status, 403);
    assert.equal(fetchCalls.length, 0);
  } finally {
    await disabledSrv.cleanup();
  }

  // 2) Enabled with strict allowlist + cooldown + rate limit
  const allowedSrv = await startTempServer({
    operatorPassword: 'StrongOutboundPassword!2',
    enableOutboundCalls: true,
    allowedDestinations: '+14155550111,+14155550222',
    twilioAccountSid: 'AC_TEST',
    twilioAuthToken: 'TOKEN_TEST',
    twilioPhoneNumber: '+14155550100',
    outboundPerHourLimit: 1,
    fetchImpl: fakeFetch,
  });
  try {
    const login = await fetch(`${allowedSrv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'StrongOutboundPassword!2' }),
    });
    const { token } = (await login.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const invalid = await fetch(`${allowedSrv.baseUrl}/api/twilio/call`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: '555-1234' }),
    });
    assert.equal(invalid.status, 400);

    const disallowed = await fetch(`${allowedSrv.baseUrl}/api/twilio/call`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: '+14155550999' }),
    });
    assert.equal(disallowed.status, 403);

    const okCall = await fetch(`${allowedSrv.baseUrl}/api/twilio/call`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: '+14155550111', agentId: 'harborline-dispatch' }),
    });
    assert.equal(okCall.status, 201);
    assert.equal(fetchCalls.length, 1);

    // Cooldown rejects immediate duplicate dial
    const cooldown = await fetch(`${allowedSrv.baseUrl}/api/twilio/call`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: '+14155550111' }),
    });
    assert.equal(cooldown.status, 429);

    // Rate limit rejects second number within same hour
    const rateLimited = await fetch(`${allowedSrv.baseUrl}/api/twilio/call`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: '+14155550222' }),
    });
    assert.equal(rateLimited.status, 429);
    assert.equal(fetchCalls.length, 1);
  } finally {
    await allowedSrv.cleanup();
  }
});

test('SQLite persistence survives full server close and restart', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-persist-'));
  const dbPath = path.join(tempDir, 'persist.sqlite');
  const setupToken = generateSetupToken();

  try {
    // Boot #1
    const first = await createRelayDeskServer({
      dbPath,
      mountViteDev: false,
      nodeEnv: 'test',
      operatorPassword: '',
      operatorSetupToken: setupToken,
    });
    await new Promise<void>((resolve) => first.server.listen(0, '127.0.0.1', () => resolve()));
    const addr1 = first.server.address();
    assert.ok(addr1 && typeof addr1 === 'object');
    const url1 = `http://127.0.0.1:${addr1.port}`;

    // Setup password using one-time secret, create custom agent, call, messages, and all tool records
    const setupRes = await fetch(`${url1}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupToken, password: 'PersistentPassword!2026' }),
    });
    assert.equal(setupRes.status, 201);
    const { token } = (await setupRes.json()) as { token: string };
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const agentRes = await fetch(`${url1}/api/agents`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Ferry Control',
        track: 'track-1',
        greeting: 'Ferry Control listening.',
        systemPrompt: 'Report ferry departures clearly.',
        voice: 'Puck',
        toolNames: ['dispatchUnit'],
      }),
    });
    assert.equal(agentRes.status, 201);
    const createdAgent = (await agentRes.json()) as { id: string };

    const unauthorizedCall = first.store.createCallSession({ agentId: 'lighthouse-marek', source: 'relay-sim' });
    first.store.appendCallMessage(unauthorizedCall.id, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    const unauthorized = first.store.executeToolAction(unauthorizedCall.id, 'dispatchUnit', {
      issue: 'Flat tire', location: 'I-90', severity: 'priority',
    });
    assert.equal(unauthorized.ok, false);

    const call = first.store.createCallSession({
      agentId: createdAgent.id,
      source: 'relay-sim',
    });
    first.store.appendCallMessage(call.id, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    first.store.appendCallMessage(call.id, { speaker: 'caller', text: 'Flat tire on I-90.' });
    const dispatchResult = first.store.executeToolAction(call.id, 'dispatchUnit', stageAuthorizedDispatch(first.store, call.id, {
      location: 'I-90 Mile 14',
      issue: 'Flat tire',
      severity: 'urgent',
    }));
    assert.equal(dispatchResult.ok, true);
    assert.equal(dispatchResult.assignedUnit, 'Unit 11 · Rapid Assist');
    assert.equal(typeof dispatchResult.assignmentReason, 'string');
    assert.match(dispatchResult.assignmentReason as string, /synthetic capability/i);

  assert.equal(dispatchResult.executionMode, 'simulated');

  const malformedCall = first.store.createCallSession({ agentId: createdAgent.id, source: 'relay-sim' });
  first.store.appendCallMessage(malformedCall.id, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
  const malformedInputs: unknown[] = [
    { issue: 42, location: 'I-90', severity: 'priority' },
    { issue: 'Flat tire', location: 'I-90', severity: 'emergency' },
    { issue: 'Flat tire', location: 'x'.repeat(181), severity: 'priority' },
    { issue: 'Flat tire', location: 'I-90', severity: 'priority', vehicle: false },
    { issue: 'Flat tire', location: 'I-90' },
  ];
  for (const input of malformedInputs) {
    assert.equal(first.store.executeToolAction(malformedCall.id, 'dispatchUnit', input as Record<string, unknown>).ok, false);
  }
  assert.equal(first.store.getSnapshot().tickets.some((ticket) => ticket.callId === malformedCall.id), false);

  for (const text of ["I'm not in a safe place.", "I don't feel safe.", "I can't confirm I'm safe.", "I think I might be safe."]) {
    const ambiguousCall = first.store.createCallSession({ agentId: createdAgent.id, source: 'relay-sim' });
    first.store.appendCallMessage(ambiguousCall.id, { speaker: 'caller', text });
    const denied = first.store.executeToolAction(ambiguousCall.id, 'dispatchUnit', {
      issue: 'Flat tire', location: 'I-90', severity: 'priority',
    });
    assert.notEqual(denied.ok, true, text);
  }


  // Retrying the same call must replay its original dispatch, not create another ticket.
  const replayResult = first.store.executeToolAction(call.id, 'dispatchUnit', {
    location: 'Different location',
    issue: 'Towing required',
    severity: 'priority',
  });
  assert.equal(replayResult.ok, true);
  assert.equal(replayResult.idempotentReplay, true);
  assert.equal(replayResult.confirmationCode, dispatchResult.confirmationCode);
  assert.equal(replayResult.assignedUnit, dispatchResult.assignedUnit);
  assert.equal(
    first.store.getSnapshot().tickets.filter((ticket) => ticket.callId === call.id).length,
    1
  );

  const provenanceDb = new DatabaseSync(dbPath);
  try {
    const persisted = provenanceDb.prepare(
      'SELECT execution_mode FROM tickets WHERE code = ?'
    ).get(String(dispatchResult.confirmationCode)) as
      | { execution_mode: string }
      | undefined;

    assert.equal(persisted?.execution_mode, 'simulated');
  } finally {
    provenanceDb.close();
  }

  // Deleting the original ticket must not release its call's idempotency claim.
  const deletedTicketCall = first.store.createCallSession({
    agentId: createdAgent.id,
    source: 'relay-sim',
  });
  first.store.appendCallMessage(deletedTicketCall.id, {
    speaker: 'caller',
    text: "I'm in a safe place away from traffic.",
  });

  const originalDeletedTicketDispatch = first.store.executeToolAction(
    deletedTicketCall.id,
    'dispatchUnit',
    stageAuthorizedDispatch(first.store, deletedTicketCall.id, {
      location: 'Synthetic test location',
      issue: 'Towing required',
      severity: 'priority',
    }),
  );
  assert.equal(originalDeletedTicketDispatch.ok, true);

  const deletionDb = new DatabaseSync(dbPath);
  try {
    deletionDb.prepare('DELETE FROM tickets WHERE code = ?').run(
      String(originalDeletedTicketDispatch.confirmationCode),
    );
  } finally {
    deletionDb.close();
  }

  const deletedTicketRetry = first.store.executeToolAction(
    deletedTicketCall.id,
    'dispatchUnit',
    {
      location: 'Different synthetic location',
      issue: 'Flat tire',
      severity: 'urgent',
    },
  );
  assert.equal(deletedTicketRetry.ok, false);
  assert.equal(
    deletedTicketRetry.errorCode,
    'DISPATCH_ALREADY_CREATED_TICKET_DELETED',
  );
  assert.equal(
    first.store.getSnapshot().tickets.some(
      (ticket) => ticket.callId === deletedTicketCall.id,
    ),
    false,
  );

    first.store.appendCallMessage(call.id, {
      speaker: 'tool',
      // Deleting a ticket must not erase the call's idempotency claim.
      text: 'dispatchUnit executed in persistence test',
      toolName: 'dispatchUnit',
      toolArgs: {
        location: 'I-90 Mile 14',
        issue: 'Flat tire',
        severity: 'urgent',
      },
      toolResult: dispatchResult,
    });
    first.store.executeToolAction(call.id, 'createReservation', {
      guestName: 'Elena Vance',
      roomType: 'Harbor Suite',
      checkInDate: '2026-12-28',
      nights: 2,
    });
    first.store.executeToolAction(call.id, 'recordLighthouseClue', {
      category: 'vessel',
      title: 'Bell off shoal',
      detail: 'Three slow strikes heard through fog.',
    });
    first.store.executeToolAction(call.id, 'toggleFoghorn', { active: true, reason: 'Vessel bearing' });

    // Verify real-store capability mappings using separate synthetic calls.
    const capabilityCases = [
      { issue: 'Towing required', expected: 'Unit 04 · Heavy Tow' },
      { issue: 'Vehicle lockout', expected: 'Unit 11 · Rapid Assist' },
      { issue: 'Engine stalled', expected: 'Unit 07 · Utility Van' },
      { issue: 'Ran out of gas', expected: 'Unit 09 · Fuel Assist' },
    ];

    const initialTicketCount = first.store.getSnapshot().tickets.length;

    for (const [index, scenario] of capabilityCases.entries()) {
      const scenarioCall = first.store.createCallSession({
        agentId: createdAgent.id,
        source: 'relay-sim',
      });
      first.store.appendCallMessage(scenarioCall.id, {
        speaker: 'caller',
        text: `I'm in a safe place away from traffic. ${scenario.issue}.`,
      });

      const result = first.store.executeToolAction(
        scenarioCall.id,
        'dispatchUnit',
        stageAuthorizedDispatch(first.store, scenarioCall.id, {
          location: 'Synthetic test location',
          issue: scenario.issue,
          severity: 'priority',
        }),
      );

      assert.equal(result.ok, true, `${scenario.issue} should be accepted`);
      assert.equal(result.assignedUnit, scenario.expected);
      assert.equal(
        first.store.getSnapshot().tickets.length,
        initialTicketCount + index + 1,
        `${scenario.issue} should create exactly one ticket`,
      );
    }

    // Unsupported issues must be rejected.
    const ticketCountBeforeRejections = first.store.getSnapshot().tickets.length;
    const unsupportedCall = first.store.createCallSession({
      agentId: createdAgent.id,
      source: 'relay-sim',
    });
    first.store.appendCallMessage(unsupportedCall.id, {
      speaker: 'caller',
      text: "I'm in a safe place away from traffic.",
    });
    const unsupportedResult = first.store.executeToolAction(
      unsupportedCall.id,
      'dispatchUnit',
      {
        location: 'Synthetic test location',
        issue: 'Alien spacecraft recovery',
        severity: 'priority',
      },
    );
    assert.equal(unsupportedResult.ok, false);
    assert.equal(unsupportedResult.errorCode, 'NO_ELIGIBLE_UNIT');
    assert.equal(first.store.getSnapshot().tickets.length, ticketCountBeforeRejections);

    // A rejected attempt must not reserve the call's dispatch idempotency key.
    const recoveredResult = first.store.executeToolAction(
      unsupportedCall.id,
      'dispatchUnit',
      stageAuthorizedDispatch(first.store, unsupportedCall.id, {
        location: 'Synthetic test location',
        issue: 'Towing required',
        severity: 'priority',
      }),
    );
    assert.equal(recoveredResult.ok, true);
    assert.equal(recoveredResult.idempotentReplay, false);
    assert.equal(recoveredResult.assignedUnit, 'Unit 04 · Heavy Tow');
    assert.equal(
      first.store.getSnapshot().tickets.filter(
        (ticket) => ticket.callId === unsupportedCall.id,
      ).length,
      1,
    );

    // Missing safety confirmation must block dispatch.
    const unconfirmedCall = first.store.createCallSession({
      agentId: createdAgent.id,
      source: 'relay-sim',
    });
    const unconfirmedResult = first.store.executeToolAction(
      unconfirmedCall.id,
      'dispatchUnit',
      {
        location: 'Synthetic test location',
        issue: 'Flat tire',
        severity: 'priority',
      },
    );
    assert.equal(unconfirmedResult.ok, false);
    assert.equal(unconfirmedResult.errorCode, 'SAFETY_CONFIRMATION_REQUIRED');
    assert.equal(first.store.getSnapshot().tickets.length, ticketCountBeforeRejections + 1);

    // An explicitly unsafe caller must also be blocked.
    const unsafeCall = first.store.createCallSession({
      agentId: createdAgent.id,
      source: 'relay-sim',
    });
    first.store.appendCallMessage(unsafeCall.id, {
      speaker: 'caller',
      text: "I'm not safe; I'm in the roadway.",
    });
    const unsafeResult = first.store.executeToolAction(
      unsafeCall.id,
      'dispatchUnit',
      {
        location: 'Synthetic test location',
        issue: 'Flat tire',
        severity: 'priority',
      },
    );
    assert.equal(unsafeResult.ok, false);
    assert.equal(unsafeResult.errorCode, 'CALLER_UNSAFE');
    assert.equal(first.store.getSnapshot().tickets.length, ticketCountBeforeRejections + 1);

    // Generic safe statements cannot clear a previously reported hazard.
  const unsafeThenGenericSafeCall = first.store.createCallSession({
    agentId: createdAgent.id,
    source: 'relay-sim',
  });
  first.store.appendCallMessage(unsafeThenGenericSafeCall.id, {
    speaker: 'caller',
    text: "I'm in the roadway and not safe.",
  });
  first.store.appendCallMessage(unsafeThenGenericSafeCall.id, {
    speaker: 'caller',
    text: "I'm safe.",
  });
  const unsafeThenGenericSafeResult = first.store.executeToolAction(
    unsafeThenGenericSafeCall.id, 'dispatchUnit',
    { location: 'Synthetic test location', issue: 'Flat tire', severity: 'priority' },
  );
  assert.equal(unsafeThenGenericSafeResult.ok, false);
  assert.equal(unsafeThenGenericSafeResult.errorCode, 'CALLER_UNSAFE');

  // Explicit caller-reported relocation resolves the previous hazard.
  const relocatedCall = first.store.createCallSession({
    agentId: createdAgent.id,
    source: 'relay-sim',
  });
  first.store.appendCallMessage(relocatedCall.id, {
    speaker: 'caller',
    text: "I'm in the roadway and not safe.",
  });
  first.store.appendCallMessage(relocatedCall.id, {
    speaker: 'caller',
    text: "I've moved away from traffic and I'm now in a safe place.",
  });
  const relocatedResult = first.store.executeToolAction(
    relocatedCall.id, 'dispatchUnit',
    stageAuthorizedDispatch(first.store, relocatedCall.id,
      { location: 'Synthetic test location', issue: 'Flat tire', severity: 'priority' }),
  );
  assert.equal(relocatedResult.ok, true);
  assert.equal(relocatedResult.assignedUnit, 'Unit 11 · Rapid Assist');

  // A later unsafe report overrides an earlier safe statement.
  const safeThenUnsafeCall = first.store.createCallSession({
    agentId: createdAgent.id,
    source: 'relay-sim',
  });
  first.store.appendCallMessage(safeThenUnsafeCall.id, {
    speaker: 'caller',
    text: "I'm in a safe place away from traffic.",
  });
  first.store.appendCallMessage(safeThenUnsafeCall.id, {
    speaker: 'caller',
    text: "I'm now in the roadway and not safe.",
  });
  const safeThenUnsafeResult = first.store.executeToolAction(
    safeThenUnsafeCall.id, 'dispatchUnit',
    { location: 'Synthetic test location', issue: 'Flat tire', severity: 'priority' },
  );
  assert.equal(safeThenUnsafeResult.ok, false);
  assert.equal(safeThenUnsafeResult.errorCode, 'CALLER_UNSAFE');

  // Assistant safety claims cannot substitute for caller confirmation.
  const assistantSafetyCall = first.store.createCallSession({
    agentId: createdAgent.id,
    source: 'relay-sim',
  });
  first.store.appendCallMessage(assistantSafetyCall.id, {
    speaker: 'agent',
    text: "The caller is in a safe place away from traffic.",
  });
  const assistantSafetyResult = first.store.executeToolAction(
    assistantSafetyCall.id, 'dispatchUnit',
    { location: 'Synthetic test location', issue: 'Flat tire', severity: 'priority' },
  );
  assert.equal(assistantSafetyResult.ok, false);
  assert.equal(assistantSafetyResult.errorCode, 'SAFETY_CONFIRMATION_REQUIRED');

  // Only explicit relocation above may add a ticket.
  assert.equal(
    first.store.getSnapshot().tickets.length,
    ticketCountBeforeRejections + 2,
  );

  // Fully close server #1 and SQLite handle
    await first.close();

    // Boot #2 against the EXACT same SQLite file
    const second = await createRelayDeskServer({
      dbPath,
      mountViteDev: false,
      nodeEnv: 'test',
      operatorPassword: '',
      operatorSetupToken: setupToken,
    });
    await new Promise<void>((resolve) => second.server.listen(0, '127.0.0.1', () => resolve()));
    const addr2 = second.server.address();
    assert.ok(addr2 && typeof addr2 === 'object');
    const url2 = `http://127.0.0.1:${addr2.port}`;

    // Bootstrap remains permanently closed after restart even with original setup token
    const replayRes = await fetch(`${url2}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setupToken, password: 'AnotherPersistentPwd!2026' }),
    });
    assert.equal(replayRes.status, 409);

    // Verify password hash survived restart
    const loginRes = await fetch(`${url2}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'PersistentPassword!2026' }),
    });
    assert.equal(loginRes.status, 200);
    const { token: token2 } = (await loginRes.json()) as { token: string };

    const restartReplay = second.store.executeToolAction(call.id, 'dispatchUnit', {
      issue: 'Towing required', location: 'Different location', severity: 'priority',
    });
    assert.equal(restartReplay.ok, true);
    assert.equal(restartReplay.idempotentReplay, true);
    assert.equal(restartReplay.confirmationCode, dispatchResult.confirmationCode);

    // Verify all entities survived restart
    const stateRes = await fetch(`${url2}/api/state`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    const state = (await stateRes.json()) as {
      agents: Array<{ id: string; name: string }>;
      calls: Array<{
        id: string;
        messages: Array<{
          text: string;
          toolName?: string;
          toolResult?: {
            ok?: boolean;
            assignedUnit?: string;
            assignmentReason?: string;
          };
        }>;
      }>;
      tickets: Array<{
        location: string;
        executionMode: 'simulated';
      }>;
      reservations: Array<{ guestName: string }>;
      lighthouseLogs: Array<{ title: string }>;
      lighthouseState: { foghornActive: boolean };
    };

    assert.ok(state.agents.some((a) => a.id === createdAgent.id && a.name === 'Ferry Control'));
    const restoredCall = state.calls.find((c) => c.id === call.id);
    assert.ok(restoredCall);
    assert.ok(restoredCall.messages.some((m) => m.text === 'Flat tire on I-90.'));

    const restoredDispatch = restoredCall.messages.find(
      (m) => m.toolName === 'dispatchUnit',
    )?.toolResult;
    assert.equal(restoredDispatch?.ok, true);
    assert.equal(restoredDispatch?.assignedUnit, 'Unit 11 · Rapid Assist');
    assert.match(restoredDispatch?.assignmentReason ?? '', /synthetic capability/i);
    const restoredTicket = state.tickets.find(
      (ticket) => ticket.location === 'I-90 Mile 14',
    );
    assert.ok(restoredTicket);
    assert.equal(restoredTicket.executionMode, 'simulated');
    assert.equal(state.reservations[0]?.guestName, 'Elena Vance');
    assert.ok(state.lighthouseLogs.some((l) => l.title === 'Bell off shoal'));
    assert.equal(state.lighthouseState.foghornActive, true);

    await second.close();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});


test('orderly server shutdown closes active call sessions in persistent storage', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-shutdown-calls-'));
  const dbPath = path.join(tempDir, 'shutdown.sqlite');
  let first: Awaited<ReturnType<typeof createRelayDeskServer>> | undefined;
  let second: Awaited<ReturnType<typeof createRelayDeskServer>> | undefined;
  try {
    first = await createRelayDeskServer({ dbPath, mountViteDev: false, nodeEnv: 'test' });
    await new Promise<void>((resolve) => first!.server.listen(0, '127.0.0.1', () => resolve()));
    const active = first.store.createCallSession({
      agentId: 'harborline-dispatch',
      source: 'live-mic',
      includeGreeting: false,
    });
    assert.equal(first.store.getCallSession(active.id)?.status, 'active');

    await first.close();
    first = undefined;

    second = await createRelayDeskServer({ dbPath, mountViteDev: false, nodeEnv: 'test' });
    const restored = second.store.getCallSession(active.id);
    assert.equal(restored?.status, 'failed');
    assert.ok(restored?.endedAt);
    assert.ok(restored?.messages.some((message) =>
      message.toolName === 'turnCancelled' &&
      message.text.includes('Call ended'),
    ));
  } finally {
    if (second) await second.close();
    if (first) await first.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('legacy ticket databases gain simulated provenance without losing existing tickets', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-migration-'));
  const dbPath = path.join(tempDir, 'legacy.sqlite');

  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE tickets (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      call_id TEXT NOT NULL,
      caller_issue TEXT NOT NULL,
      location TEXT NOT NULL,
      vehicle_or_unit TEXT NOT NULL,
      severity TEXT NOT NULL,
      assigned_unit TEXT NOT NULL,
      eta_minutes INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO tickets VALUES (
      'legacy-1', 'HD-1234', 'call-1', 'Breakdown',
      'I-90', 'Car', 'priority', 'Unit 07', 18,
      'dispatched', '2026-12-22T10:00:00.000Z'
    );
  `);
  legacyDb.close();

  const migrated = openDatabase(dbPath);
  try {
    const columns = migrated.db.prepare('PRAGMA table_info(tickets)').all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === 'execution_mode'));

    const row = migrated.db.prepare(
      'SELECT id, code, execution_mode FROM tickets WHERE id = ?'
    ).get('legacy-1') as { id: string; code: string; execution_mode: string } | undefined;

    assert.ok(row);
    assert.equal(row.id, 'legacy-1');
    assert.equal(row.code, 'HD-1234');
    assert.equal(row.execution_mode, 'simulated');
  } finally {
    migrated.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('dispatch fails closed on call read errors and rolls back failed database writes', async () => {
  const srv = await startTempServer();
  const faultDb = new DatabaseSync(srv.dbPath);
  try {
    const agent = srv.store.getAgent('harborline-dispatch');
    const call = srv.store.createCallSession({ agentId: agent.id, source: 'relay-sim' });
    srv.store.appendCallMessage(call.id, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    const args = stageAuthorizedDispatch(srv.store, call.id, {
      issue: 'Towing required', location: 'I-90', severity: 'priority',
    });

    faultDb.exec(`CREATE TRIGGER reject_dispatch_write BEFORE INSERT ON tickets BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;`);
    const failedWrite = srv.store.executeToolAction(call.id, 'dispatchUnit', args);
    assert.equal(failedWrite.ok, false);
    assert.equal(srv.store.getSnapshot().tickets.some((ticket) => ticket.callId === call.id), false);
    faultDb.exec('DROP TRIGGER reject_dispatch_write;');

    const retry = srv.store.executeToolAction(call.id, 'dispatchUnit', args);
    assert.equal(retry.ok, true);
    assert.equal(retry.idempotentReplay, false);
    assert.equal(srv.store.getSnapshot().tickets.filter((ticket) => ticket.callId === call.id).length, 1);

    const unreadableCall = srv.store.createCallSession({ agentId: agent.id, source: 'relay-sim' });
    srv.store.appendCallMessage(unreadableCall.id, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    const ticketsBeforeBrokenRead = Number((faultDb.prepare('SELECT COUNT(*) AS count FROM tickets').get() as { count: number }).count);
    faultDb.exec('DROP TABLE messages;');
    const failedRead = srv.store.executeToolAction(unreadableCall.id, 'dispatchUnit', args);
    assert.equal(failedRead.ok, false);
    assert.equal(Number((faultDb.prepare('SELECT COUNT(*) AS count FROM tickets').get() as { count: number }).count), ticketsBeforeBrokenRead);
  } finally {
    faultDb.close();
    await srv.cleanup();
  }
});

test('dispatchUnit requires a matching fresh read-back and explicit caller authorization', async () => {
  const srv = await startTempServer();
  try {
    const call = srv.store.createCallSession({ agentId: 'harborline-dispatch', source: 'relay-sim' });
    srv.store.appendCallMessage(call.id, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    const details = { vehicle: 'blue Honda Civic', issue: 'Flat tire', location: 'I-90 mile 14', severity: 'priority' };

    const direct = srv.store.executeToolAction(call.id, 'dispatchUnit', details);
    assert.equal(direct.ok, false);
    assert.equal(direct.errorCode, 'DISPATCH_CONFIRMATION_REQUIRED');

    const staged = srv.store.executeToolAction(call.id, 'prepareDispatch', details);
    assert.equal(staged.ok, true);
    const dispatchArgs = { ...details, confirmationToken: staged.confirmationToken };
    srv.store.appendCallMessage(call.id, {
      speaker: 'tool', text: 'prepareDispatch staged details', toolName: 'prepareDispatch',
      toolArgs: details, toolResult: staged,
    });
    srv.store.appendCallMessage(call.id, { speaker: 'agent', text: String(staged.readBackText) });

    for (const text of ['No, do not create it.', 'Maybe.', 'Yes, that is wrong.']) {
      srv.store.appendCallMessage(call.id, { speaker: 'caller', text });
      const denied = srv.store.executeToolAction(call.id, 'dispatchUnit', dispatchArgs);
      assert.equal(denied.ok, false, text);
      assert.equal(denied.errorCode, 'DISPATCH_CONFIRMATION_REQUIRED');
    }
    assert.equal(srv.store.getSnapshot().tickets.some((ticket) => ticket.callId === call.id), false);

    // A corrected detail cannot reuse the old token or read-back.
    const corrected = { ...details, vehicle: 'black Toyota Camry' };
    srv.store.appendCallMessage(call.id, { speaker: 'caller', text: 'Actually it is a black Toyota Camry.' });
    const stale = srv.store.executeToolAction(call.id, 'dispatchUnit', {
      ...corrected, confirmationToken: staged.confirmationToken,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.errorCode, 'DISPATCH_CONFIRMATION_REQUIRED');

    const newStage = srv.store.executeToolAction(call.id, 'prepareDispatch', corrected);
    assert.equal(newStage.ok, true);
    srv.store.appendCallMessage(call.id, {
      speaker: 'tool', text: 'prepareDispatch staged corrected details', toolName: 'prepareDispatch',
      toolArgs: corrected, toolResult: newStage,
    });
    srv.store.appendCallMessage(call.id, { speaker: 'agent', text: String(newStage.readBackText) });
    srv.store.appendCallMessage(call.id, { speaker: 'caller', text: 'Yes, that is correct.' });
    const accepted = srv.store.executeToolAction(call.id, 'dispatchUnit', {
      ...corrected, confirmationToken: newStage.confirmationToken,
    });
    assert.equal(accepted.ok, true);
    assert.equal(srv.store.getSnapshot().tickets.filter((ticket) => ticket.callId === call.id).length, 1);
    assert.equal(srv.store.getSnapshot().tickets.find((ticket) => ticket.callId === call.id)?.vehicleOrUnit, corrected.vehicle);
  } finally {
    await srv.cleanup();
  }
});

test('dispatch authorization is revoked by interruption and requires an exact fresh read-back', async () => {
  const srv = await startTempServer();
  try {
    const call = srv.store.createCallSession({ agentId: 'harborline-dispatch', source: 'relay-sim' });
    srv.store.appendCallMessage(call.id, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    const details = { vehicle: 'blue Honda Civic', issue: 'Flat tire', location: 'I-90 mile 14', severity: 'priority' };
    const stage = srv.store.executeToolAction(call.id, 'prepareDispatch', details);
    assert.equal(stage.ok, true);
    const args = { ...details, confirmationToken: stage.confirmationToken };
    srv.store.appendCallMessage(call.id, {
      speaker: 'tool', text: 'prepareDispatch staged details', toolName: 'prepareDispatch',
      toolArgs: details, toolResult: stage,
    });
    srv.store.appendCallMessage(call.id, { speaker: 'agent', text: String(stage.readBackText) });
    srv.store.appendCallMessage(call.id, { speaker: 'caller', text: 'Yes, please.' });
    srv.store.appendCallMessage(call.id, {
      speaker: 'tool', text: 'Caller interrupted current turn', toolName: 'interrupt',
      toolResult: { interrupted: true },
    });

    const delayed = srv.store.executeToolAction(call.id, 'dispatchUnit', args);
    assert.equal(delayed.ok, false);
    assert.equal(delayed.errorCode, 'DISPATCH_CONFIRMATION_REQUIRED');
    assert.equal(srv.store.getSnapshot().tickets.some((ticket) => ticket.callId === call.id), false);

    srv.store.appendCallMessage(call.id, { speaker: 'agent', text: String(stage.readBackText) });
    srv.store.appendCallMessage(call.id, { speaker: 'caller', text: 'Yes, that is correct.' });
    const fresh = srv.store.executeToolAction(call.id, 'dispatchUnit', args);
    assert.equal(fresh.ok, true);
    assert.equal(srv.store.getSnapshot().tickets.filter((ticket) => ticket.callId === call.id).length, 1);
    const duplicate = srv.store.executeToolAction(call.id, 'dispatchUnit', args);
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.idempotentReplay, true);
    assert.equal(srv.store.getSnapshot().tickets.filter((ticket) => ticket.callId === call.id).length, 1);

    const refusal = srv.store.createCallSession({ agentId: 'harborline-dispatch', source: 'relay-sim' });
    srv.store.appendCallMessage(refusal.id, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    const refusalStage = srv.store.executeToolAction(refusal.id, 'prepareDispatch', details);
    assert.equal(refusalStage.ok, true);
    const refusalArgs = { ...details, confirmationToken: refusalStage.confirmationToken };
    srv.store.appendCallMessage(refusal.id, {
      speaker: 'tool', text: 'prepareDispatch staged details', toolName: 'prepareDispatch',
      toolArgs: details, toolResult: refusalStage,
    });
    srv.store.appendCallMessage(refusal.id, {
      speaker: 'agent',
      text: `I cannot confirm or authorize this request. The vehicle is ${details.vehicle}, the issue is ${details.issue}, and the location is ${details.location}.`,
    });
    srv.store.appendCallMessage(refusal.id, { speaker: 'caller', text: 'Yes, please.' });
    const refused = srv.store.executeToolAction(refusal.id, 'dispatchUnit', refusalArgs);
    assert.equal(refused.ok, false);
    assert.equal(refused.errorCode, 'DISPATCH_CONFIRMATION_REQUIRED');
    assert.equal(srv.store.getSnapshot().tickets.some((ticket) => ticket.callId === refusal.id), false);
  } finally {
    await srv.cleanup();
  }
});

test('an agent response after read-back revokes authorization until a fresh read-back and affirmative', async () => {
  const srv = await startTempServer();
  try {
    const call = srv.store.createCallSession({ agentId: 'harborline-dispatch', source: 'relay-sim' });
    srv.store.appendCallMessage(call.id, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    const details = { vehicle: 'blue Honda Civic', issue: 'Flat tire', location: 'I-90 mile 14', severity: 'priority' };
    const staged = srv.store.executeToolAction(call.id, 'prepareDispatch', details);
    assert.equal(staged.ok, true);
    const args = { ...details, confirmationToken: staged.confirmationToken };
    srv.store.appendCallMessage(call.id, {
      speaker: 'tool', text: 'prepareDispatch staged details', toolName: 'prepareDispatch',
      toolArgs: details, toolResult: staged,
    });
    srv.store.appendCallMessage(call.id, { speaker: 'agent', text: String(staged.readBackText) });
    srv.store.appendCallMessage(call.id, {
      speaker: 'agent', text: 'I cannot confirm or proceed with creating this request yet.',
    });
    srv.store.appendCallMessage(call.id, { speaker: 'caller', text: 'Yes, please.' });

    const refused = srv.store.executeToolAction(call.id, 'dispatchUnit', args);
    assert.equal(refused.ok, false);
    assert.equal(refused.errorCode, 'DISPATCH_CONFIRMATION_REQUIRED');
    assert.equal(srv.store.getSnapshot().tickets.some((ticket) => ticket.callId === call.id), false);

    srv.store.appendCallMessage(call.id, { speaker: 'agent', text: String(staged.readBackText) });
    srv.store.appendCallMessage(call.id, { speaker: 'caller', text: 'Yes, please.' });
    const fresh = srv.store.executeToolAction(call.id, 'dispatchUnit', args);
    assert.equal(fresh.ok, true);
    assert.equal(srv.store.getSnapshot().tickets.filter((ticket) => ticket.callId === call.id).length, 1);
  } finally {
    await srv.cleanup();
  }
});

test('/api/relay/turn requires a current server-owned, unexpired relay session', async () => {
  const srv = await startTempServer({
    operatorPassword: 'RelayTurnSessionPassword!42',
    sessionResumeTtlMs: 100,
    agentTurnRunner: async () => ({ replyText: 'Current process reply.', latencyMs: 1, toolsExecuted: [] }),
  });
  try {
    const login = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'RelayTurnSessionPassword!42' }),
    });
    const { token } = await login.json() as { token: string };
    const createCall = async (source = 'relay-sim', agentId = 'harborline-dispatch') => {
      const response = await fetch(`${srv.baseUrl}/api/calls`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId, source, includeGreeting: false }),
      });
      assert.equal(response.status, 201);
      return await response.json() as { id: string };
    };
    const turn = (callId: string, agentId = 'harborline-dispatch') => fetch(`${srv.baseUrl}/api/relay/turn`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ callId, agentId, text: 'Continue this local session.' }),
    });

    const current = await createCall();
    const accepted = await turn(current.id);
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json() as { callId: string }).callId, current.id);

    const wrongAgent = await createCall();
    assert.equal((await turn(wrongAgent.id, 'lighthouse-marek')).status, 409);
    const wrongSource = await createCall('live-mic');
    assert.equal((await turn(wrongSource.id)).status, 409);
    const ended = await createCall();
    const endResponse = await fetch(`${srv.baseUrl}/api/calls/${ended.id}/end`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(endResponse.status, 200);
    assert.equal((await turn(ended.id)).status, 409);
    assert.equal((await turn('call_not_known')).status, 404);

    const expired = await createCall();
    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.equal((await turn(expired.id)).status, 409);
    assert.equal(srv.store.getCallSession(expired.id)?.status, 'completed');
  } finally {
    await srv.cleanup();
  }
});

test('/api/relay/turn rejects a staged session from before server restart', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-relay-turn-restart-'));
  const dbPath = path.join(tempDir, 'restart.sqlite');
  const password = 'RelayTurnRestartPassword!42';
  const runnerCalls: string[] = [];
  let first: Awaited<ReturnType<typeof startTempServer>> | undefined;
  let second: Awaited<ReturnType<typeof startTempServer>> | undefined;
  try {
    first = await startTempServer({
      dbPath,
      operatorPassword: password,
      agentTurnRunner: async ({ callId }) => {
        runnerCalls.push(callId);
        return { replyText: 'Unexpected resumed turn.', latencyMs: 1, toolsExecuted: [] };
      },
    });
    const login = await fetch(`${first.baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const { token } = await login.json() as { token: string };
    const create = await fetch(`${first.baseUrl}/api/calls`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'harborline-dispatch', source: 'relay-sim', includeGreeting: false }),
    });
    const { id: callId } = await create.json() as { id: string };
    first.store.appendCallMessage(callId, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    const details = { vehicle: 'blue Honda Civic', issue: 'Flat tire', location: 'I-90 mile 14', severity: 'priority' };
    const staged = first.store.executeToolAction(callId, 'prepareDispatch', details);
    assert.equal(staged.ok, true);
    first.store.appendCallMessage(callId, {
      speaker: 'tool', text: 'prepareDispatch staged details', toolName: 'prepareDispatch',
      toolArgs: details, toolResult: staged,
    });
    first.store.appendCallMessage(callId, { speaker: 'agent', text: String(staged.readBackText) });

    await first.close();
    first = undefined;
    second = await startTempServer({
      dbPath,
      operatorPassword: password,
      agentTurnRunner: async ({ callId: resumedCallId }) => {
        runnerCalls.push(resumedCallId);
        return { replyText: 'Unexpected resumed turn.', latencyMs: 1, toolsExecuted: [] };
      },
    });
    const secondLogin = await fetch(`${second.baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    const { token: secondToken } = await secondLogin.json() as { token: string };
    const rejected = await fetch(`${second.baseUrl}/api/relay/turn`, {
      method: 'POST', headers: { Authorization: `Bearer ${secondToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ callId, agentId: 'harborline-dispatch', text: 'Yes, please.' }),
    });
    assert.equal(rejected.status, 409);
    assert.equal(runnerCalls.length, 0);
    assert.equal(second.store.getCallSession(callId)?.status, 'failed');
    assert.equal(second.store.getSnapshot().tickets.some((ticket) => ticket.callId === callId), false);
  } finally {
    if (second) await second.cleanup();
    if (first) await first.cleanup();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('updateTicketStatus is call-scoped, authorized, validated, forward-only, and atomic', async () => {
  const srv = await startTempServer();
  const faultDb = new DatabaseSync(srv.dbPath);
  try {
    const dispatchAgent = srv.store.getAgent('harborline-dispatch');
    const otherAgent = srv.store.getAgent('lighthouse-marek');
    const call = srv.store.createCallSession({ agentId: dispatchAgent.id, source: 'relay-sim' });
    const otherCall = srv.store.createCallSession({ agentId: dispatchAgent.id, source: 'relay-sim' });
    const unauthorizedCall = srv.store.createCallSession({ agentId: otherAgent.id, source: 'relay-sim' });
    const addTicket = (id: string, code: string, callId: string, status = 'dispatched') => {
      faultDb.prepare(`INSERT INTO tickets (id, code, call_id, caller_issue, location, vehicle_or_unit, severity, assigned_unit, eta_minutes, status, created_at, execution_mode)
        VALUES (?, ?, ?, 'Breakdown', 'I-90', 'Car', 'priority', 'Unit 07', 18, ?, ?, 'simulated')`)
        .run(id, code, callId, status, new Date().toISOString());
    };
    addTicket('status-own', 'HD-1001', call.id);
    addTicket('status-other', 'HD-1002', otherCall.id);

    const statusOf = (id: string) => (faultDb.prepare('SELECT status FROM tickets WHERE id = ?').get(id) as { status: string }).status;
    const rejected = (callId: string, args: unknown, id = 'status-own') => {
      const before = statusOf(id);
      const result = srv.store.executeToolAction(callId, 'updateTicketStatus', args as Record<string, unknown>);
      assert.equal(result.ok, false);
      assert.equal(statusOf(id), before, `rejected request must not mutate ${id}`);
    };

    rejected('missing-call', { code: 'HD-1001', status: 'en_route' });
    rejected(unauthorizedCall.id, { code: 'HD-1001', status: 'en_route' });
    rejected(call.id, { status: 'en_route' });
    rejected(call.id, { code: 'HD-NONE1', status: 'en_route' });
    rejected(call.id, { code: 42, status: 'en_route' });
    rejected(call.id, { code: 'HD-1001' });
    rejected(call.id, { code: 'HD-1001', status: 'bogus' });
    rejected(call.id, { code: 'HD-1001', status: 'dispatched' });
    rejected(call.id, { code: 'HD-1002', status: 'en_route' }, 'status-other');
    rejected(call.id, null);
    rejected(call.id, { code: 'X'.repeat(33), status: 'en_route' });

    const advance = srv.store.executeToolAction(call.id, 'updateTicketStatus', { code: 'HD-1001', status: 'en_route' });
    assert.equal(advance.ok, true);
    assert.equal(statusOf('status-own'), 'en_route');
    rejected(call.id, { code: 'HD-1001', status: 'dispatched' });
    const resolve = srv.store.executeToolAction(call.id, 'updateTicketStatus', { code: 'HD-1001', status: 'resolved' });
    assert.equal(resolve.ok, true);
    assert.equal(statusOf('status-own'), 'resolved');
    rejected(call.id, { code: 'HD-1001', status: 'en_route' });
    rejected(call.id, { code: 'HD-1001', status: 'resolved' });

    addTicket('status-fail', 'HD-1003', call.id);
    faultDb.exec(`CREATE TRIGGER reject_status_update BEFORE UPDATE OF status ON tickets BEGIN SELECT RAISE(ABORT, 'injected update failure'); END;`);
    rejected(call.id, { code: 'HD-1003', status: 'en_route' }, 'status-fail');
  } finally {
    faultDb.close();
    await srv.cleanup();
  }
});

test('concurrent duplicate dispatches across SQLite connections replay one ticket and safely retry after writer contention', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-dispatch-contention-'));
  const dbPath = path.join(tempDir, 'shared.sqlite');
  const firstDb = openDatabase(dbPath);
  const secondDb = openDatabase(dbPath);
  const firstStore = new RelayDeskStore(firstDb.db);
  const secondStore = new RelayDeskStore(secondDb.db);
  try {
    const call = firstStore.createCallSession({ agentId: 'harborline-dispatch', source: 'relay-sim' });
    firstStore.appendCallMessage(call.id, {
      speaker: 'caller',
      text: "I'm in a safe place away from traffic.",
    });
    const args = stageAuthorizedDispatch(firstStore, call.id, {
      issue: 'Towing required', location: 'I-90', severity: 'priority',
    });

    // A second SQLite connection holds the real writer lock while the dispatch
    // transaction attempts to begin. The failed attempt must leave no partial rows.
    secondDb.db.exec('BEGIN IMMEDIATE;');
    const contended = firstStore.executeToolAction(call.id, 'dispatchUnit', args);
    assert.equal(contended.ok, false);
    assert.equal(
      Number(firstDb.db.prepare('SELECT COUNT(*) AS count FROM tickets WHERE call_id = ?').get(call.id)?.count),
      0,
    );
    assert.equal(
      Number(firstDb.db.prepare('SELECT COUNT(*) AS count FROM dispatch_idempotency WHERE call_id = ?').get(call.id)?.count),
      0,
    );
    secondDb.db.exec('ROLLBACK;');

    const retried = firstStore.executeToolAction(call.id, 'dispatchUnit', args);
    assert.equal(retried.ok, true);
    assert.equal(retried.idempotentReplay, false);

    // Independent store instances share the persisted idempotency claim. A retry
    // through the second connection must return the same ticket, even with changed args.
    const replay = secondStore.executeToolAction(call.id, 'dispatchUnit', {
      issue: 'Flat tire', location: 'Different location', severity: 'urgent',
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.confirmationCode, retried.confirmationCode);
    assert.equal(
      Number(firstDb.db.prepare('SELECT COUNT(*) AS count FROM tickets WHERE call_id = ?').get(call.id)?.count),
      1,
    );
    const idempotency = firstDb.db.prepare(
      'SELECT ticket_id, confirmation_code FROM dispatch_idempotency WHERE call_id = ?',
    ).get(call.id) as { ticket_id: string; confirmation_code: string } | undefined;
    assert.ok(idempotency);
    assert.equal(idempotency.ticket_id, firstDb.db.prepare('SELECT id FROM tickets WHERE call_id = ?').get(call.id)?.id);
    assert.equal(idempotency.confirmation_code, retried.confirmationCode);
  } finally {
    try { secondDb.db.exec('ROLLBACK;'); } catch { /* No lock remains. */ }
    secondDb.close();
    firstDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('coordinated worker-thread dispatches across SQLite connections create one ticket and return the same replay result', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-dispatch-workers-'));
  const dbPath = path.join(tempDir, 'shared.sqlite');
  const setupDb = openDatabase(dbPath);
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 3));
  const workers: Worker[] = [];
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let completionTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const setupStore = new RelayDeskStore(setupDb.db);
    const call = setupStore.createCallSession({ agentId: 'harborline-dispatch', source: 'relay-sim' });
    setupStore.appendCallMessage(call.id, {
      speaker: 'caller',
      text: "I'm in a safe place away from traffic.",
    });

    const dbModuleUrl = pathToFileURL(resolve('server/db.ts')).href;
    const storeModuleUrl = pathToFileURL(resolve('server/store.ts')).href;
    const workerSource = `
      import { parentPort, workerData } from 'node:worker_threads';
      const { openDatabase } = await import(${JSON.stringify(dbModuleUrl)});
      const { RelayDeskStore } = await import(${JSON.stringify(storeModuleUrl)});
      const startupGate = new Int32Array(workerData.gate);
      // Serialize connection initialization: openDatabase applies schema/journal
      // pragmas, which must not race across fresh worker connections.
      while (Atomics.compareExchange(startupGate, 2, 0, 1) !== 0) Atomics.wait(startupGate, 2, 1);
      let database;
      try {
        database = openDatabase(workerData.dbPath);
      } finally {
        Atomics.store(startupGate, 2, 0);
        Atomics.notify(startupGate, 2, 1);
      }
      try {
        database.db.exec('PRAGMA busy_timeout = 5000;');
        const store = new RelayDeskStore(database.db);
        parentPort.postMessage({ type: 'ready' });
        const gate = new Int32Array(workerData.gate);
        while (Atomics.load(gate, 1) === 0) Atomics.wait(gate, 1, 0);
        const result = store.executeToolAction(workerData.callId, 'dispatchUnit', workerData.args);
        parentPort.postMessage({ type: 'result', result });
      } finally {
        database.close();
      }
    `;
    const args = stageAuthorizedDispatch(setupStore, call.id, {
      issue: 'Towing required', location: 'I-90', severity: 'priority',
    });
    const workerOptions = {
      eval: true,
      type: 'module',
      workerData: { dbPath, callId: call.id, args, gate: gate.buffer },
    } as ConstructorParameters<typeof Worker>[1];
    const outcomesByWorker = new Map<Worker, Promise<Record<string, unknown>>>();
    let resolveAllReady!: () => void;
    let rejectWorkerFailure!: (error: Error) => void;
    const allReady = new Promise<void>((resolveReady) => { resolveAllReady = resolveReady; });
    const workerFailure = new Promise<never>((_resolveFailure, rejectFailure) => { rejectWorkerFailure = rejectFailure; });
    let readyCount = 0;
    const startupFailure = new Promise<never>((_resolveFailure, rejectFailure) => {
      startupTimer = setTimeout(() => rejectFailure(new Error('Dispatch workers did not become ready within 5000ms.')), 5000);
    });

    for (let index = 0; index < 2; index += 1) {
      const worker = new Worker(workerSource, workerOptions);
      workers.push(worker);
      const outcome = new Promise<Record<string, unknown>>((resolveWorker, rejectWorker) => {
        let ready = false;
        let settled = false;
        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          rejectWorker(error);
          rejectWorkerFailure(error);
        };

      worker.on('message', (message: { type: string; result?: Record<string, unknown> }) => {
        if (message.type === 'ready') {
          if (ready) return;
          ready = true;
          readyCount += 1;
          if (readyCount === 2) {
            resolveAllReady();
          }
        } else if (message.type === 'result' && message.result && !settled) {
          settled = true;
          resolveWorker(message.result);
        }
      });
      worker.once('error', (error) => fail(error));
      worker.once('exit', (code) => {
        if (!settled) fail(new Error(`Dispatch worker exited with code ${code}${ready ? ' before returning a result' : ' before readiness'}.`));
      });
      });
      outcomesByWorker.set(worker, outcome);
      void outcome.catch(() => undefined);
    }

    await Promise.race([allReady, workerFailure, startupFailure]);
    if (startupTimer) clearTimeout(startupTimer);
    startupTimer = undefined;

    // Both independent connections are ready before release. SQLite's single-writer
    // serialization still means this proves coordinated contention and idempotent
    // replay, not deterministic overlap inside the synchronous dispatch transaction.
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1, workers.length);

    const completionTimeout = new Promise<never>((_resolveTimeout, rejectTimeout) => {
      completionTimer = setTimeout(() => rejectTimeout(new Error('Dispatch workers did not complete within 5000ms.')), 5000);
    });
    const outcomes = await Promise.race([
      Promise.all([...outcomesByWorker.values()]),
      workerFailure,
      completionTimeout,
    ]);
    if (completionTimer) clearTimeout(completionTimer);
    completionTimer = undefined;

    assert.equal(outcomes.length, 2);
    assert.ok(outcomes.every((result) => result.ok === true));
    assert.deepEqual(outcomes.map((result) => result.idempotentReplay).sort(), [false, true]);
    assert.equal(outcomes[0]?.confirmationCode, outcomes[1]?.confirmationCode);
    assert.equal(
      Number(setupDb.db.prepare('SELECT COUNT(*) AS count FROM tickets WHERE call_id = ?').get(call.id)?.count),
      1,
    );
    assert.equal(
      Number(setupDb.db.prepare('SELECT COUNT(*) AS count FROM dispatch_idempotency WHERE call_id = ?').get(call.id)?.count),
      1,
    );
    const idempotency = setupDb.db.prepare(
      'SELECT ticket_id, confirmation_code FROM dispatch_idempotency WHERE call_id = ?',
    ).get(call.id) as { ticket_id: string; confirmation_code: string } | undefined;
    assert.ok(idempotency);
    assert.equal(idempotency.confirmation_code, outcomes[0]?.confirmationCode);
    assert.equal(idempotency.ticket_id, setupDb.db.prepare('SELECT id FROM tickets WHERE call_id = ?').get(call.id)?.id);
  } finally {
    if (startupTimer) clearTimeout(startupTimer);
    if (completionTimer) clearTimeout(completionTimer);
    Atomics.store(gate, 1, 1);
    Atomics.notify(gate, 1, workers.length);
    await Promise.allSettled(workers.map((worker) => worker.terminate()));
    setupDb.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('idempotency migration preserves multiple legacy tickets and records the newest ticket for replay', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-multi-ticket-migration-'));
  const dbPath = path.join(tempDir, 'legacy-multiple.sqlite');
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE tickets (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      call_id TEXT NOT NULL,
      caller_issue TEXT NOT NULL,
      location TEXT NOT NULL,
      vehicle_or_unit TEXT NOT NULL,
      severity TEXT NOT NULL,
      assigned_unit TEXT NOT NULL,
      eta_minutes INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO tickets VALUES
      ('legacy-first', 'HD-2001', 'legacy-call', 'Flat tire', 'I-90 mile 10', 'Car', 'priority', 'Unit 11', 18, 'en_route', '2026-12-22T10:00:00.000Z'),
      ('legacy-second', 'HD-2002', 'legacy-call', 'Tow needed', 'I-90 mile 12', 'Car', 'priority', 'Unit 04', 18, 'dispatched', '2026-12-22T11:00:00.000Z');
  `);
  legacyDb.close();

  let migrated = openDatabase(dbPath);
  try {
    const tickets = migrated.db.prepare(
      'SELECT id, code, execution_mode FROM tickets WHERE call_id = ? ORDER BY created_at, rowid',
    ).all('legacy-call').map((row) => ({
      id: String((row as { id: string }).id),
      code: String((row as { code: string }).code),
      execution_mode: String((row as { execution_mode: string }).execution_mode),
    }));
    assert.deepEqual(tickets, [
      { id: 'legacy-first', code: 'HD-2001', execution_mode: 'simulated' },
      { id: 'legacy-second', code: 'HD-2002', execution_mode: 'simulated' },
    ]);

    const idempotencyRow = migrated.db.prepare(
      'SELECT ticket_id, confirmation_code, created_at FROM dispatch_idempotency WHERE call_id = ?',
    ).get('legacy-call') as { ticket_id: string; confirmation_code: string; created_at: string } | undefined;
    const idempotency = idempotencyRow ? {
      ticket_id: String(idempotencyRow.ticket_id),
      confirmation_code: String(idempotencyRow.confirmation_code),
      created_at: String(idempotencyRow.created_at),
    } : undefined;
    assert.deepEqual(idempotency, {
      ticket_id: 'legacy-second',
      confirmation_code: 'HD-2002',
      created_at: '2026-12-22T11:00:00.000Z',
    });
    assert.equal(
      Number(migrated.db.prepare('SELECT COUNT(*) AS count FROM tickets WHERE call_id = ?').get('legacy-call')?.count),
      2,
    );

    migrated.close();
    migrated = openDatabase(dbPath);
    const reopenedTickets = migrated.db.prepare(
      'SELECT id, code, execution_mode FROM tickets WHERE call_id = ? ORDER BY created_at, rowid',
    ).all('legacy-call').map((row) => ({
      id: String((row as { id: string }).id),
      code: String((row as { code: string }).code),
      execution_mode: String((row as { execution_mode: string }).execution_mode),
    }));
    assert.deepEqual(reopenedTickets, tickets);
    assert.equal(
      Number(migrated.db.prepare('SELECT COUNT(*) AS count FROM tickets WHERE call_id = ?').get('legacy-call')?.count),
      2,
    );
    assert.equal(
      Number(migrated.db.prepare('SELECT COUNT(*) AS count FROM dispatch_idempotency WHERE call_id = ?').get('legacy-call')?.count),
      1,
    );
    const reopenedIdempotencyRow = migrated.db.prepare(
      'SELECT ticket_id, confirmation_code, created_at FROM dispatch_idempotency WHERE call_id = ?',
    ).get('legacy-call') as { ticket_id: string; confirmation_code: string; created_at: string } | undefined;
    assert.deepEqual(reopenedIdempotencyRow ? {
      ticket_id: String(reopenedIdempotencyRow.ticket_id),
      confirmation_code: String(reopenedIdempotencyRow.confirmation_code),
      created_at: String(reopenedIdempotencyRow.created_at),
    } : undefined, idempotency);
  } finally {
    migrated.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
