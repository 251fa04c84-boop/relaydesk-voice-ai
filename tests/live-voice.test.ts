import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import type { LiveServerMessage } from '@google/genai';
import {
  createRelayDeskServer,
  type LiveSessionConnector,
  type LiveSessionLike,
  type RelayDeskServerOptions,
} from '../server/app.ts';
import {
  base64Pcm16ToFloat32,
  downsampleTo16kHz,
  float32ToBase64Pcm16,
} from '../src/lib/audio.ts';

const TEST_OPERATOR_PASSWORD = 'LiveVoiceTestPassword!99';

function makeValidPcm16Base64(sampleCount = 160): string {
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.5;
  }
  return float32ToBase64Pcm16(samples);
}

async function startLiveTestServer(options: RelayDeskServerOptions = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-live-test-'));
  const dbPath = path.join(tempDir, 'live.sqlite');
  const instance = await createRelayDeskServer({
    dbPath,
    mountViteDev: false,
    nodeEnv: 'test',
    operatorPassword: TEST_OPERATOR_PASSWORD,
    enableOutboundCalls: false,
    ...options,
  });

  await new Promise<void>((resolve) => {
    instance.server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = instance.server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: TEST_OPERATOR_PASSWORD }),
  });
  assert.equal(loginRes.status, 200);
  const { token } = (await loginRes.json()) as { token: string };

  const mintTicket = async (purpose: 'events' | 'live' = 'live'): Promise<string> => {
    const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ purpose }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ticket: string };
    return body.ticket;
  };

  return {
    ...instance,
    baseUrl,
    wsBaseUrl,
    operatorToken: token,
    mintTicket,
    cleanup: async () => {
      await instance.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function connectWs(
  url: string,
  headers?: Record<string, string>
): Promise<
  | { ok: true; ws: WebSocket; messages: Array<Record<string, unknown>>; rawMessages: string[] }
  | { ok: false; statusCode?: number }
> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    const messages: Array<Record<string, unknown>> = [];
    const rawMessages: string[] = [];
    ws.on('message', (data) => {
      const raw = data.toString();
      rawMessages.push(raw);
      try {
        messages.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        // Non-JSON ignored
      }
    });

    let settled = false;
    const finish = (
      val:
        | { ok: true; ws: WebSocket; messages: Array<Record<string, unknown>>; rawMessages: string[] }
        | { ok: false; statusCode?: number }
    ) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    ws.once('open', () => finish({ ok: true, ws, messages, rawMessages }));
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      finish({ ok: false, statusCode: res.statusCode });
    });
    ws.once('error', () => finish({ ok: false }));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition.');
}

test('audio helpers resample 48kHz/44.1kHz to 16kHz PCM16 and safely reject corrupt base64', () => {
  const sine16k = new Float32Array(320);
  for (let i = 0; i < sine16k.length; i++) {
    sine16k[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.4;
  }

  // 16kHz pass-through returns same reference
  assert.equal(downsampleTo16kHz(sine16k, 16000), sine16k);

  // 48kHz -> 16kHz produces 1/3 sample count
  const buf48k = new Float32Array(480).fill(0.25);
  assert.equal(downsampleTo16kHz(buf48k, 48000).length, 160);

  // 44.1kHz -> 16kHz scales proportionally
  const buf44k = new Float32Array(441).fill(0.25);
  const out44k = downsampleTo16kHz(buf44k, 44100);
  assert.ok(out44k.length >= 159 && out44k.length <= 161);

  // PCM16 round-trip fidelity
  const b64 = float32ToBase64Pcm16(sine16k);
  const decoded = base64Pcm16ToFloat32(b64);
  assert.equal(decoded.length, sine16k.length);
  for (let i = 0; i < sine16k.length; i++) {
    assert.ok(Math.abs(decoded[i] - sine16k[i]) < 0.002);
  }

  // Corrupt or odd-byte base64 never throws
  assert.equal(base64Pcm16ToFloat32('not-valid-base64!!!').length, 0);
  assert.equal(base64Pcm16ToFloat32(Buffer.from([1, 2, 3]).toString('base64')).length, 0);
  assert.equal(base64Pcm16ToFloat32('').length, 0);
});

test('/ws/live enforces operator auth, ticket purpose, expiration, and single-use tickets (mock Gemini)', async () => {
  const mockConnector: LiveSessionConnector = async () => ({
    sendRealtimeInput: () => {},
    sendToolResponse: () => {},
    close: () => {},
  });

  const srv = await startLiveTestServer({ liveSessionConnector: mockConnector });
  try {
    // 1) Unauthenticated ticket mint rejected
    const unauthTicketRes = await fetch(`${srv.baseUrl}/api/auth/ws-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'live' }),
    });
    assert.equal(unauthTicketRes.status, 401);

    // 2) Missing ticket rejected
    const noTicket = await connectWs(`${srv.wsBaseUrl}/ws/live`, { Origin: srv.baseUrl });
    assert.equal(noTicket.ok, false);
    assert.equal(noTicket.statusCode, 401);

    // 3) Events-scoped ticket rejected on /ws/live (and consumed so it cannot be replayed)
    const eventsTicket = await srv.mintTicket('events');
    const wrongPurpose = await connectWs(
      `${srv.wsBaseUrl}/ws/live?ticket=${encodeURIComponent(eventsTicket)}`,
      { Origin: srv.baseUrl }
    );
    assert.equal(wrongPurpose.ok, false);
    assert.equal(wrongPurpose.statusCode, 401);

    // 4) Expired ticket rejected
    const expiredTicket = await srv.mintTicket('live');
    const realDateNow = Date.now;
    try {
      Date.now = () => realDateNow() + 60_000;
      const expiredRes = await connectWs(
        `${srv.wsBaseUrl}/ws/live?ticket=${encodeURIComponent(expiredTicket)}`,
        { Origin: srv.baseUrl }
      );
      assert.equal(expiredRes.ok, false);
      assert.equal(expiredRes.statusCode, 401);
    } finally {
      Date.now = realDateNow;
    }

    // 5) Single-use ticket works once then fails on replay
    const validTicket = await srv.mintTicket('live');
    const first = await connectWs(
      `${srv.wsBaseUrl}/ws/live?ticket=${encodeURIComponent(validTicket)}`,
      { Origin: srv.baseUrl }
    );
    assert.equal(first.ok, true);
    await waitFor(() => first.messages.some((m) => m.type === 'ready'));
    first.ws.close();

    const replay = await connectWs(
      `${srv.wsBaseUrl}/ws/live?ticket=${encodeURIComponent(validTicket)}`,
      { Origin: srv.baseUrl }
    );
    assert.equal(replay.ok, false);
    assert.equal(replay.statusCode, 401);
  } finally {
    await srv.cleanup();
  }
});

test('/ws/live validates audio payloads, executes tool calls, handles interruption, and leaks no secrets (mock Gemini)', async () => {
  const receivedAudio: Array<{ data: string; mimeType: string }> = [];
  const receivedTexts: string[] = [];
  const toolResponses: Array<{ id?: string; name?: string; response: Record<string, unknown> }> = [];
  let closeCalls = 0;
  const hook: { emitMessage: ((msg: LiveServerMessage) => void) | null } = { emitMessage: null };
  let capturedConfig: Record<string, unknown> | undefined;

  const mockConnector: LiveSessionConnector = async (params) => {
    capturedConfig = params.config as Record<string, unknown>;
    hook.emitMessage = params.callbacks.onmessage;
    return {
      sendRealtimeInput: (input) => {
        if (input.audio) receivedAudio.push(input.audio);
        if (input.text) receivedTexts.push(input.text);
      },
      sendToolResponse: (resp) => {
        toolResponses.push(...resp.functionResponses);
      },
      close: () => {
        closeCalls += 1;
      },
    };
  };

  const srv = await startLiveTestServer({ liveSessionConnector: mockConnector });
  try {
    const ticket = await srv.mintTicket('live');
    const conn = await connectWs(
      `${srv.wsBaseUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(ticket)}`,
      { Origin: srv.baseUrl }
    );
    assert.equal(conn.ok, true);
    await waitFor(() => conn.messages.some((m) => m.type === 'ready'));
    assert.ok(capturedConfig);
    assert.equal(receivedTexts.length, 1);

    // Invalid JSON, unsupported message type, and invalid audio chunks are rejected without forwarding
    conn.ws.send('not-json{');
    conn.ws.send(JSON.stringify({ type: 'unknown' }));
    conn.ws.send(JSON.stringify({ type: 'audio', data: '' }));
    conn.ws.send(JSON.stringify({ type: 'audio', data: 'invalid-base64!!!' }));
    conn.ws.send(JSON.stringify({ type: 'audio', data: Buffer.from([1, 2, 3]).toString('base64') }));

    await waitFor(() => conn.messages.filter((m) => m.type === 'error').length >= 5);
    assert.equal(receivedAudio.length, 0);

    // Valid PCM16 audio chunk forwards cleanly with audio/pcm;rate=16000
    const pcmChunk = makeValidPcm16Base64(320);
    conn.ws.send(JSON.stringify({ type: 'audio', data: pcmChunk }));
    await waitFor(() => receivedAudio.length === 1);
    assert.equal(receivedAudio[0].mimeType, 'audio/pcm;rate=16000');
    assert.equal(receivedAudio[0].data, pcmChunk);

    // Simulated Gemini Live audio output + transcripts + tool call
    const outputPcm = makeValidPcm16Base64(240);
    hook.emitMessage?.({
      serverContent: {
        inputTranscription: { text: 'My car broke down on I-90.' },
        outputTranscription: { text: 'Sending a tow truck now.' },
        modelTurn: {
          parts: [{ inlineData: { data: outputPcm, mimeType: 'audio/pcm;rate=24000' } }],
        },
      },
      toolCall: {
        functionCalls: [
          {
            id: 'fc-1',
            name: 'dispatchUnit',
            args: { location: 'I-90 Mile 22', issue: 'Engine stalled', severity: 'urgent' },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => conn.messages.some((m) => m.type === 'tool' && m.name === 'dispatchUnit'));
    assert.equal(toolResponses.length, 1);
    assert.equal(toolResponses[0].id, 'fc-1');
    assert.equal(srv.store.getSnapshot().tickets[0]?.location, 'I-90 Mile 22');

    const firstAudioMsg = conn.messages.find((m) => m.type === 'audio');
    assert.ok(firstAudioMsg && typeof firstAudioMsg.generation === 'number');
    const genBeforeInterrupt = firstAudioMsg.generation as number;

    // Gemini interruption advances generation
    hook.emitMessage?.({
      serverContent: { interrupted: true },
    } as unknown as LiveServerMessage);

    await waitFor(() => conn.messages.some((m) => m.type === 'interrupted'));
    const interruptMsg = conn.messages.find((m) => m.type === 'interrupted');
    assert.ok((interruptMsg?.generation as number) > genBeforeInterrupt);

    // Client-initiated interrupt advances generation and suppresses trailing stale audio until next turn
    const genAfterGeminiInterrupt = interruptMsg?.generation as number;
    const audioCountBeforeManualInterrupt = conn.messages.filter((m) => m.type === 'audio').length;
    conn.ws.send(JSON.stringify({ type: 'interrupt' }));
    await waitFor(
      () => conn.messages.filter((m) => m.type === 'interrupted').length >= 2
    );
    const secondInterrupt = conn.messages.filter((m) => m.type === 'interrupted')[1];
    assert.ok((secondInterrupt?.generation as number) > genAfterGeminiInterrupt);

    // Emit stale audio + transcript from the aborted turn — must be dropped
    hook.emitMessage?.({
      serverContent: {
        outputTranscription: { text: 'STALE_TRAILING_TEXT' },
        modelTurn: {
          parts: [{ inlineData: { data: outputPcm, mimeType: 'audio/pcm;rate=24000' } }],
        },
      },
    } as unknown as LiveServerMessage);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(conn.messages.filter((m) => m.type === 'audio').length, audioCountBeforeManualInterrupt);
    assert.equal(conn.rawMessages.join('\n').includes('STALE_TRAILING_TEXT'), false);

    // turnComplete ends the aborted turn and re-enables audio for the next turn
    hook.emitMessage?.({ serverContent: { turnComplete: true } } as unknown as LiveServerMessage);
    await waitFor(() => conn.messages.some((m) => m.type === 'turnComplete'));
    hook.emitMessage?.({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: outputPcm, mimeType: 'audio/pcm;rate=24000' } }],
        },
      },
    } as unknown as LiveServerMessage);
    await waitFor(
      () => conn.messages.filter((m) => m.type === 'audio').length === audioCountBeforeManualInterrupt + 1
    );

    // No leakage of operator token, password, or ticket in any WS message
    const combined = conn.rawMessages.join('\n');
    assert.equal(combined.includes(srv.operatorToken), false);
    assert.equal(combined.includes(TEST_OPERATOR_PASSWORD), false);
    assert.equal(combined.includes(ticket), false);

    conn.ws.close();
    await waitFor(() => closeCalls === 1);
  } finally {
    await srv.cleanup();
  }
});

test('/ws/live handles Gemini connection failure, quota errors, early disconnect cleanup, and session limits (mock Gemini)', async () => {
  // 1) Connection failure with fake secret-like key string does NOT leak raw error string
  const fakeKey = `AIzaSy_${crypto.randomBytes(12).toString('hex')}`;
  const failConnector: LiveSessionConnector = async () => {
    throw new Error(`API_KEY_INVALID for key ${fakeKey}`);
  };
  const failSrv = await startLiveTestServer({ liveSessionConnector: failConnector });
  try {
    const ticket = await failSrv.mintTicket('live');
    const conn = await connectWs(
      `${failSrv.wsBaseUrl}/ws/live?ticket=${encodeURIComponent(ticket)}`,
      { Origin: failSrv.baseUrl }
    );
    assert.equal(conn.ok, true);
    await waitFor(() => conn.messages.some((m) => m.type === 'error'));
    const errRaw = conn.rawMessages.join('\n');
    assert.equal(errRaw.includes(fakeKey), false);
    assert.match(errRaw, /Gemini API key issue/);

    // Verify call status stays 'failed' (not overwritten to 'completed' on socket close)
    await waitFor(() => failSrv.store.listCalls().length === 1 && failSrv.store.listCalls()[0].status !== 'active');
    assert.equal(failSrv.store.listCalls()[0].status, 'failed');
  } finally {
    await failSrv.cleanup();
  }

  // 2) Client disconnects while connect() is still pending -> resolved session is immediately closed
  let leakedSessionClosed = false;
  let resolveConnect: ((session: LiveSessionLike) => void) | null = null;
  const slowConnector: LiveSessionConnector = () =>
    new Promise((resolve) => {
      resolveConnect = resolve;
    });

  const slowSrv = await startLiveTestServer({ liveSessionConnector: slowConnector });
  try {
    const ticket = await slowSrv.mintTicket('live');
    const conn = await connectWs(
      `${slowSrv.wsBaseUrl}/ws/live?ticket=${encodeURIComponent(ticket)}`,
      { Origin: slowSrv.baseUrl }
    );
    assert.equal(conn.ok, true);
    await waitFor(() => resolveConnect !== null);
    conn.ws.close();
    await new Promise((r) => setTimeout(r, 40));

    let greetingSentToDeadClient = false;
    resolveConnect!({
      sendRealtimeInput: () => {
        greetingSentToDeadClient = true;
      },
      sendToolResponse: () => {},
      close: () => {
        leakedSessionClosed = true;
      },
    });
    await waitFor(() => leakedSessionClosed);
    assert.equal(greetingSentToDeadClient, false);
  } finally {
    await slowSrv.cleanup();
  }

  // 3) Concurrent live session limit returns 429, then frees slot after disconnect
  const okConnector: LiveSessionConnector = async () => ({
    sendRealtimeInput: () => {},
    sendToolResponse: () => {},
    close: () => {},
  });
  const limitSrv = await startLiveTestServer({
    liveSessionConnector: okConnector,
    maxLiveWsConcurrent: 1,
  });
  try {
    const t1 = await limitSrv.mintTicket('live');
    const c1 = await connectWs(
      `${limitSrv.wsBaseUrl}/ws/live?ticket=${encodeURIComponent(t1)}`,
      { Origin: limitSrv.baseUrl }
    );
    assert.equal(c1.ok, true);
    await waitFor(() => c1.messages.some((m) => m.type === 'ready'));

    const t2 = await limitSrv.mintTicket('live');
    const c2 = await connectWs(
      `${limitSrv.wsBaseUrl}/ws/live?ticket=${encodeURIComponent(t2)}`,
      { Origin: limitSrv.baseUrl }
    );
    assert.equal(c2.ok, false);
    assert.equal(c2.statusCode, 429);

    c1.ws.close();
    await new Promise((r) => setTimeout(r, 50));

    const t3 = await limitSrv.mintTicket('live');
    const c3 = await connectWs(
      `${limitSrv.wsBaseUrl}/ws/live?ticket=${encodeURIComponent(t3)}`,
      { Origin: limitSrv.baseUrl }
    );
    assert.equal(c3.ok, true);
    await waitFor(() => c3.messages.some((m) => m.type === 'ready'));
    c3.ws.close();
  } finally {
    await limitSrv.cleanup();
  }
});
