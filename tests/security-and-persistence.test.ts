import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { createRelayDeskServer, type RelayDeskServerOptions } from '../server/app.ts';
import { computeTwilioSignature } from '../server/security.ts';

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
  const srv = await startTempServer({ twilioPhoneNumber: '+14155550101' });
  try {
    // Public health check exposes readiness booleans only — no phone numbers or transcripts
    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as Record<string, unknown>;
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

    // Weak setup password rejected
    const weakRes = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'short' }),
    });
    assert.equal(weakRes.status, 400);

    // Valid first-run setup succeeds and issues token
    const setupRes = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'StrongOperatorPassword!42' }),
    });
    assert.equal(setupRes.status, 201);
    const setupBody = (await setupRes.json()) as { token: string };
    assert.ok(setupBody.token.length > 20);

    // Setup is permanently locked afterward
    const repeatSetup = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'AnotherPassword!42' }),
    });
    assert.equal(repeatSetup.status, 409);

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

  try {
    // Boot #1
    const first = await createRelayDeskServer({
      dbPath,
      mountViteDev: false,
      nodeEnv: 'test',
    });
    await new Promise<void>((resolve) => first.server.listen(0, '127.0.0.1', () => resolve()));
    const addr1 = first.server.address();
    assert.ok(addr1 && typeof addr1 === 'object');
    const url1 = `http://127.0.0.1:${addr1.port}`;

    // Setup password, create custom agent, call, messages, and all tool records
    const setupRes = await fetch(`${url1}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'PersistentPassword!2026' }),
    });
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
    });
    await new Promise<void>((resolve) => second.server.listen(0, '127.0.0.1', () => resolve()));
    const addr2 = second.server.address();
    assert.ok(addr2 && typeof addr2 === 'object');
    const url2 = `http://127.0.0.1:${addr2.port}`;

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
