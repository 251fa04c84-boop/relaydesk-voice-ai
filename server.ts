import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import { createServer as createViteServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import { Modality, type LiveServerMessage } from '@google/genai';
import type {
  GeminiVoiceName,
  HackathonDraft,
  ServerHealth,
  VoiceAgent,
} from './src/types/voice.ts';
import {
  appendCallMessage,
  createCallSession,
  deleteActionRecord,
  deleteAgent,
  endCallSession,
  executeToolAction,
  getAgent,
  getCallSession,
  getSnapshot,
  subscribeEvents,
  toggleFoghornDirect,
  updateTicketStatusById,
  upsertAgent,
} from './server/store.ts';
import {
  draftHackathonSubmission,
  getAgentLiveFunctionDeclarations,
  liveAi,
  runAgentTurn,
  synthesizeSpeechWav,
  type RelayTurnMessage,
} from './server/gemini.ts';

const PORT = Number(process.env.PORT || 3000);
const ALLOWED_VOICES = new Set<GeminiVoiceName>([
  'Zephyr',
  'Puck',
  'Charon',
  'Kore',
  'Fenrir',
  'Aoede',
]);

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function resolvePublicBaseUrl(req?: Request): string {
  if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    return process.env.APP_URL.replace(/\/+$/, '');
  }
  if (req) {
    const protoHeader = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
    return `${protoHeader}://${hostHeader}`.replace(/\/+$/, '');
  }
  return `http://localhost:${PORT}`;
}

function toWsUrl(httpUrl: string, pathname: string): string {
  return `${httpUrl.replace(/^http/i, 'ws')}${pathname}`;
}

function isTwilioConfigured(): boolean {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_PHONE_NUMBER
  );
}

function verifyTwilioSignatureIfConfigured(req: Request): boolean {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken) return true; // Unsigned local/dev mode before Twilio secret is added
  const signature = req.headers['x-twilio-signature'];
  if (typeof signature !== 'string' || !signature) return false;

  const baseUrl = resolvePublicBaseUrl(req);
  const fullUrl = `${baseUrl}${req.originalUrl}`;
  const params = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
  const sortedKeys = Object.keys(params).sort();
  let data = fullUrl;
  for (const key of sortedKeys) {
    data += key + String(params[key] ?? '');
  }

  const expected = crypto.createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
  const sigBuf = Buffer.from(signature, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

function extractGeminiErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string') {
    const raw = err.message;
    if (raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED')) {
      return 'Gemini API key issue. Check the attached key in Settings > Secrets.';
    }
    if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429')) {
      return 'Rate limit or quota reached for this Gemini model.';
    }
    return raw.slice(0, 220);
  }
  return 'Unexpected server error while calling Gemini.';
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false }));

  // ── Health & config readiness (never exposes secrets) ──────────────────────
  app.get('/api/health', (req: Request, res: Response) => {
    const appUrl = resolvePublicBaseUrl(req);
    const phone = process.env.TWILIO_PHONE_NUMBER || null;
    const health: ServerHealth = {
      ok: true,
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'),
      twilioConfigured: isTwilioConfigured(),
      twilioPhoneNumber: phone,
      appUrl,
      voiceWebhookUrl: `${appUrl}/twilio/voice`,
      statusWebhookUrl: `${appUrl}/twilio/status`,
      relayWsUrl: toWsUrl(appUrl, '/twilio/relay'),
      mediaWsUrl: toWsUrl(appUrl, '/twilio/media'),
    };
    res.json(health);
  });

  // ── Snapshot & Agent CRUD ──────────────────────────────────────────────────
  app.get('/api/state', (_req: Request, res: Response) => {
    res.json(getSnapshot());
  });

  app.post('/api/agents', (req: Request, res: Response) => {
    const body = req.body ?? {};
    const name = String(body.name ?? '').trim().slice(0, 60);
    const systemPrompt = String(body.systemPrompt ?? '').trim().slice(0, 2500);
    if (!name || !systemPrompt) {
      res.status(400).json({ error: 'Agent name and persona instructions are required.' });
      return;
    }
    const voiceRaw = String(body.voice ?? 'Zephyr') as GeminiVoiceName;
    const voice: GeminiVoiceName = ALLOWED_VOICES.has(voiceRaw) ? voiceRaw : 'Zephyr';
    const track = body.track === 'track-2' ? 'track-2' : 'track-1';
    const id = `custom-${crypto.randomUUID().slice(0, 8)}`;

    const allowedToolNames = new Set([
      'dispatchUnit',
      'updateTicketStatus',
      'checkAvailability',
      'createReservation',
      'recordLighthouseClue',
      'toggleFoghorn',
      'updateSeaCondition',
    ]);
    const toolNames = Array.isArray(body.toolNames)
      ? body.toolNames.filter((t: unknown): t is string => typeof t === 'string' && allowedToolNames.has(t))
      : track === 'track-2'
        ? ['recordLighthouseClue']
        : ['dispatchUnit'];

    const agent: VoiceAgent = {
      id,
      name,
      role: String(body.role ?? (track === 'track-2' ? 'Interactive Character' : 'Voice AI Agent')).trim().slice(0, 80),
      track,
      trackLabel: track === 'track-2' ? 'Track 2 · Voice-First NPC' : 'Track 1 · Voice AI Agent',
      description: String(body.description ?? systemPrompt.slice(0, 140)).trim().slice(0, 280),
      greeting: String(body.greeting ?? `Hello, this is ${name}. How can I help?`).trim().slice(0, 320),
      systemPrompt,
      voice,
      ttsModel: track === 'track-2' ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts',
      twilioVoice: String(body.twilioVoice ?? 'Polly.Danielle-Neural').trim().slice(0, 80),
      language: String(body.language ?? 'en-US').trim().slice(0, 20),
      voiceStyle: String(body.voiceStyle ?? 'Natural, warm, clear telephone voice').trim().slice(0, 140),
      avatarUrl:
        track === 'track-2'
          ? '/src/assets/images/agent_lighthouse_keeper_1797742203299.jpg'
          : '/src/assets/images/agent_hotel_vesper_1797742202563.jpg',
      phoneLabel: `Custom · ${track === 'track-2' ? 'NPC' : 'Agent'}`,
      starterPrompts: Array.isArray(body.starterPrompts)
        ? body.starterPrompts
            .filter((s: unknown): s is string => typeof s === 'string' && Boolean(s.trim()))
            .map((s: string) => s.trim().slice(0, 180))
            .slice(0, 3)
        : [`Hi ${name}, tell me what you can help with today.`],
      toolNames,
      isCustom: true,
    };

    res.status(201).json(upsertAgent(agent));
  });

  app.put('/api/agents/:id', (req: Request, res: Response) => {
    const existing = getAgent(req.params.id);
    if (!existing || existing.id !== req.params.id) {
      res.status(404).json({ error: 'Agent not found.' });
      return;
    }
    const body = req.body ?? {};
    const voiceRaw = body.voice ? (String(body.voice) as GeminiVoiceName) : existing.voice;
    const voice: GeminiVoiceName = ALLOWED_VOICES.has(voiceRaw) ? voiceRaw : existing.voice;
    const updated: VoiceAgent = {
      ...existing,
      name: typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 60) : existing.name,
      role: typeof body.role === 'string' && body.role.trim() ? body.role.trim().slice(0, 80) : existing.role,
      description: typeof body.description === 'string' ? body.description.trim().slice(0, 280) : existing.description,
      greeting: typeof body.greeting === 'string' && body.greeting.trim() ? body.greeting.trim().slice(0, 320) : existing.greeting,
      systemPrompt:
        typeof body.systemPrompt === 'string' && body.systemPrompt.trim()
          ? body.systemPrompt.trim().slice(0, 2500)
          : existing.systemPrompt,
      voice,
      twilioVoice: typeof body.twilioVoice === 'string' && body.twilioVoice.trim() ? body.twilioVoice.trim().slice(0, 80) : existing.twilioVoice,
      language: typeof body.language === 'string' && body.language.trim() ? body.language.trim().slice(0, 20) : existing.language,
      voiceStyle: typeof body.voiceStyle === 'string' ? body.voiceStyle.trim().slice(0, 140) : existing.voiceStyle,
    };
    res.json(upsertAgent(updated));
  });

  app.delete('/api/agents/:id', (req: Request, res: Response) => {
    const ok = deleteAgent(req.params.id);
    if (!ok) {
      res.status(400).json({ error: 'Built-in agents cannot be deleted.' });
      return;
    }
    res.json({ ok: true });
  });

  // ── Call Session Management ────────────────────────────────────────────────
  app.post('/api/calls', (req: Request, res: Response) => {
    const agentId = String(req.body?.agentId ?? 'harborline-dispatch');
    const sourceRaw = req.body?.source;
    const source = sourceRaw === 'live-mic' || sourceRaw === 'twilio-phone' ? sourceRaw : 'relay-sim';
    const session = createCallSession({
      agentId,
      source,
      includeGreeting: req.body?.includeGreeting !== false,
    });
    res.status(201).json(session);
  });

  app.post('/api/calls/:id/end', (req: Request, res: Response) => {
    const ended = endCallSession(req.params.id, 'completed');
    if (!ended) {
      res.status(404).json({ error: 'Call session not found.' });
      return;
    }
    res.json(ended);
  });

  // ── ConversationRelay Turn Simulator (Real Gemini + Tool Calling + Optional TTS) ──
  app.post('/api/relay/turn', async (req: Request, res: Response) => {
    try {
      const callerText = String(req.body?.text ?? '').trim().slice(0, 1000);
      if (!callerText) {
        res.status(400).json({ error: 'Please enter or speak a message.' });
        return;
      }

      const agent = getAgent(typeof req.body?.agentId === 'string' ? req.body.agentId : undefined);
      const existingCallId = typeof req.body?.callId === 'string' ? req.body.callId : '';
      let session = existingCallId ? getCallSession(existingCallId) : undefined;
      if (!session) {
        session = createCallSession({ agentId: agent.id, source: 'relay-sim' });
      }

      const history: RelayTurnMessage[] = session.messages
        .filter((m): m is typeof m & { speaker: 'caller' | 'agent' } =>
          m.speaker === 'caller' || m.speaker === 'agent'
        )
        .map((m) => ({ speaker: m.speaker, text: m.text }));

      appendCallMessage(session.id, { speaker: 'caller', text: callerText });

      const result = await runAgentTurn({
        agent,
        callId: session.id,
        history,
        callerText,
      });

      appendCallMessage(session.id, {
        speaker: 'agent',
        text: result.replyText,
        latencyMs: result.latencyMs,
      });

      let audio: { base64Wav: string; mimeType: string } | null = null;
      if (req.body?.synthesize === true) {
        try {
          audio = await synthesizeSpeechWav({
            text: result.replyText,
            voice: agent.voice,
            style: agent.voiceStyle,
            model: agent.ttsModel,
          });
        } catch (ttsErr) {
          console.error('TTS synthesis skipped:', ttsErr);
        }
      }

      res.json({
        callId: session.id,
        replyText: result.replyText,
        latencyMs: result.latencyMs,
        toolsExecuted: result.toolsExecuted,
        audio,
      });
    } catch (err) {
      console.error('Relay turn error:', err);
      res.status(502).json({ error: extractGeminiErrorMessage(err) });
    }
  });

  // ── Standalone TTS Voice Preview ───────────────────────────────────────────
  app.post('/api/tts', async (req: Request, res: Response) => {
    try {
      const text = String(req.body?.text ?? '').trim().slice(0, 420);
      if (!text) {
        res.status(400).json({ error: 'Text is required for speech preview.' });
        return;
      }
      const voiceRaw = String(req.body?.voice ?? 'Kore') as GeminiVoiceName;
      const voice = ALLOWED_VOICES.has(voiceRaw) ? voiceRaw : 'Kore';
      const style = typeof req.body?.style === 'string' ? req.body.style.slice(0, 140) : undefined;
      const model = req.body?.model === 'gemini-3.8-flash-tts' ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts';

      const audio = await synthesizeSpeechWav({ text, voice, style, model });
      res.json(audio);
    } catch (err) {
      console.error('TTS preview error:', err);
      res.status(502).json({ error: extractGeminiErrorMessage(err) });
    }
  });

  // ── Action Board Mutations ─────────────────────────────────────────────────
  app.patch('/api/actions/ticket/:id', (req: Request, res: Response) => {
    const statusRaw = String(req.body?.status ?? '');
    if (statusRaw !== 'dispatched' && statusRaw !== 'en_route' && statusRaw !== 'resolved') {
      res.status(400).json({ error: 'Invalid ticket status.' });
      return;
    }
    const updated = updateTicketStatusById(req.params.id, statusRaw);
    if (!updated) {
      res.status(404).json({ error: 'Ticket not found.' });
      return;
    }
    res.json(updated);
  });

  app.post('/api/actions/foghorn', (req: Request, res: Response) => {
    const nextState = toggleFoghornDirect(Boolean(req.body?.active));
    res.json(nextState);
  });

  app.delete('/api/actions/:kind/:id', (req: Request, res: Response) => {
    const ok = deleteActionRecord(req.params.kind, req.params.id);
    if (!ok) {
      res.status(404).json({ error: 'Record not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // ── Hackathon Submission Copy Drafting ─────────────────────────────────────
  app.post('/api/hackathon/draft', async (req: Request, res: Response) => {
    try {
      const kindRaw = String(req.body?.kind ?? 'description');
      const kind: HackathonDraft['kind'] =
        kindRaw === 'video-script' || kindRaw === 'architecture' ? kindRaw : 'description';
      const agent = getAgent(typeof req.body?.agentId === 'string' ? req.body.agentId : undefined);
      const draft = await draftHackathonSubmission({
        agent,
        kind,
        appUrl: resolvePublicBaseUrl(req),
      });
      res.json(draft);
    } catch (err) {
      console.error('Hackathon draft error:', err);
      res.status(502).json({ error: extractGeminiErrorMessage(err) });
    }
  });

  // ── Real Twilio TwiML Webhook (ConversationRelay) ──────────────────────────
  app.post('/twilio/voice', (req: Request, res: Response) => {
    if (!verifyTwilioSignatureIfConfigured(req)) {
      res.status(403).type('text/plain').send('Invalid Twilio signature.');
      return;
    }

    const agentId = typeof req.query.agentId === 'string' ? req.query.agentId : 'harborline-dispatch';
    const agent = getAgent(agentId);
    const appUrl = resolvePublicBaseUrl(req);
    const relayUrl = `${toWsUrl(appUrl, '/twilio/relay')}?agentId=${encodeURIComponent(agent.id)}`;

    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      url="${escapeXml(relayUrl)}"
      voice="${escapeXml(agent.twilioVoice)}"
      language="${escapeXml(agent.language)}"
      welcomeGreeting="${escapeXml(agent.greeting)}"
      interruptible="true"
      dtmfDetection="true"
    />
  </Connect>
</Response>`;

    res.type('text/xml').send(twiml);
  });

  app.post('/twilio/status', (req: Request, res: Response) => {
    if (!verifyTwilioSignatureIfConfigured(req)) {
      res.status(403).type('text/plain').send('Invalid Twilio signature.');
      return;
    }
    const callSid = String(req.body?.CallSid ?? '');
    const callStatus = String(req.body?.CallStatus ?? '');
    if (callSid && (callStatus === 'completed' || callStatus === 'failed' || callStatus === 'busy' || callStatus === 'no-answer')) {
      const existing = getSnapshot().calls.find((c) => c.twilioCallSid === callSid);
      if (existing && existing.status === 'active') {
        endCallSession(existing.id, callStatus === 'completed' ? 'completed' : 'failed');
      }
    }
    res.sendStatus(204);
  });

  // ── Real Outbound Twilio Call Trigger ──────────────────────────────────────
  app.post('/api/twilio/call', async (req: Request, res: Response) => {
    const to = String(req.body?.to ?? '').trim();
    const agentId = String(req.body?.agentId ?? 'harborline-dispatch');
    const agent = getAgent(agentId);

    if (!/^\+[1-9]\d{6,14}$/.test(to)) {
      res.status(400).json({ error: 'Enter a valid E.164 phone number (for example +14155550199).' });
      return;
    }

    if (!isTwilioConfigured()) {
      res.status(400).json({
        error:
          'Twilio credentials are not set yet. Add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_PHONE_NUMBER in Settings > Secrets to place live phone calls.',
        missingSecrets: true,
      });
      return;
    }

    try {
      const accountSid = process.env.TWILIO_ACCOUNT_SID!;
      const authToken = process.env.TWILIO_AUTH_TOKEN!;
      const from = process.env.TWILIO_PHONE_NUMBER!;
      const appUrl = resolvePublicBaseUrl(req);
      const voiceUrl = `${appUrl}/twilio/voice?agentId=${encodeURIComponent(agent.id)}`;
      const statusUrl = `${appUrl}/twilio/status`;

      const form = new URLSearchParams({
        To: to,
        From: from,
        Url: voiceUrl,
        StatusCallback: statusUrl,
      });

      const authHeader = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
      const twilioRes = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls.json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${authHeader}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
        }
      );

      const payload = (await twilioRes.json()) as Record<string, unknown>;
      if (!twilioRes.ok) {
        res.status(twilioRes.status).json({
          error: String(payload.message ?? 'Twilio rejected the outbound call request.'),
        });
        return;
      }

      const callSid = String(payload.sid ?? '');
      const session = createCallSession({
        agentId: agent.id,
        source: 'twilio-phone',
        fromNumber: to,
        twilioCallSid: callSid,
      });

      res.status(201).json({
        ok: true,
        callSid,
        callId: session.id,
        status: String(payload.status ?? 'queued'),
      });
    } catch (err) {
      console.error('Twilio outbound call error:', err);
      res.status(502).json({ error: 'Failed to reach Twilio API.' });
    }
  });

  // ── Create HTTP Server & Route WebSocket Upgrades by Path ──────────────────
  const server = http.createServer(app);

  const eventsWss = new WebSocketServer({ noServer: true });
  const relayWss = new WebSocketServer({ noServer: true });
  const liveWss = new WebSocketServer({ noServer: true });
  const mediaWss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (request, socket, head) => {
    const parsedUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (pathname === '/ws/events') {
      eventsWss.handleUpgrade(request, socket, head, (ws) => eventsWss.emit('connection', ws, request));
    } else if (pathname === '/twilio/relay') {
      relayWss.handleUpgrade(request, socket, head, (ws) => relayWss.emit('connection', ws, request));
    } else if (pathname === '/ws/live') {
      liveWss.handleUpgrade(request, socket, head, (ws) => liveWss.emit('connection', ws, request));
    } else if (pathname === '/twilio/media') {
      mediaWss.handleUpgrade(request, socket, head, (ws) => mediaWss.emit('connection', ws, request));
    } else {
      socket.destroy();
    }
  });

  // 1) Dashboard real-time events socket
  eventsWss.on('connection', (ws: WebSocket) => {
    ws.send(JSON.stringify({ type: 'state:snapshot', payload: getSnapshot() }));
    const unsubscribe = subscribeEvents((event) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(event));
      }
    });
    ws.on('close', unsubscribe);
    ws.on('error', unsubscribe);
  });

  // 2) Real Twilio ConversationRelay WebSocket server
  relayWss.on('connection', (ws: WebSocket, req) => {
    const parsedUrl = new URL(req.url || '/twilio/relay', `http://${req.headers.host || 'localhost'}`);
    let agent = getAgent(parsedUrl.searchParams.get('agentId'));
    let activeCallId = '';
    const history: RelayTurnMessage[] = [];
    let interrupted = false;

    ws.on('message', async (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'setup') {
        const callSid = String(msg.callSid ?? '');
        const from = String(msg.from ?? 'Unknown caller');
        const customAgentId =
          msg.customParameters && typeof msg.customParameters === 'object'
            ? String((msg.customParameters as Record<string, unknown>).agentId ?? '')
            : '';
        if (customAgentId) agent = getAgent(customAgentId);

        const existing = callSid
          ? getSnapshot().calls.find((c) => c.twilioCallSid === callSid)
          : undefined;
        if (existing) {
          activeCallId = existing.id;
        } else {
          const created = createCallSession({
            agentId: agent.id,
            source: 'twilio-phone',
            fromNumber: from,
            twilioCallSid: callSid || undefined,
          });
          activeCallId = created.id;
        }
        return;
      }

      if (msg.type === 'interrupt') {
        interrupted = true;
        return;
      }

      if (msg.type === 'dtmf') {
        const digit = String(msg.digit ?? '').slice(0, 4);
        if (digit && activeCallId) {
          appendCallMessage(activeCallId, {
            speaker: 'caller',
            text: `[DTMF ${digit}]`,
          });
        }
        return;
      }

      if (msg.type === 'prompt') {
        const voicePrompt = String(msg.voicePrompt ?? '').trim();
        if (!voicePrompt) return;
        interrupted = false;

        if (!activeCallId) {
          const created = createCallSession({ agentId: agent.id, source: 'twilio-phone' });
          activeCallId = created.id;
        }

        appendCallMessage(activeCallId, { speaker: 'caller', text: voicePrompt });

        try {
          const result = await runAgentTurn({
            agent,
            callId: activeCallId,
            history,
            callerText: voicePrompt,
          });

          history.push({ speaker: 'caller', text: voicePrompt });
          history.push({ speaker: 'agent', text: result.replyText });

          appendCallMessage(activeCallId, {
            speaker: 'agent',
            text: result.replyText,
            latencyMs: result.latencyMs,
          });

          if (!interrupted && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'text',
                token: result.replyText,
                last: true,
              })
            );
          }
        } catch (err) {
          console.error('Twilio relay Gemini error:', err);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'text',
                token: 'Sorry, the line glitched for a second. Could you say that again?',
                last: true,
              })
            );
          }
        }
      }
    });

    ws.on('close', () => {
      if (activeCallId) {
        endCallSession(activeCallId, 'completed');
      }
    });
  });

  // 3) Real Twilio Media Streams WebSocket receiver (tracks start/stop metadata)
  mediaWss.on('connection', (ws: WebSocket) => {
    let callId = '';
    ws.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.event === 'start' && msg.start && typeof msg.start === 'object') {
        const start = msg.start as Record<string, unknown>;
        const created = createCallSession({
          agentId: 'harborline-dispatch',
          source: 'twilio-phone',
          twilioCallSid: String(start.callSid ?? ''),
          includeGreeting: false,
        });
        callId = created.id;
        appendCallMessage(callId, {
          speaker: 'tool',
          text: 'Media Stream started (mu-law 8kHz audio channel active)',
          toolName: 'twilioMediaStream',
          toolResult: { streamSid: String(start.streamSid ?? '') },
        });
      } else if (msg.event === 'stop' && callId) {
        endCallSession(callId, 'completed');
        callId = '';
      }
    });
    ws.on('close', () => {
      if (callId) endCallSession(callId, 'completed');
    });
  });

  // 4) Real Gemini Live Full-Duplex Audio Bridge (16kHz PCM in / 24kHz PCM out)
  liveWss.on('connection', async (clientWs: WebSocket, req) => {
    const parsedUrl = new URL(req.url || '/ws/live', `http://${req.headers.host || 'localhost'}`);
    const agent = getAgent(parsedUrl.searchParams.get('agentId'));
    const sessionRecord = createCallSession({
      agentId: agent.id,
      source: 'live-mic',
      includeGreeting: false,
    });

    const safeSend = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    safeSend({ type: 'session', callId: sessionRecord.id, agentName: agent.name });

    let liveSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null = null;
    let inputBuffer = '';
    let outputBuffer = '';
    let turnStartedAt = 0;

    const flushTranscripts = () => {
      if (inputBuffer.trim()) {
        appendCallMessage(sessionRecord.id, { speaker: 'caller', text: inputBuffer.trim() });
        inputBuffer = '';
      }
      if (outputBuffer.trim()) {
        const latencyMs = turnStartedAt > 0 ? Math.max(1, Date.now() - turnStartedAt) : undefined;
        appendCallMessage(sessionRecord.id, {
          speaker: 'agent',
          text: outputBuffer.trim(),
          latencyMs,
        });
        outputBuffer = '';
        turnStartedAt = 0;
      }
    };

    try {
      const functionDeclarations = getAgentLiveFunctionDeclarations(agent);

      liveSession = await liveAi.live.connect({
        model: 'gemini-4-live',
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: agent.voice },
            },
          },
          systemInstruction: `${agent.systemPrompt}\nOpen the call naturally right away with: "${agent.greeting}"`,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          ...(functionDeclarations.length > 0 ? { tools: [{ functionDeclarations }] } : {}),
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            const content = message.serverContent;
            if (content?.inputTranscription?.text) {
              inputBuffer += content.inputTranscription.text;
              safeSend({ type: 'inputTranscript', text: inputBuffer });
              turnStartedAt = Date.now();
            }
            if (content?.outputTranscription?.text) {
              if (inputBuffer.trim()) {
                appendCallMessage(sessionRecord.id, { speaker: 'caller', text: inputBuffer.trim() });
                inputBuffer = '';
              }
              outputBuffer += content.outputTranscription.text;
              safeSend({ type: 'outputTranscript', text: outputBuffer });
            }
            for (const part of content?.modelTurn?.parts ?? []) {
              if (part.inlineData?.data) {
                safeSend({ type: 'audio', data: part.inlineData.data });
              }
            }
            if (content?.interrupted) {
              safeSend({ type: 'interrupted' });
              flushTranscripts();
            }
            if (content?.turnComplete) {
              flushTranscripts();
              safeSend({ type: 'turnComplete' });
            }
            for (const call of message.toolCall?.functionCalls ?? []) {
              const args = (call.args && typeof call.args === 'object')
                ? (call.args as Record<string, unknown>)
                : {};
              const result = executeToolAction(sessionRecord.id, call.name || '', args);
              appendCallMessage(sessionRecord.id, {
                speaker: 'tool',
                text: `${call.name} executed`,
                toolName: call.name,
                toolArgs: args,
                toolResult: result,
              });
              safeSend({ type: 'tool', name: call.name, args, result });
              liveSession?.sendToolResponse({
                functionResponses: [
                  {
                    id: call.id,
                    name: call.name,
                    response: result,
                  },
                ],
              });
            }
          },
          onerror: (err) => {
            console.error('Gemini Live error:', err);
            safeSend({ type: 'error', message: 'Live voice session encountered an error.' });
          },
          onclose: () => {
            flushTranscripts();
            endCallSession(sessionRecord.id, 'completed');
          },
        },
      });

      safeSend({ type: 'ready' });
      // Trigger opening greeting right as the line connects
      liveSession.sendRealtimeInput({ text: 'The phone call just connected. Deliver your opening greeting now.' });
    } catch (err) {
      console.error('Failed to connect Gemini Live:', err);
      safeSend({ type: 'error', message: extractGeminiErrorMessage(err) });
      endCallSession(sessionRecord.id, 'failed');
      clientWs.close();
      return;
    }

    clientWs.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!liveSession) return;
      if (msg.type === 'audio' && typeof msg.data === 'string') {
        liveSession.sendRealtimeInput({
          audio: { data: msg.data, mimeType: 'audio/pcm;rate=16000' },
        });
      } else if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
        liveSession.sendRealtimeInput({ text: msg.text.trim().slice(0, 600) });
      }
    });

    clientWs.on('close', () => {
      flushTranscripts();
      try {
        liveSession?.close();
      } catch {
        // Ignore already-closed live session
      }
      endCallSession(sessionRecord.id, 'completed');
    });
  });

  // ── Mount Vite in dev or static build in production ────────────────────────
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`RelayDesk server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
