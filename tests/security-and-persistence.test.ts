import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createRelayDeskServer, type RelayDeskServerOptions } from '../server/app.ts';
import { computeTwilioSignature } from '../server/security.ts';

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

    const call = first.store.createCallSession({
      agentId: createdAgent.id,
      source: 'relay-sim',
    });
    first.store.appendCallMessage(call.id, { speaker: 'caller', text: 'Flat tire on I-90.' });
    first.store.executeToolAction(call.id, 'dispatchUnit', {
      location: 'I-90 Mile 14',
      issue: 'Flat tire',
      severity: 'urgent',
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

    // Verify all entities survived restart
    const stateRes = await fetch(`${url2}/api/state`, {
      headers: { Authorization: `Bearer ${token2}` },
    });
    const state = (await stateRes.json()) as {
      agents: Array<{ id: string; name: string }>;
      calls: Array<{ id: string; messages: Array<{ text: string }> }>;
      tickets: Array<{ location: string }>;
      reservations: Array<{ guestName: string }>;
      lighthouseLogs: Array<{ title: string }>;
      lighthouseState: { foghornActive: boolean };
    };

    assert.ok(state.agents.some((a) => a.id === createdAgent.id && a.name === 'Ferry Control'));
    assert.ok(state.calls.some((c) => c.id === call.id && c.messages.some((m) => m.text === 'Flat tire on I-90.')));
    assert.equal(state.tickets[0]?.location, 'I-90 Mile 14');
    assert.equal(state.reservations[0]?.guestName, 'Elena Vance');
    assert.ok(state.lighthouseLogs.some((l) => l.title === 'Bell off shoal'));
    assert.equal(state.lighthouseState.foghornActive, true);

    await second.close();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
