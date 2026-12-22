import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { Modality, type LiveServerMessage } from '@google/genai';
import type {
  GeminiVoiceName,
  HackathonDraft,
  ServerHealth,
  VoiceAgent,
} from '../src/types/voice.ts';
import { openDatabase, resolveDefaultDbPath } from './db.ts';
import { RelayDeskStore } from './store.ts';
import { OperatorAuthService } from './auth.ts';
import {
  buildCandidateWebhookUrls,
  buildCandidateWsUrls,
  escapeXml,
  getClientIp,
  isOriginAllowed,
  maskPhoneNumber,
  parseAllowedOrigins,
  parseDestinationAllowlist,
  SlidingWindowRateLimiter,
  validateE164,
  validateTwilioWebhookRequest,
} from './security.ts';
import {
  draftHackathonSubmission,
  GEMINI_MODELS,
  getAgentLiveFunctionDeclarations,
  getGeminiLiveAi,
  runAgentTurn,
  type LiveSessionConnectParams,
  synthesizeSpeechWav,
  type AgentTurnRunner,
  type RelayTurnMessage,
} from './gemini.ts';
import { runSimulationTurn } from './simulation.ts';

const ALLOWED_VOICES = new Set<GeminiVoiceName>([
  'Zephyr',
  'Puck',
  'Charon',
  'Kore',
  'Fenrir',
  'Aoede',
]);

const ALLOWED_TOOL_NAMES = new Set([
  'dispatchUnit',
  'updateTicketStatus',
  'checkAvailability',
  'createReservation',
  'recordLighthouseClue',
  'toggleFoghorn',
  'updateSeaCondition',
]);

export interface LiveSessionLike {
  sendRealtimeInput: (input: { audio?: { data: string; mimeType: string }; text?: string }) => void;
  sendToolResponse: (response: {
    functionResponses: Array<{ id?: string; name?: string; response: Record<string, unknown> }>;
  }) => void;
  close: () => void;
}

export type LiveSessionConnector = (
  params: LiveSessionConnectParams
) => Promise<LiveSessionLike>;

export interface RelayDeskServerOptions {
  dbPath?: string;
  nodeEnv?: string;
  operatorPassword?: string;
  operatorSetupToken?: string;
  twilioAccountSid?: string;
  twilioAuthToken?: string;
  twilioPhoneNumber?: string;
  allowUnsignedTwilioDev?: boolean;
  twilioEnforceSignature?: boolean;
  enableOutboundCalls?: boolean;
  allowedDestinations?: string;
  allowAnyDestination?: boolean;
  appUrl?: string;
  mountViteDev?: boolean;
  agentTurnRunner?: AgentTurnRunner;
  liveSessionConnector?: LiveSessionConnector;
  fetchImpl?: typeof fetch;
  outboundPerHourLimit?: number;
  outboundGlobalDailyLimit?: number;
  maxWsTotal?: number;
  maxWsPerIp?: number;
  maxLiveWsConcurrent?: number;
}

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isValidPcm16Base64(data: unknown): data is string {
  if (typeof data !== 'string') return false;
  if (data.length === 0 || data.length > 200_000) return false;
  if (data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) return false;
  const decoded = Buffer.from(data, 'base64');
  // 16-bit PCM requires at least 1 sample and an even number of bytes
  return decoded.length >= 2 && decoded.length % 2 === 0;
}

function extractGeminiErrorMessage(err: unknown): string {
  const raw =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object' && 'message' in err && typeof err.message === 'string'
        ? err.message
        : err && typeof err === 'object' && 'reason' in err && typeof err.reason === 'string'
          ? err.reason
          : '';
  if (raw) {
    if (raw.toLowerCase().includes('not configured')) {
      return 'Gemini Live is unavailable because no server-side API key is configured. Switch to Relay Turn simulation.';
    }
    if (raw.includes('API_KEY_INVALID') || raw.includes('PERMISSION_DENIED') || raw.includes('401') || raw.includes('403')) {
      return 'Gemini API key issue. Check the attached key in Settings > Secrets.';
    }
    if (raw.includes('RESOURCE_EXHAUSTED') || raw.includes('429') || raw.toLowerCase().includes('quota')) {
      return 'Rate limit or quota reached for this Gemini model.';
    }
    return 'Upstream Gemini request failed.';
  }
  return 'Unexpected server error while calling Gemini.';
}

function rejectUpgrade(socket: import('node:stream').Duplex, statusCode: number, reason: string): void {
  try {
    socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}`);
  } catch {
    // Ignore write failure on closed socket
  }
  socket.destroy();
}

export async function createRelayDeskServer(options: RelayDeskServerOptions = {}) {
  const isProduction = (options.nodeEnv ?? process.env.NODE_ENV) === 'production';
  const dbPath = options.dbPath ?? resolveDefaultDbPath();
  const dbHandle = openDatabase(dbPath);
  const store = new RelayDeskStore(dbHandle.db);
  const auth = new OperatorAuthService(dbHandle.db, {
    envPassword: options.operatorPassword,
    envSetupToken: options.operatorSetupToken,
  });

  const twilioAccountSid = options.twilioAccountSid ?? process.env.TWILIO_ACCOUNT_SID ?? '';
  const twilioAuthToken = options.twilioAuthToken ?? process.env.TWILIO_AUTH_TOKEN ?? '';
  const twilioPhoneNumber = options.twilioPhoneNumber ?? process.env.TWILIO_PHONE_NUMBER ?? '';
  const allowUnsignedTwilioDev =
    options.allowUnsignedTwilioDev ?? process.env.ALLOW_UNSIGNED_TWILIO_DEV === 'true';
  const twilioEnforceSignature =
    options.twilioEnforceSignature ?? process.env.TWILIO_ENFORCE_SIGNATURE === 'true';
  const enableOutboundCalls =
    options.enableOutboundCalls ?? process.env.ENABLE_OUTBOUND_CALLS === 'true';
  const allowAnyDestination =
    options.allowAnyDestination ?? process.env.TWILIO_ALLOW_ANY_DESTINATION === 'true';
  const destinationAllowlist = parseDestinationAllowlist(
    options.allowedDestinations ?? process.env.TWILIO_ALLOWED_DESTINATIONS
  );

  const outboundPerHourLimit = options.outboundPerHourLimit ?? 3;
  const outboundGlobalDailyLimit = options.outboundGlobalDailyLimit ?? 10;
  const maxWsTotal = options.maxWsTotal ?? 50;
  const maxWsPerIp = options.maxWsPerIp ?? 10;
  const maxLiveWsConcurrent = options.maxLiveWsConcurrent ?? 5;

  const geminiConfigured = Boolean(
    process.env.GEMINI_API_KEY?.trim() && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
  );
  const turnRunner = options.agentTurnRunner ?? (geminiConfigured ? runAgentTurn : runSimulationTurn);
  const connectLiveSession: LiveSessionConnector =
    options.liveSessionConnector ?? ((params) => getGeminiLiveAi().live.connect(params));
  const fetchFn = options.fetchImpl ?? fetch;

  const isTwilioConfigured = () =>
    Boolean(twilioAccountSid.trim() && twilioAuthToken.trim() && twilioPhoneNumber.trim());

  const resolvePublicBaseUrl = (req?: { headers: Record<string, unknown>; protocol?: string }) => {
    const configured = options.appUrl ?? process.env.APP_URL;
    if (configured && configured !== 'MY_APP_URL') {
      return configured.replace(/\/+$/, '');
    }
    if (req) {
      const protoHeader = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
      const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0].trim();
      return `${protoHeader}://${hostHeader}`.replace(/\/+$/, '');
    }
    return 'http://localhost:3000';
  };

  const toWsUrl = (httpUrl: string, pathname: string) =>
    `${httpUrl.replace(/^http/i, 'ws')}${pathname}`;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Security headers (preserve iframe embedding in AI Studio by omitting X-Frame-Options)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    next();
  });

  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(express.json({ limit: '256kb' }));
  app.use(express.urlencoded({ extended: false, limit: '128kb' }));

  const limiter = new SlidingWindowRateLimiter();
  const outboundCooldowns = new Map<string, number>();

  const enforceLimit = (
    req: Request,
    res: Response,
    key: string,
    limit: number,
    windowMs: number,
    message: string
  ): boolean => {
    const result = limiter.check(key, limit, windowMs);
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      res.status(429).json({ error: message, retryAfterSec: result.retryAfterSec });
      return false;
    }
    return true;
  };

  // ── Public minimal health check (NO phone numbers, transcripts, or secrets) ─
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      geminiConfigured: Boolean(
        process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
      ),
      twilioConfigured: isTwilioConfigured(),
      outboundCallsEnabled: enableOutboundCalls,
      signatureVerificationEnforced:
        isProduction || twilioEnforceSignature || !allowUnsignedTwilioDev || Boolean(twilioAuthToken),
    });
  });

  // ── Operator Authentication Routes ─────────────────────────────────────────
  app.get('/api/auth/status', (req: Request, res: Response) => {
    const session = auth.validateBearerToken(req.headers.authorization);
    res.json({
      setupRequired: auth.isSetupRequired(),
      bootstrapConfigured: auth.isBootstrapConfigured(),
      usesEnvPassword: auth.usesEnvPassword(),
      authenticated: Boolean(session),
      operatorLabel: session?.operatorLabel ?? null,
    });
  });

  app.post('/api/auth/setup', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!enforceLimit(req, res, `auth-setup:${ip}`, 5, 15 * 60_000, 'Too many setup attempts. Try again later.')) {
      return;
    }
    if (!enforceLimit(req, res, 'auth-setup-global', 20, 15 * 60_000, 'Setup rate limit reached. Try again later.')) {
      return;
    }
    const setupToken = typeof req.body?.setupToken === 'string' ? req.body.setupToken : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const claimed = auth.claimInitialPassword({ setupToken, password });
    if (!claimed.ok) {
      res.status(claimed.status).json({ error: claimed.error });
      return;
    }
    res.status(201).json({
      token: claimed.token,
      expiresAt: claimed.expiresAt,
      operatorLabel: 'Operator',
    });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!enforceLimit(req, res, `auth-login:${ip}`, 10, 15 * 60_000, 'Too many sign-in attempts. Wait before retrying.')) {
      return;
    }
    if (auth.isSetupRequired()) {
      res.status(409).json({ error: 'Complete initial operator setup first.', setupRequired: true });
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!auth.verifyCredentials(password)) {
      res.status(401).json({ error: 'Incorrect operator password.' });
      return;
    }
    const session = auth.createSession('Operator');
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
      operatorLabel: 'Operator',
    });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    auth.revokeBearerToken(req.headers.authorization);
    res.json({ ok: true });
  });

  app.post('/api/auth/ws-ticket', auth.requireAuth, (req: Request, res: Response) => {
    const purpose = req.body?.purpose === 'live' ? 'live' : 'events';
    const issued = auth.issueWsTicket('Operator', purpose);
    res.json(issued);
  });

  // ── Protected Operator Configuration & State ───────────────────────────────
  app.get('/api/config', auth.requireAuth, (req: Request, res: Response) => {
    const appUrl = resolvePublicBaseUrl(req);
    const health: ServerHealth = {
      ok: true,
      geminiConfigured: Boolean(
        process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
      ),
      twilioConfigured: isTwilioConfigured(),
      twilioPhoneNumber: maskPhoneNumber(twilioPhoneNumber || null),
      appUrl,
      voiceWebhookUrl: `${appUrl}/twilio/voice`,
      statusWebhookUrl: `${appUrl}/twilio/status`,
      relayWsUrl: toWsUrl(appUrl, '/twilio/relay'),
      mediaWsUrl: toWsUrl(appUrl, '/twilio/media'),
      outboundCallsEnabled: enableOutboundCalls,
      destinationRestricted: !allowAnyDestination,
      allowlistCount: destinationAllowlist.size,
      signatureVerificationEnforced:
        isProduction || twilioEnforceSignature || !allowUnsignedTwilioDev || Boolean(twilioAuthToken),
    };
    res.json(health);
  });

  app.get('/api/state', auth.requireAuth, (_req: Request, res: Response) => {
    res.json(store.getSnapshot());
  });

  // ── Protected Agent CRUD ───────────────────────────────────────────────────
  app.post('/api/agents', auth.requireAuth, (req: Request, res: Response) => {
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

    const toolNames = Array.isArray(body.toolNames)
      ? body.toolNames.filter((t: unknown): t is string => typeof t === 'string' && ALLOWED_TOOL_NAMES.has(t))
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
      ttsModel: track === 'track-2' ? GEMINI_MODELS.ttsExpressive : GEMINI_MODELS.ttsFast,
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

    res.status(201).json(store.upsertAgent(agent));
  });

  app.put('/api/agents/:id', auth.requireAuth, (req: Request, res: Response) => {
    if (!store.hasAgent(req.params.id)) {
      res.status(404).json({ error: 'Agent not found.' });
      return;
    }
    const existing = store.getAgent(req.params.id);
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
    res.json(store.upsertAgent(updated));
  });

  app.delete('/api/agents/:id', auth.requireAuth, (req: Request, res: Response) => {
    const ok = store.deleteAgent(req.params.id);
    if (!ok) {
      res.status(400).json({ error: 'Built-in agents cannot be deleted.' });
      return;
    }
    res.json({ ok: true });
  });

  // ── Protected Call Session Routes ──────────────────────────────────────────
  app.post('/api/calls', auth.requireAuth, (req: Request, res: Response) => {
    const agentId = String(req.body?.agentId ?? 'harborline-dispatch');
    const sourceRaw = req.body?.source;
    const source = sourceRaw === 'live-mic' || sourceRaw === 'twilio-phone' ? sourceRaw : 'relay-sim';
    const session = store.createCallSession({
      agentId,
      source,
      includeGreeting: req.body?.includeGreeting !== false,
    });
    res.status(201).json(session);
  });

  app.post('/api/calls/:id/end', auth.requireAuth, (req: Request, res: Response) => {
    const ended = store.endCallSession(req.params.id, 'completed');
    if (!ended) {
      res.status(404).json({ error: 'Call session not found.' });
      return;
    }
    res.json(ended);
  });

  // ── Protected Relay Turn Simulator ─────────────────────────────────────────
  app.post('/api/relay/turn', auth.requireAuth, async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!enforceLimit(req, res, `relay-turn:${ip}`, 30, 60_000, 'Too many relay turns. Slow down briefly.')) {
      return;
    }

    try {
      const callerText = String(req.body?.text ?? '').trim().slice(0, 1000);
      if (!callerText) {
        res.status(400).json({ error: 'Please enter or speak a message.' });
        return;
      }

      const agent = store.getAgent(typeof req.body?.agentId === 'string' ? req.body.agentId : undefined);
      const existingCallId = typeof req.body?.callId === 'string' ? req.body.callId : '';
      let session = existingCallId ? store.getCallSession(existingCallId) : undefined;
      if (!session) {
        session = store.createCallSession({ agentId: agent.id, source: 'relay-sim' });
      }

      const history: RelayTurnMessage[] = session.messages
        .filter((m): m is typeof m & { speaker: 'caller' | 'agent' } =>
          m.speaker === 'caller' || m.speaker === 'agent'
        )
        .map((m) => ({ speaker: m.speaker, text: m.text }));

      store.appendCallMessage(session.id, { speaker: 'caller', text: callerText });

      const result = await turnRunner({
        agent,
        callId: session.id,
        history,
        callerText,
        store,
      });

      store.appendCallMessage(session.id, {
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
        } catch {
          // Speech synthesis optional; transcript response still succeeds
        }
      }

      res.json({
        callId: session.id,
        replyText: result.replyText,
        latencyMs: result.latencyMs,
        toolsExecuted: result.toolsExecuted,
        provider: options.agentTurnRunner ? 'custom' : (geminiConfigured ? 'gemini' : 'simulation'),
        audio,
      });
    } catch (err) {
      res.status(502).json({ error: extractGeminiErrorMessage(err) });
    }
  });

  // ── Protected TTS Preview ──────────────────────────────────────────────────
  app.post('/api/tts', auth.requireAuth, async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!enforceLimit(req, res, `tts:${ip}`, 20, 60_000, 'Too many speech preview requests. Try again shortly.')) {
      return;
    }

    try {
      const text = String(req.body?.text ?? '').trim().slice(0, 420);
      if (!text) {
        res.status(400).json({ error: 'Text is required for speech preview.' });
        return;
      }
      const voiceRaw = String(req.body?.voice ?? 'Kore') as GeminiVoiceName;
      const voice = ALLOWED_VOICES.has(voiceRaw) ? voiceRaw : 'Kore';
      const style = typeof req.body?.style === 'string' ? req.body.style.slice(0, 140) : undefined;
      const model =
        req.body?.model === GEMINI_MODELS.ttsExpressive
          ? GEMINI_MODELS.ttsExpressive
          : GEMINI_MODELS.ttsFast;

      const audio = await synthesizeSpeechWav({ text, voice, style, model });
      res.json(audio);
    } catch (err) {
      res.status(502).json({ error: extractGeminiErrorMessage(err) });
    }
  });

  // ── Protected Action Board Mutations ───────────────────────────────────────
  app.patch('/api/actions/ticket/:id', auth.requireAuth, (req: Request, res: Response) => {
    const statusRaw = String(req.body?.status ?? '');
    if (statusRaw !== 'dispatched' && statusRaw !== 'en_route' && statusRaw !== 'resolved') {
      res.status(400).json({ error: 'Invalid ticket status.' });
      return;
    }
    const updated = store.updateTicketStatusById(req.params.id, statusRaw);
    if (!updated) {
      res.status(404).json({ error: 'Ticket not found.' });
      return;
    }
    res.json(updated);
  });

  app.post('/api/actions/foghorn', auth.requireAuth, (req: Request, res: Response) => {
    res.json(store.toggleFoghornDirect(Boolean(req.body?.active)));
  });

  app.delete('/api/actions/:kind/:id', auth.requireAuth, (req: Request, res: Response) => {
    const ok = store.deleteActionRecord(req.params.kind, req.params.id);
    if (!ok) {
      res.status(404).json({ error: 'Record not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // ── Protected Hackathon Draft Generator ────────────────────────────────────
  app.post('/api/hackathon/draft', auth.requireAuth, async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!enforceLimit(req, res, `draft:${ip}`, 10, 60_000, 'Too many draft requests. Wait a moment.')) {
      return;
    }

    try {
      const kindRaw = String(req.body?.kind ?? 'description');
      const kind: HackathonDraft['kind'] =
        kindRaw === 'video-script' || kindRaw === 'architecture' ? kindRaw : 'description';
      const agent = store.getAgent(typeof req.body?.agentId === 'string' ? req.body.agentId : undefined);
      const draft = await draftHackathonSubmission({
        agent,
        kind,
        appUrl: resolvePublicBaseUrl(req),
      });
      res.json(draft);
    } catch (err) {
      res.status(502).json({ error: extractGeminiErrorMessage(err) });
    }
  });

  // ── Twilio Webhooks (Fail Closed in Production) ────────────────────────────
  const checkTwilioHttpSignature = (req: Request, res: Response): boolean => {
    const candidateUrls = buildCandidateWebhookUrls(resolvePublicBaseUrl(req), req.originalUrl, req);
    const result = validateTwilioWebhookRequest({
      authToken: twilioAuthToken || undefined,
      signature: typeof req.headers['x-twilio-signature'] === 'string'
        ? req.headers['x-twilio-signature']
        : undefined,
      candidateUrls,
      bodyParams: req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {},
      isProduction,
      allowUnsignedDev: allowUnsignedTwilioDev,
      enforceSignature: twilioEnforceSignature,
    });
    if (!result.valid) {
      res.status(result.statusCode).type('text/plain').send(result.reason || 'Forbidden');
      return false;
    }
    return true;
  };

  app.post('/twilio/voice', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!enforceLimit(req, res, `twilio-voice:${ip}`, 60, 60_000, 'Webhook rate limit exceeded.')) {
      return;
    }
    if (!checkTwilioHttpSignature(req, res)) return;

    const agentId = typeof req.query.agentId === 'string' ? req.query.agentId : 'harborline-dispatch';
    const agent = store.getAgent(agentId);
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
    const ip = getClientIp(req);
    if (!enforceLimit(req, res, `twilio-status:${ip}`, 120, 60_000, 'Webhook rate limit exceeded.')) {
      return;
    }
    if (!checkTwilioHttpSignature(req, res)) return;

    const callSid = String(req.body?.CallSid ?? '');
    const callStatus = String(req.body?.CallStatus ?? '');
    if (
      callSid &&
      (callStatus === 'completed' || callStatus === 'failed' || callStatus === 'busy' || callStatus === 'no-answer')
    ) {
      const existing = store.findCallByTwilioSid(callSid);
      if (existing && existing.status === 'active') {
        store.endCallSession(existing.id, callStatus === 'completed' ? 'completed' : 'failed');
      }
    }
    res.sendStatus(204);
  });

  // ── Protected & Rate-Limited Outbound Call Trigger ─────────────────────────
  app.post('/api/twilio/call', auth.requireAuth, async (req: Request, res: Response) => {
    const ip = getClientIp(req);

    if (!enableOutboundCalls) {
      res.status(403).json({
        error: 'Outbound calling is disabled. Set ENABLE_OUTBOUND_CALLS=true only after approving Twilio usage and destination allowlists.',
        outboundDisabled: true,
      });
      return;
    }

    const to = String(req.body?.to ?? '').trim();
    if (!validateE164(to)) {
      res.status(400).json({ error: 'Enter a valid E.164 phone number (for example +14155550199).' });
      return;
    }

    if (!allowAnyDestination) {
      if (destinationAllowlist.size === 0) {
        res.status(403).json({
          error: 'No approved test destinations configured. Set TWILIO_ALLOWED_DESTINATIONS with E.164 test numbers.',
        });
        return;
      }
      if (!destinationAllowlist.has(to)) {
        res.status(403).json({
          error: 'Destination number is not in TWILIO_ALLOWED_DESTINATIONS.',
        });
        return;
      }
    }

    const cooldownUntil = outboundCooldowns.get(to) ?? 0;
    if (cooldownUntil > Date.now()) {
      res.status(429).json({
        error: 'Please wait 60 seconds before dialing the same destination again.',
      });
      return;
    }

    if (!enforceLimit(req, res, `outbound-ip:${ip}`, outboundPerHourLimit, 60 * 60_000, 'Hourly outbound call limit reached.')) {
      return;
    }
    if (!enforceLimit(req, res, 'outbound-global', outboundGlobalDailyLimit, 24 * 60 * 60_000, 'Daily outbound call cap reached.')) {
      return;
    }

    if (!isTwilioConfigured()) {
      res.status(503).json({
        error: 'Twilio credentials are not configured on the server.',
        missingSecrets: true,
      });
      return;
    }

    const agent = store.getAgent(typeof req.body?.agentId === 'string' ? req.body.agentId : undefined);
    try {
      outboundCooldowns.set(to, Date.now() + 60_000);
      const appUrl = resolvePublicBaseUrl(req);
      const voiceUrl = `${appUrl}/twilio/voice?agentId=${encodeURIComponent(agent.id)}`;
      const statusUrl = `${appUrl}/twilio/status`;

      const form = new URLSearchParams({
        To: to,
        From: twilioPhoneNumber,
        Url: voiceUrl,
        StatusCallback: statusUrl,
      });

      const authHeader = Buffer.from(`${twilioAccountSid}:${twilioAuthToken}`).toString('base64');
      const twilioRes = await fetchFn(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(twilioAccountSid)}/Calls.json`,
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
      const session = store.createCallSession({
        agentId: agent.id,
        source: 'twilio-phone',
        fromNumber: maskPhoneNumber(to) ?? undefined,
        twilioCallSid: callSid,
      });

      res.status(201).json({
        ok: true,
        callSid,
        callId: session.id,
        status: String(payload.status ?? 'queued'),
      });
    } catch {
      res.status(502).json({ error: 'Failed to reach Twilio API.' });
    }
  });

  // ── HTTP Server + Hardened WebSocket Servers ───────────────────────────────
  const server = http.createServer(app);

  const eventsWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const relayWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const liveWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const mediaWss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });

  let totalWsConnections = 0;
  let activeLiveSessions = 0;
  const wsConnectionsByIp = new Map<string, number>();

  const trackWsLifecycle = (ws: WebSocket, ip: string, isLive = false) => {
    totalWsConnections += 1;
    wsConnectionsByIp.set(ip, (wsConnectionsByIp.get(ip) ?? 0) + 1);
    if (isLive) activeLiveSessions += 1;

    let alive = true;
    ws.on('pong', () => {
      alive = true;
    });
    const pingTimer = setInterval(() => {
      if (!alive) {
        ws.terminate();
        return;
      }
      alive = false;
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }, 30_000);
    pingTimer.unref();

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearInterval(pingTimer);
      totalWsConnections = Math.max(0, totalWsConnections - 1);
      const next = Math.max(0, (wsConnectionsByIp.get(ip) ?? 1) - 1);
      if (next === 0) wsConnectionsByIp.delete(ip);
      else wsConnectionsByIp.set(ip, next);
      if (isLive) activeLiveSessions = Math.max(0, activeLiveSessions - 1);
    };

    ws.on('close', release);
    ws.on('error', release);
  };

  server.on('upgrade', (request, socket, head) => {
    const ip = getClientIp(request);
    const parsedUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (totalWsConnections >= maxWsTotal || (wsConnectionsByIp.get(ip) ?? 0) >= maxWsPerIp) {
      rejectUpgrade(socket, 429, 'Too Many Requests');
      return;
    }

    const allowedOrigins = parseAllowedOrigins(resolvePublicBaseUrl(request));

    if (pathname === '/ws/events' || pathname === '/ws/live') {
      const originOk = isOriginAllowed(
        typeof request.headers.origin === 'string' ? request.headers.origin : undefined,
        request.headers.host,
        typeof request.headers['x-forwarded-host'] === 'string'
          ? request.headers['x-forwarded-host']
          : undefined,
        allowedOrigins,
        isProduction
      );
      if (!originOk) {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }

      const purpose = pathname === '/ws/live' ? 'live' : 'events';
      const ticket = parsedUrl.searchParams.get('ticket');
      if (!auth.consumeWsTicket(ticket, purpose)) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }

      if (purpose === 'live') {
        if (activeLiveSessions >= maxLiveWsConcurrent) {
          rejectUpgrade(socket, 429, 'Too Many Live Sessions');
          return;
        }
        liveWss.handleUpgrade(request, socket, head, (ws) => {
          trackWsLifecycle(ws, ip, true);
          liveWss.emit('connection', ws, request);
        });
      } else {
        eventsWss.handleUpgrade(request, socket, head, (ws) => {
          trackWsLifecycle(ws, ip, false);
          eventsWss.emit('connection', ws, request);
        });
      }
      return;
    }

    if (pathname === '/twilio/relay' || pathname === '/twilio/media') {
      const candidateUrls = buildCandidateWsUrls(resolvePublicBaseUrl(request), request.url || pathname, request);
      const validation = validateTwilioWebhookRequest({
        authToken: twilioAuthToken || undefined,
        signature: typeof request.headers['x-twilio-signature'] === 'string'
          ? request.headers['x-twilio-signature']
          : undefined,
        candidateUrls,
        bodyParams: {},
        isProduction,
        allowUnsignedDev: allowUnsignedTwilioDev,
        enforceSignature: twilioEnforceSignature,
      });

      if (!validation.valid) {
        const status = validation.statusCode === 503 ? 503 : 401;
        rejectUpgrade(socket, status, status === 503 ? 'Service Unavailable' : 'Unauthorized');
        return;
      }

      if (pathname === '/twilio/relay') {
        relayWss.handleUpgrade(request, socket, head, (ws) => {
          trackWsLifecycle(ws, ip, false);
          relayWss.emit('connection', ws, request);
        });
      } else {
        mediaWss.handleUpgrade(request, socket, head, (ws) => {
          trackWsLifecycle(ws, ip, false);
          mediaWss.emit('connection', ws, request);
        });
      }
      return;
    }

    rejectUpgrade(socket, 404, 'Not Found');
  });

  // 1) Authenticated dashboard live event stream
  eventsWss.on('connection', (ws: WebSocket) => {
    ws.send(JSON.stringify({ type: 'state:snapshot', payload: store.getSnapshot() }));
    const unsubscribe = store.subscribeEvents((event) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(event));
      }
    });
    ws.on('close', unsubscribe);
    ws.on('error', unsubscribe);
  });

  // 2) Signed Twilio ConversationRelay WebSocket server
  relayWss.on('connection', (ws: WebSocket, req) => {
    const parsedUrl = new URL(req.url || '/twilio/relay', `http://${req.headers.host || 'localhost'}`);
    let agent = store.getAgent(parsedUrl.searchParams.get('agentId'));
    let activeCallId = '';
    const history: RelayTurnMessage[] = [];
    let currentTurnToken = 0;

    ws.on('message', async (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof msg.type !== 'string') return;

      if (msg.type === 'setup') {
        const callSid = String(msg.callSid ?? '').slice(0, 64);
        const fromRaw = typeof msg.from === 'string' ? msg.from : '';
        const fromMasked = maskPhoneNumber(fromRaw || null) ?? 'Unknown caller';
        const customAgentId =
          msg.customParameters && typeof msg.customParameters === 'object'
            ? String((msg.customParameters as Record<string, unknown>).agentId ?? '')
            : '';
        if (customAgentId && store.hasAgent(customAgentId)) {
          agent = store.getAgent(customAgentId);
        }

        const existing = callSid ? store.findCallByTwilioSid(callSid) : undefined;
        if (existing) {
          activeCallId = existing.id;
        } else {
          const created = store.createCallSession({
            agentId: agent.id,
            source: 'twilio-phone',
            fromNumber: fromMasked,
            twilioCallSid: callSid || undefined,
          });
          activeCallId = created.id;
        }
        return;
      }

      if (msg.type === 'interrupt') {
        // Increment turn token so any in-flight reply is suppressed cleanly
        currentTurnToken += 1;
        if (activeCallId) {
          store.appendCallMessage(activeCallId, {
            speaker: 'tool',
            text: 'Caller interrupted current turn',
            toolName: 'interrupt',
            toolResult: { interrupted: true },
          });
        }
        return;
      }

      if (msg.type === 'dtmf') {
        const digit = String(msg.digit ?? '').slice(0, 4);
        if (/^[0-9*#]+$/.test(digit) && activeCallId) {
          store.appendCallMessage(activeCallId, {
            speaker: 'caller',
            text: `[DTMF ${digit}]`,
          });
        }
        return;
      }

      if (msg.type === 'prompt') {
        const voicePrompt = String(msg.voicePrompt ?? '').trim().slice(0, 1000);
        if (!voicePrompt) return;

        const turnToken = ++currentTurnToken;
        if (!activeCallId) {
          const created = store.createCallSession({ agentId: agent.id, source: 'twilio-phone' });
          activeCallId = created.id;
        }

        store.appendCallMessage(activeCallId, { speaker: 'caller', text: voicePrompt });

        try {
          const result = await turnRunner({
            agent,
            callId: activeCallId,
            history,
            callerText: voicePrompt,
            store,
          });

          if (turnToken !== currentTurnToken) {
            return;
          }

          history.push({ speaker: 'caller', text: voicePrompt });
          history.push({ speaker: 'agent', text: result.replyText });

          store.appendCallMessage(activeCallId, {
            speaker: 'agent',
            text: result.replyText,
            latencyMs: result.latencyMs,
          });

          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'text',
                token: result.replyText,
                last: true,
              })
            );
          }
        } catch {
          if (turnToken === currentTurnToken && ws.readyState === WebSocket.OPEN) {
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
        store.endCallSession(activeCallId, 'completed');
      }
    });
  });

  // 3) Signed Twilio Media Streams lifecycle listener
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
        const created = store.createCallSession({
          agentId: 'harborline-dispatch',
          source: 'twilio-phone',
          twilioCallSid: String(start.callSid ?? '').slice(0, 64),
          includeGreeting: false,
        });
        callId = created.id;
        store.appendCallMessage(callId, {
          speaker: 'tool',
          text: 'Media Stream started',
          toolName: 'twilioMediaStream',
          toolResult: { streamSid: String(start.streamSid ?? '').slice(0, 64) },
        });
      } else if (msg.event === 'stop' && callId) {
        store.endCallSession(callId, 'completed');
        callId = '';
      }
    });
    ws.on('close', () => {
      if (callId) store.endCallSession(callId, 'completed');
    });
  });

  // 4) Authenticated Browser Gemini Live Audio Bridge
  liveWss.on('connection', async (clientWs: WebSocket, req) => {
    const parsedUrl = new URL(req.url || '/ws/live', `http://${req.headers.host || 'localhost'}`);
    const agent = store.getAgent(parsedUrl.searchParams.get('agentId'));
    const sessionRecord = store.createCallSession({
      agentId: agent.id,
      source: 'live-mic',
      includeGreeting: false,
    });

    const safeSend = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    let liveSession: LiveSessionLike | null = null;
    let clientClosed = false;
    let cleanedUp = false;
    let inputBuffer = '';
    let outputBuffer = '';
    let turnStartedAt = 0;
    let turnGeneration = 1;
    let suppressUpstreamOutput = false;
    let invalidAudioWarnings = 0;

    const flushTranscripts = (includeOutput = true) => {
      if (inputBuffer.trim()) {
        store.appendCallMessage(sessionRecord.id, { speaker: 'caller', text: inputBuffer.trim() });
        inputBuffer = '';
      }
      if (includeOutput && outputBuffer.trim()) {
        const latencyMs = turnStartedAt > 0 ? Math.max(1, Date.now() - turnStartedAt) : undefined;
        store.appendCallMessage(sessionRecord.id, {
          speaker: 'agent',
          text: outputBuffer.trim(),
          latencyMs,
        });
        outputBuffer = '';
        turnStartedAt = 0;
      } else if (!includeOutput) {
        outputBuffer = '';
        turnStartedAt = 0;
      }
    };

    const closeUpstream = () => {
      const active = liveSession;
      liveSession = null;
      if (!active) return;
      try {
        active.close();
      } catch {
        // Already closed
      }
    };

    const teardown = (status: 'completed' | 'failed') => {
      if (cleanedUp) return;
      cleanedUp = true;
      flushTranscripts(true);
      closeUpstream();
      store.endCallSession(sessionRecord.id, status);
    };

    const sendInterruptSignal = (recordToolEvent: boolean, suppressTrailing = false) => {
      turnGeneration += 1;
      if (suppressTrailing) {
        suppressUpstreamOutput = true;
      }
      flushTranscripts(true);
      if (recordToolEvent) {
        store.appendCallMessage(sessionRecord.id, {
          speaker: 'tool',
          text: 'Caller interrupted current turn',
          toolName: 'interrupt',
          toolResult: { interrupted: true },
        });
      }
      safeSend({ type: 'interrupted', generation: turnGeneration });
    };

    clientWs.on('close', () => {
      clientClosed = true;
      teardown('completed');
    });

    clientWs.on('error', () => {
      clientClosed = true;
      teardown('failed');
    });

    clientWs.on('message', (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        safeSend({ type: 'error', code: 'invalid_message', message: 'Malformed live message payload.' });
        return;
      }
      if (typeof msg.type !== 'string') {
        safeSend({ type: 'error', code: 'invalid_message', message: 'Missing live message type.' });
        return;
      }
      if (!liveSession) return;

      if (msg.type === 'audio') {
        if (!isValidPcm16Base64(msg.data)) {
          if (invalidAudioWarnings < 5) {
            invalidAudioWarnings += 1;
            safeSend({
              type: 'error',
              code: 'invalid_audio',
              message: 'Invalid PCM16 audio chunk ignored.',
            });
          }
          return;
        }
        try {
          liveSession.sendRealtimeInput({
            audio: { data: msg.data, mimeType: 'audio/pcm;rate=16000' },
          });
        } catch (err) {
          safeSend({ type: 'error', message: extractGeminiErrorMessage(err) });
          teardown('failed');
          clientWs.close(1011, 'Upstream send failed');
        }
      } else if (msg.type === 'text' && typeof msg.text === 'string' && msg.text.trim()) {
        const cleanText = msg.text.trim().slice(0, 600);
        // Advance generation and allow the upcoming reply to stream cleanly
        turnGeneration += 1;
        suppressUpstreamOutput = false;
        flushTranscripts(true);
        safeSend({ type: 'interrupted', generation: turnGeneration });
        turnStartedAt = Date.now();
        try {
          liveSession.sendRealtimeInput({ text: cleanText });
        } catch (err) {
          safeSend({ type: 'error', message: extractGeminiErrorMessage(err) });
          teardown('failed');
          clientWs.close(1011, 'Upstream send failed');
        }
      } else if (msg.type === 'interrupt') {
        sendInterruptSignal(true, true);
      } else {
        safeSend({
          type: 'error',
          code: 'invalid_message',
          message: 'Unsupported live message type.',
        });
      }
    });

    safeSend({ type: 'session', callId: sessionRecord.id, agentName: agent.name, generation: turnGeneration });

    try {
      const functionDeclarations = getAgentLiveFunctionDeclarations(agent);

      const connected = await connectLiveSession({
        model: GEMINI_MODELS.live,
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
            if (clientClosed || cleanedUp) return;
            const content = message.serverContent;
            if (content?.interrupted) {
              suppressUpstreamOutput = false;
              sendInterruptSignal(true, false);
              return;
            }
            if (content?.inputTranscription?.text) {
              suppressUpstreamOutput = false;
              inputBuffer += content.inputTranscription.text;
              safeSend({ type: 'inputTranscript', text: inputBuffer, generation: turnGeneration });
              if (!turnStartedAt) turnStartedAt = Date.now();
            }
            if (content?.outputTranscription?.text && !suppressUpstreamOutput) {
              if (inputBuffer.trim()) {
                store.appendCallMessage(sessionRecord.id, { speaker: 'caller', text: inputBuffer.trim() });
                inputBuffer = '';
              }
              outputBuffer += content.outputTranscription.text;
              safeSend({ type: 'outputTranscript', text: outputBuffer, generation: turnGeneration });
            }
            if (!suppressUpstreamOutput) {
              for (const part of content?.modelTurn?.parts ?? []) {
                if (part.inlineData?.data) {
                  safeSend({ type: 'audio', data: part.inlineData.data, generation: turnGeneration });
                }
              }
            }
            if (content?.turnComplete) {
              const wasSuppressed = suppressUpstreamOutput;
              suppressUpstreamOutput = false;
              flushTranscripts(!wasSuppressed);
              turnGeneration += 1;
              safeSend({ type: 'turnComplete', generation: turnGeneration });
            }
            for (const call of message.toolCall?.functionCalls ?? []) {
              const args =
                call.args && typeof call.args === 'object'
                  ? (call.args as Record<string, unknown>)
                  : {};
              let result: Record<string, unknown>;
              try {
                result = store.executeToolAction(sessionRecord.id, call.name || '', args);
              } catch {
                result = { ok: false, error: 'Tool execution failed.' };
              }
              store.appendCallMessage(sessionRecord.id, {
                speaker: 'tool',
                text: `${call.name || 'tool'} executed`,
                toolName: call.name,
                toolArgs: args,
                toolResult: result,
              });
              safeSend({ type: 'tool', name: call.name, args, result });
              try {
                liveSession?.sendToolResponse({
                  functionResponses: [
                    {
                      id: call.id,
                      name: call.name,
                      response: result,
                    },
                  ],
                });
              } catch {
                // Ignore if upstream session closed mid-response
              }
            }
          },
          onerror: (err: unknown) => {
            if (clientClosed || cleanedUp) return;
            safeSend({ type: 'error', message: extractGeminiErrorMessage(err) });
            teardown('failed');
            clientWs.close(1011, 'Gemini live error');
          },
          onclose: (event?: unknown) => {
            if (clientClosed || cleanedUp) return;
            const code =
              event && typeof event === 'object' && 'code' in event && typeof event.code === 'number'
                ? event.code
                : 1000;
            const abnormal = code !== 1000 && code !== 1001;
            if (abnormal) {
              safeSend({ type: 'error', message: extractGeminiErrorMessage(event) });
              teardown('failed');
              clientWs.close(1011, 'Upstream closed abnormally');
            } else {
              safeSend({ type: 'closed' });
              teardown('completed');
              clientWs.close(1000, 'Session ended');
            }
          },
        },
      });

      // If client disconnected while connect() was pending, close immediately to prevent leaks
      if (clientClosed || cleanedUp) {
        try {
          connected.close();
        } catch {
          // Already closed
        }
        return;
      }

      liveSession = connected;
      safeSend({ type: 'ready', generation: turnGeneration });
      try {
        liveSession.sendRealtimeInput({
          text: 'The phone call just connected. Deliver your opening greeting now.',
        });
      } catch (err) {
        safeSend({ type: 'error', message: extractGeminiErrorMessage(err) });
        teardown('failed');
        clientWs.close(1011, 'Greeting dispatch failed');
      }
    } catch (err) {
      safeSend({ type: 'error', message: extractGeminiErrorMessage(err) });
      teardown('failed');
      clientWs.close(1011, 'Live connection failed');
    }
  });

  // ── Vite Dev Middleware or Static Production Build ─────────────────────────
  const mountViteDev = options.mountViteDev ?? !isProduction;
  if (mountViteDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (isProduction) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get(/^(?!\/api\/|\/twilio\/|\/ws\/).*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const close = async (): Promise<void> => {
    for (const wss of [eventsWss, relayWss, liveWss, mediaWss]) {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    await new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    dbHandle.close();
  };

  return { app, server, store, auth, dbPath, close };
}
