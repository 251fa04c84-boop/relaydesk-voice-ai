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
    tempDir,
    dbPath,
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
    const firstClosed = new Promise<void>((resolve) => first.ws.once('close', () => resolve()));
    first.ws.close();
    await firstClosed;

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
    assert.match(String(capturedConfig.systemInstruction), /deterministic demo only/i);
    assert.match(String(capturedConfig.systemInstruction), /Never claim or imply that a real crew was assigned/i);
    const tools = capturedConfig.tools as Array<{
      functionDeclarations: Array<{
        name: string;
        description: string;
        parameters: { required?: string[] };
      }>;
    }>;
    const dispatchDeclaration = tools.flatMap((tool) => tool.functionDeclarations)
      .find((declaration) => declaration.name === 'dispatchUnit');
    assert.ok(dispatchDeclaration);
    assert.match(dispatchDeclaration.description, /simulated local demo dispatch record/i);
    assert.deepEqual(dispatchDeclaration.parameters.required, ['location', 'issue', 'vehicle', 'severity', 'confirmationToken']);
    const statusDeclaration = tools.flatMap((tool) => tool.functionDeclarations)
      .find((declaration) => declaration.name === 'updateTicketStatus');
    assert.ok(statusDeclaration);
    assert.match(statusDeclaration.description, /only a simulated local demo record/i);
    assert.match(statusDeclaration.description, /does not contact a real driver or crew/i);
    assert.match(statusDeclaration.description, /does not change any real dispatch status/i);
    const dispatchAgent = srv.store.getAgent('harborline-dispatch');
    assert.match(dispatchAgent.starterPrompts[2] ?? '', /simulated demo record/i);
    assert.doesNotMatch(dispatchAgent.starterPrompts[2] ?? '', /driver/i);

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

    // Simulated caller facts stage a read-back, but do not create a ticket.
    const outputPcm = makeValidPcm16Base64(240);
    hook.emitMessage?.({
      serverContent: {
        inputTranscription: { text: "I'm in a safe place away from traffic. My blue Honda Civic has a flat tire on I-90 mile 14." },
        modelTurn: {
          parts: [{ inlineData: { data: outputPcm, mimeType: 'audio/pcm;rate=24000' } }],
        },
      },
      toolCall: {
        functionCalls: [
          {
            id: 'fc-1',
            name: 'prepareDispatch',
            args: { location: 'I-90 mile 14', issue: 'Flat tire', vehicle: 'blue Honda Civic', severity: 'priority' },
          },
        ],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => conn.messages.some((m) => m.type === 'tool' && m.name === 'prepareDispatch'));
    assert.equal(toolResponses.length, 1);
    assert.equal(toolResponses[0].id, 'fc-1');
    assert.equal(srv.store.getSnapshot().tickets.length, 0);
    const prepared = conn.messages.find((m) => m.type === 'tool' && m.name === 'prepareDispatch')?.result as Record<string, unknown>;
    assert.match(String(prepared.readBackText), /blue Honda Civic/);

    hook.emitMessage?.({
      serverContent: { outputTranscription: { text: String(prepared.readBackText) }, turnComplete: true },
    } as unknown as LiveServerMessage);
    await waitFor(() => conn.messages.some((m) => m.type === 'turnComplete'));

    hook.emitMessage?.({
      serverContent: { inputTranscription: { text: 'Yes, please.' } },
      toolCall: { functionCalls: [{
        id: 'fc-2', name: 'dispatchUnit',
        args: {
          location: 'I-90 mile 14', issue: 'Flat tire', vehicle: 'blue Honda Civic',
          severity: 'priority', confirmationToken: prepared.confirmationToken,
        },
      }] },
    } as unknown as LiveServerMessage);
    await waitFor(() => conn.messages.some((m) => m.type === 'tool' && m.name === 'dispatchUnit'));
    assert.equal(toolResponses.length, 2);
    assert.equal(srv.store.getSnapshot().tickets[0]?.location, 'I-90 mile 14');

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
    await waitFor(() => closeCalls === 3, 1000);
  } finally {
    await srv.cleanup();
  }
});

test('/ws/live persists newer unsafe caller transcription before executing a dispatch tool call', async () => {
  const hook: { emitMessage: ((message: LiveServerMessage) => void) | null } = { emitMessage: null };
  const mockConnector: LiveSessionConnector = async (params) => {
    hook.emitMessage = params.callbacks.onmessage;
    return {
      sendRealtimeInput: () => {},
      sendToolResponse: () => {},
      close: () => {},
    };
  };

  const srv = await startLiveTestServer({ liveSessionConnector: mockConnector });
  try {
    const ticket = await srv.mintTicket('live');
    const conn = await connectWs(
      `${srv.wsBaseUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(ticket)}`,
      { Origin: srv.baseUrl },
    );
    assert.equal(conn.ok, true);
    await waitFor(() => conn.messages.some((message) => message.type === 'ready'));
    const callId = conn.messages.find((message) => message.type === 'session')?.callId;
    assert.equal(typeof callId, 'string');
    assert.ok(hook.emitMessage);

    hook.emitMessage?.({
      serverContent: {
        inputTranscription: { text: "I'm in a safe place away from traffic." },
        turnComplete: true,
      },
    } as unknown as LiveServerMessage);
    await waitFor(() => srv.store.getCallSession(String(callId))?.messages.some(
      (message) => message.speaker === 'caller' && message.text.includes("I'm in a safe place"),
    ) === true);

    hook.emitMessage?.({
      serverContent: {
        inputTranscription: { text: "I'm now in the roadway and not safe." },
      },
      toolCall: {
        functionCalls: [{
          id: 'unsafe-dispatch-call',
          name: 'dispatchUnit',
          args: { issue: 'Towing required', location: 'I-90', severity: 'priority' },
        }],
      },
    } as unknown as LiveServerMessage);

    await waitFor(() => conn.messages.some(
      (message) => message.type === 'tool' && message.name === 'dispatchUnit',
    ));
    const toolMessage = conn.messages.find(
      (message) => message.type === 'tool' && message.name === 'dispatchUnit',
    );
    const result = toolMessage?.result as Record<string, unknown> | undefined;
    assert.equal(result?.ok, false);
    assert.equal(result?.errorCode, 'CALLER_UNSAFE');
    const call = srv.store.getCallSession(String(callId));
    assert.ok(call?.messages.some(
      (message) => message.speaker === 'caller' && message.text.includes("I'm now in the roadway and not safe."),
    ));
    assert.equal(srv.store.getSnapshot().tickets.some((dispatch) => dispatch.callId === callId), false);
    conn.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test('/ws/live invalidates delayed tool calls from an interrupted upstream and accepts the replacement turn', async () => {
  const callbacks: Array<(message: LiveServerMessage) => void> = [];
  const mockConnector: LiveSessionConnector = async (params) => {
    callbacks.push(params.callbacks.onmessage);
    return {
      sendRealtimeInput: () => {},
      sendToolResponse: () => {},
      close: () => {},
    };
  };
  const srv = await startLiveTestServer({ liveSessionConnector: mockConnector });
  const ticketEvents: unknown[] = [];
  const unsubscribe = srv.store.subscribeEvents((event) => {
    if (event.type === 'ticket:upserted') ticketEvents.push(event);
  });
  try {
    const ticket = await srv.mintTicket('live');
    const connection = await connectWs(
      `${srv.wsBaseUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(ticket)}`,
      { Origin: srv.baseUrl },
    );
    assert.equal(connection.ok, true);
    if (!connection.ok) return;
    await waitFor(() => callbacks.length === 1 && connection.messages.some((message) => message.type === 'ready'));
    const callId = String(connection.messages.find((message) => message.type === 'session')?.callId);

    // Hold the first model turn at its delayed tool-call callback, then interrupt it.
    connection.ws.send(JSON.stringify({ type: 'interrupt' }));
    await waitFor(() => callbacks.length === 2 && connection.messages.some((message) => message.type === 'ready'));
    callbacks[0]?.({
      serverContent: { inputTranscription: { text: "I'm in a safe place away from traffic." } },
      toolCall: { functionCalls: [{
        id: 'stale-dispatch',
        name: 'dispatchUnit',
        args: { issue: 'Towing required', location: 'I-90 mile 14', severity: 'priority' },
      }] },
    } as unknown as LiveServerMessage);
    assert.equal(srv.store.getSnapshot().tickets.filter((dispatch) => dispatch.callId === callId).length, 0);
    assert.equal(ticketEvents.length, 0);

    // The replacement upstream remains usable, stages an exact read-back, and waits for authorization.
    callbacks[1]?.({
      serverContent: { inputTranscription: { text: "I'm in a safe place away from traffic. My blue Honda Civic needs towing at I-90 mile 14." } },
      toolCall: { functionCalls: [{
        id: 'current-prepare',
        name: 'prepareDispatch',
        args: { vehicle: 'blue Honda Civic', issue: 'Towing required', location: 'I-90 mile 14', severity: 'priority' },
      }] },
    } as unknown as LiveServerMessage);
    await waitFor(() => connection.messages.some(
      (message) => message.type === 'tool' && message.name === 'prepareDispatch',
    ));
    assert.equal(srv.store.getSnapshot().tickets.filter((dispatch) => dispatch.callId === callId).length, 0);
    const prepared = connection.messages.find((message) => message.type === 'tool' && message.name === 'prepareDispatch')?.result as Record<string, unknown>;
    callbacks[1]?.({
      serverContent: { outputTranscription: { text: String(prepared.readBackText) }, turnComplete: true },
    } as unknown as LiveServerMessage);
    await waitFor(() => connection.messages.some((message) => message.type === 'turnComplete'));
    callbacks[1]?.({
      serverContent: { inputTranscription: { text: 'Yes, please.' } },
      toolCall: { functionCalls: [{
        id: 'current-dispatch', name: 'dispatchUnit',
        args: {
          vehicle: 'blue Honda Civic', issue: 'Towing required', location: 'I-90 mile 14',
          severity: 'priority', confirmationToken: prepared.confirmationToken,
        },
      }] },
    } as unknown as LiveServerMessage);
    await waitFor(() => connection.messages.some((message) => message.type === 'tool' && message.name === 'dispatchUnit'));
    assert.equal(srv.store.getSnapshot().tickets.filter((dispatch) => dispatch.callId === callId).length, 1);
    assert.equal(ticketEvents.length, 1);
    connection.ws.close();
  } finally {
    unsubscribe();
    await srv.cleanup();
  }
});

test('/ws/live reconnect restores bounded history for the same call and isolates a new call', async () => {
  const callbacks: Array<(message: LiveServerMessage) => void> = [];
  const sentInputs: string[] = [];
  const mockConnector: LiveSessionConnector = async (params) => {
    callbacks.push(params.callbacks.onmessage);
    return {
      sendRealtimeInput: (input) => { if (input.text) sentInputs.push(input.text); },
      sendToolResponse: () => {}, close: () => {},
    };
  };
  const srv = await startLiveTestServer({ liveSessionConnector: mockConnector });
  const open = async (callId?: string) => {
    const ticket = await srv.mintTicket('live');
    const resume = callId ? `&callId=${encodeURIComponent(callId)}` : '';
    return connectWs(`${srv.wsBaseUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(ticket)}${resume}`, { Origin: srv.baseUrl });
  };
  try {
    const first = await open();
    assert.equal(first.ok, true);
    if (!first.ok) return;
    await waitFor(() => callbacks.length === 1 && first.messages.some((message) => message.type === 'ready'));
    const callId = String(first.messages.find((message) => message.type === 'session')?.callId);
    callbacks[0]?.({ serverContent: {
      inputTranscription: { text: 'I am safely parked with a flat tire at I-90 mile 14.' },
      outputTranscription: { text: 'I have your issue and location.' }, turnComplete: true,
    } } as unknown as LiveServerMessage);
    await waitFor(() => Boolean(srv.store.getCallSession(callId)?.messages.some((message) => message.speaker === 'agent' && message.text.includes('issue and location'))));
    const dispatchDetails = { vehicle: 'blue Honda Civic', issue: 'Flat tire', location: 'I-90 mile 14', severity: 'priority' };
    const staged = srv.store.executeToolAction(callId, 'prepareDispatch', dispatchDetails);
    assert.equal(staged.ok, true);
    srv.store.appendCallMessage(callId, {
      speaker: 'tool', text: 'prepareDispatch staged details', toolName: 'prepareDispatch',
      toolArgs: dispatchDetails, toolResult: staged,
    });
    srv.store.appendCallMessage(callId, { speaker: 'agent', text: String(staged.readBackText) });
    const firstClosed = new Promise<void>((resolve) => first.ws.once('close', () => resolve()));
    first.ws.close();
    await firstClosed;

    const resumed = await open(callId);
    assert.equal(resumed.ok, true);
    if (!resumed.ok) return;
    await waitFor(() => callbacks.length === 2 && resumed.messages.some((message) => message.type === 'ready'));
    assert.equal(String(resumed.messages.find((message) => message.type === 'session')?.callId), callId);
    assert.match(sentInputs.at(-1) ?? '', /flat tire at I-90 mile 14/i);
    assert.match(sentInputs.at(-1) ?? '', /I have your issue and location/i);
    assert.match(sentInputs.at(-1) ?? '', new RegExp(String(staged.confirmationToken)));
    resumed.ws.close();

    const separate = await open();
    assert.equal(separate.ok, true);
    if (!separate.ok) return;
    await waitFor(() => callbacks.length === 3 && separate.messages.some((message) => message.type === 'ready'));
    const separateId = String(separate.messages.find((message) => message.type === 'session')?.callId);
    assert.notEqual(separateId, callId);
    assert.doesNotMatch(sentInputs.at(-1) ?? '', /flat tire at I-90 mile 14|I have your issue and location/i);
    separate.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test('/ws/live ignores expired, malformed, or unavailable resume history safely', async () => {
  const sentInputs: string[] = [];
  const mockConnector: LiveSessionConnector = async () => ({
    sendRealtimeInput: (input) => { if (input.text) sentInputs.push(input.text); },
    sendToolResponse: () => {}, close: () => {},
  });
  const srv = await startLiveTestServer({ liveSessionConnector: mockConnector, sessionResumeTtlMs: 25 });
  try {
    const initialTicket = await srv.mintTicket('live');
    const initial = await connectWs(`${srv.wsBaseUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(initialTicket)}`, { Origin: srv.baseUrl });
    assert.equal(initial.ok, true);
    if (!initial.ok) return;
    await waitFor(() => initial.messages.some((message) => message.type === 'ready'));
    const expiredId = String(initial.messages.find((message) => message.type === 'session')?.callId);
    srv.store.appendCallMessage(expiredId, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    srv.store.appendCallMessage(expiredId, { speaker: 'caller', text: 'private prior call detail must not resume' });
    const expiredDetails = { vehicle: 'blue Honda Civic', issue: 'Flat tire', location: 'I-90 mile 14', severity: 'priority' };
    const expiredStage = srv.store.executeToolAction(expiredId, 'prepareDispatch', expiredDetails);
    assert.equal(expiredStage.ok, true);
    const expiredDispatchArgs = { ...expiredDetails, confirmationToken: expiredStage.confirmationToken };
    srv.store.appendCallMessage(expiredId, {
      speaker: 'tool', text: 'prepareDispatch staged details', toolName: 'prepareDispatch',
      toolArgs: expiredDetails, toolResult: expiredStage,
    });
    srv.store.appendCallMessage(expiredId, { speaker: 'agent', text: String(expiredStage.readBackText) });
    srv.store.appendCallMessage(expiredId, { speaker: 'caller', text: 'Yes, please.' });
    const initialClosed = new Promise<void>((resolve) => initial.ws.once('close', () => resolve()));
    initial.ws.close();
    await initialClosed;
    await waitFor(() => srv.store.getCallSession(expiredId)?.status === 'completed');

    const ticket = await srv.mintTicket('live');
    const resumed = await connectWs(`${srv.wsBaseUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(ticket)}&callId=${encodeURIComponent(expiredId)}`, { Origin: srv.baseUrl });
    assert.equal(resumed.ok, true);
    if (!resumed.ok) return;
    await waitFor(() => resumed.messages.some((message) => message.type === 'ready'));
    const newId = String(resumed.messages.find((message) => message.type === 'session')?.callId);
    assert.notEqual(newId, expiredId);
    assert.doesNotMatch(sentInputs.at(-1) ?? '', /private prior call detail/);
    const expiredDispatch = srv.store.executeToolAction(expiredId, 'dispatchUnit', expiredDispatchArgs);
    assert.equal(expiredDispatch.ok, false);
    assert.equal(srv.store.getSnapshot().tickets.some((ticket) => ticket.callId === expiredId), false);
    resumed.ws.close();

    const malformedTicket = await srv.mintTicket('live');
    const malformed = await connectWs(`${srv.wsBaseUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(malformedTicket)}&callId=call_missing`, { Origin: srv.baseUrl });
    assert.equal(malformed.ok, true);
    if (!malformed.ok) return;
    await waitFor(() => malformed.messages.some((message) => message.type === 'ready'));
    assert.notEqual(String(malformed.messages.find((message) => message.type === 'session')?.callId), 'call_missing');
    assert.doesNotMatch(sentInputs.at(-1) ?? '', /private prior call detail/);
    malformed.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test('/ws/live stale connections cannot write after a same-call reconnect during interruption', async () => {
  const callbacks: Array<(message: LiveServerMessage) => void> = [];
  const mockConnector: LiveSessionConnector = async (params) => {
    callbacks.push(params.callbacks.onmessage);
    return { sendRealtimeInput: () => {}, sendToolResponse: () => {}, close: () => {} };
  };
  const srv = await startLiveTestServer({ liveSessionConnector: mockConnector });
  try {
    const ticket = await srv.mintTicket('live');
    const first = await connectWs(`${srv.wsBaseUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(ticket)}`, { Origin: srv.baseUrl });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    await waitFor(() => callbacks.length === 1 && first.messages.some((message) => message.type === 'ready'));
    const callId = String(first.messages.find((message) => message.type === 'session')?.callId);
    callbacks[0]?.({ serverContent: { inputTranscription: { text: 'I am in a safe place.' } } } as unknown as LiveServerMessage);
    first.ws.send(JSON.stringify({ type: 'interrupt' }));
    await waitFor(() => Boolean(srv.store.getCallSession(callId)?.messages.some((message) => message.toolName === 'interrupt')));
    const firstClosed = new Promise<void>((resolve) => first.ws.once('close', () => resolve()));
    first.ws.close();
    await firstClosed;

    const resumedTicket = await srv.mintTicket('live');
    const resumed = await connectWs(`${srv.wsBaseUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(resumedTicket)}&callId=${encodeURIComponent(callId)}`, { Origin: srv.baseUrl });
    assert.equal(resumed.ok, true);
    if (!resumed.ok) return;
    await waitFor(() => callbacks.length === 3 && resumed.messages.some((message) => message.type === 'ready'));
    callbacks[0]?.({
      serverContent: { inputTranscription: { text: 'stale detail must not persist' } },
      toolCall: { functionCalls: [{ id: 'stale-action', name: 'dispatchUnit', args: { issue: 'Towing required', location: 'I-90 mile 14', vehicle: 'Honda Civic', severity: 'priority' } }] },
    } as unknown as LiveServerMessage);
    const afterStale = srv.store.getCallSession(callId)?.messages ?? [];
    assert.equal(afterStale.some((message) => message.text.includes('stale detail must not persist')), false);
    assert.equal(afterStale.some((message) => message.toolName === 'dispatchUnit'), false);
    callbacks[2]?.({ serverContent: { inputTranscription: { text: 'new session remains usable.' }, turnComplete: true } } as unknown as LiveServerMessage);
    await waitFor(() => Boolean(srv.store.getCallSession(callId)?.messages.some((message) => message.text.includes('new session remains usable.'))));
    resumed.ws.close();
    first.ws.close();
  } finally {
    await srv.cleanup();
  }
});

test('/ws/live does not resume a disconnected session after the server restarts', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relaydesk-live-restart-'));
  const dbPath = path.join(tempDir, 'restart.sqlite');
  const sentInputs: string[] = [];
  const mockConnector: LiveSessionConnector = async () => ({
    sendRealtimeInput: (input) => { if (input.text) sentInputs.push(input.text); },
    sendToolResponse: () => {}, close: () => {},
  });
  let first: Awaited<ReturnType<typeof createRelayDeskServer>> | undefined;
  let second: Awaited<ReturnType<typeof createRelayDeskServer>> | undefined;
  try {
    first = await createRelayDeskServer({
      dbPath, mountViteDev: false, nodeEnv: 'test', operatorPassword: TEST_OPERATOR_PASSWORD,
      liveSessionConnector: mockConnector,
    });
    await new Promise<void>((resolve) => first!.server.listen(0, '127.0.0.1', () => resolve()));
    const firstAddress = first.server.address();
    assert.ok(firstAddress && typeof firstAddress === 'object');
    const firstBaseUrl = `http://127.0.0.1:${firstAddress.port}`;
    const firstWsUrl = `ws://127.0.0.1:${firstAddress.port}`;
    const login = await fetch(`${firstBaseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: TEST_OPERATOR_PASSWORD }),
    });
    const { token } = await login.json() as { token: string };
    const mintFirstTicket = async () => {
      const response = await fetch(`${firstBaseUrl}/api/auth/ws-ticket`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ purpose: 'live' }),
      });
      return (await response.json() as { ticket: string }).ticket;
    };
    const firstTicket = await mintFirstTicket();
    const initial = await connectWs(`${firstWsUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(firstTicket)}`, { Origin: firstBaseUrl });
    assert.equal(initial.ok, true);
    if (!initial.ok) return;
    await waitFor(() => initial.messages.some((message) => message.type === 'ready'));
    const oldCallId = String(initial.messages.find((message) => message.type === 'session')?.callId);
    first.store.appendCallMessage(oldCallId, { speaker: 'caller', text: "I'm in a safe place away from traffic." });
    const details = { vehicle: 'blue Honda Civic', issue: 'Flat tire', location: 'I-90 mile 14', severity: 'priority' };
    const staged = first.store.executeToolAction(oldCallId, 'prepareDispatch', details);
    assert.equal(staged.ok, true);
    const staleArgs = { ...details, confirmationToken: staged.confirmationToken };
    first.store.appendCallMessage(oldCallId, {
      speaker: 'tool', text: 'prepareDispatch staged details', toolName: 'prepareDispatch',
      toolArgs: details, toolResult: staged,
    });
    first.store.appendCallMessage(oldCallId, { speaker: 'agent', text: String(staged.readBackText) });
    first.store.appendCallMessage(oldCallId, { speaker: 'caller', text: 'Yes, please.' });
    const disconnected = new Promise<void>((resolve) => initial.ws.once('close', () => resolve()));
    initial.ws.close();
    await disconnected;

    await first.close();
    first = undefined;
    second = await createRelayDeskServer({
      dbPath, mountViteDev: false, nodeEnv: 'test', operatorPassword: TEST_OPERATOR_PASSWORD,
      liveSessionConnector: mockConnector,
    });
    await new Promise<void>((resolve) => second!.server.listen(0, '127.0.0.1', () => resolve()));
    const secondAddress = second.server.address();
    assert.ok(secondAddress && typeof secondAddress === 'object');
    const secondBaseUrl = `http://127.0.0.1:${secondAddress.port}`;
    const secondWsUrl = `ws://127.0.0.1:${secondAddress.port}`;
    const secondLogin = await fetch(`${secondBaseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: TEST_OPERATOR_PASSWORD }),
    });
    const { token: secondToken } = await secondLogin.json() as { token: string };
    const secondTicketResponse = await fetch(`${secondBaseUrl}/api/auth/ws-ticket`, {
      method: 'POST', headers: { Authorization: `Bearer ${secondToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'live' }),
    });
    const { ticket: secondTicket } = await secondTicketResponse.json() as { ticket: string };
    const resumed = await connectWs(
      `${secondWsUrl}/ws/live?agentId=harborline-dispatch&ticket=${encodeURIComponent(secondTicket)}&callId=${encodeURIComponent(oldCallId)}`,
      { Origin: secondBaseUrl },
    );
    assert.equal(resumed.ok, true);
    if (!resumed.ok) return;
    await waitFor(() => resumed.messages.some((message) => message.type === 'ready'));
    const freshCallId = String(resumed.messages.find((message) => message.type === 'session')?.callId);
    assert.notEqual(freshCallId, oldCallId);
    assert.doesNotMatch(sentInputs.at(-1) ?? '', /blue Honda Civic|Flat tire|I-90 mile 14|confirmationToken/);
    const staleDispatch = second.store.executeToolAction(oldCallId, 'dispatchUnit', staleArgs);
    assert.equal(staleDispatch.ok, false);
    assert.equal(second.store.getSnapshot().tickets.some((ticket) => ticket.callId === oldCallId), false);
    resumed.ws.close();
  } finally {
    if (second) await second.close();
    if (first) await first.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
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
