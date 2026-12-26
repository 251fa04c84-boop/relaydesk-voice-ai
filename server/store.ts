import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AppStateSnapshot,
  CallSession,
  CallSource,
  DispatchTicket,
  HotelReservation,
  LighthouseLogEntry,
  LighthouseState,
  ServerEvent,
  TranscriptMessage,
  VoiceAgent,
} from '../src/types/voice.ts';
import { DEFAULT_AGENTS } from './agents.ts';

type EventListener = (event: ServerEvent) => void;

const DISPATCH_CAPABILITIES = [
  { unit: 'Unit 04 · Heavy Tow', matches: /\b(tow|towing|tow truck)\b/i },
  { unit: 'Unit 11 · Rapid Assist', matches: /\b(lockout|locked out|flat tire|tire failure|puncture)\b/i },
  { unit: 'Unit 09 · Fuel Assist', matches: /\b(fuel delivery|out of fuel|ran out of (?:gas|fuel)|out of gas|empty fuel tank)\b/i },
  { unit: 'Unit 07 · Utility Van', matches: /\b(breakdown|broke down|battery|won't start|will not start|engine stalled|overheat)\b/i },
];

function callerSafetyState(messages: TranscriptMessage[]): 'safe' | 'unsafe' | 'unknown' {
  let state: 'safe' | 'unsafe' | 'unknown' = 'unknown';

  for (const message of messages) {
    if (message.speaker !== 'caller') continue;
    const text = message.text.toLowerCase();

    const unsafe =
      /\b(not safe|unsafe|don't feel safe|do not feel safe|in the roadway|in a traffic lane|standing in (?:the )?(?:road|lane)|in traffic|cars are passing close)\b/i.test(text);

    const safe =
      /\b(i am safe|i'm safe|i am in a safe place|i'm in a safe place|i am in a safe spot|i'm in a safe spot|safely parked|parked safely|i am away from traffic|i'm away from traffic|i am off the road|i'm off the road)\b/i.test(text);

    const negatedSafety = /\b(?:not|never|no longer)\s+(?:in )?(?:a )?safe\b|\b(?:don't|do not|can't|cannot)\s+(?:say|confirm|feel)\s+(?:that )?(?:i am |i'm )?safe\b/i.test(text);

    const ambiguousSafety = /\b(?:not sure|unsure|maybe|perhaps|i think|i guess|probably)\b.{0,40}\bsafe\b|\bsafe\b.{0,40}\b(?:not sure|unsure|maybe|perhaps|i think|i guess)\b/i.test(text);

    const explicitResolution =
      /\b(i have moved away from traffic|i've moved away from traffic|i have moved to a safe place|i've moved to a safe place|i am now safely parked|i'm now safely parked|i have moved off the road|i've moved off the road)\b/i.test(text);

    if (unsafe || negatedSafety) {
      state = 'unsafe';
    } else if (state === 'unsafe') {
      if (explicitResolution) state = 'safe';
    } else if (ambiguousSafety) {
      state = 'unknown';
    } else if (safe) {
      state = 'safe';
    }
  }

  return state;
}

function isExplicitDispatchAuthorization(text: string): boolean {
  const normalized = text.trim().toLowerCase().replace(/[’]/g, "'").replace(/[.!?]+$/, '').trim();
  return /^(?:yes|yes,? please|yes,? that(?:'s| is) correct|that's correct|that is correct|correct|go ahead|please do|i authorize(?: it)?|i confirm(?: the details)?)$/.test(normalized);
}

function isCompletedStagedReadBack(text: string, stagedText: unknown): boolean {
  if (typeof stagedText !== 'string' || !stagedText.trim()) return false;
  const spoken = text.trim();
  const exactReadBack = stagedText.trim();
  return spoken === exactReadBack ||
    spoken === `${exactReadBack} This is a local demo only; no real crew is contacted.`;
}

function isDispatchAuthorizationInvalidation(message: TranscriptMessage | undefined): boolean {
  return message?.speaker === 'tool' &&
    ['interrupt', 'turnCancelled', 'turnSuperseded'].includes(message.toolName ?? '');
}

function hasValidDispatchAuthorization(params: {
  messages: TranscriptMessage[];
  args: Record<string, unknown>;
  issue: string;
  location: string;
  vehicle: string;
  severity: DispatchTicket['severity'];
}): boolean {
  let pendingStage: TranscriptMessage | undefined;
  let pendingIndex = -1;
  for (let index = params.messages.length - 1; index >= 0; index -= 1) {
    const message = params.messages[index];
    if (message?.speaker === 'tool' && message.toolName === 'prepareDispatch') {
      pendingStage = message;
      pendingIndex = index;
      break;
    }
  }
  const stageArgs = pendingStage?.toolArgs;
  const stageResult = pendingStage?.toolResult;
  const stageVehicle = typeof stageArgs?.vehicle === 'string' ? stageArgs.vehicle.trim() : '';
  const stageIssue = typeof stageArgs?.issue === 'string' ? stageArgs.issue.trim() : '';
  const stageLocation = typeof stageArgs?.location === 'string' ? stageArgs.location.trim() : '';
  let latestInvalidationIndex = pendingIndex;
  let readBackIndex = -1;
  for (let index = pendingIndex + 1; index < params.messages.length; index += 1) {
    const message = params.messages[index];
    if (isDispatchAuthorizationInvalidation(message)) latestInvalidationIndex = index;
    if (message?.speaker === 'agent') {
      if (isCompletedStagedReadBack(message.text, stageResult?.readBackText)) {
        readBackIndex = index;
      } else {
        // Any agent response between read-back and authorization revokes that
        // read-back. The caller must hear the exact staged details again.
        readBackIndex = -1;
      }
    }
  }
  const callerMessagesAfterReadBack = readBackIndex >= 0
    ? params.messages.slice(readBackIndex + 1).filter((message) => message.speaker === 'caller')
    : [];
  const token = params.args.confirmationToken;
  const dispatchVehicle = typeof params.args.vehicle === 'string' ? params.args.vehicle.trim() : '';
  return typeof token === 'string' && stageResult?.ok === true && stageResult.confirmationToken === token &&
    stageVehicle.length > 0 && stageIssue === params.issue && stageLocation === params.location &&
    stageArgs?.severity === params.severity && dispatchVehicle === stageVehicle &&
    readBackIndex > latestInvalidationIndex && callerMessagesAfterReadBack.length === 1 &&
    isExplicitDispatchAuthorization(callerMessagesAfterReadBack[0]?.text ?? '');
}

const DEFAULT_LIGHTHOUSE_STATE: LighthouseState = {
  foghornActive: false,
  visibilityMeters: 180,
  windKnots: 31,
  lampRotationRpm: 4,
  conditionSummary: 'Thick advection fog rolling east; green flare reported off western shoal.',
};

const LIGHTHOUSE_STATE_KEY = 'lighthouse_state';

function nowIso(): string {
  return new Date().toISOString();
}

function shortCode(prefix: string): string {
  return `${prefix}-${crypto.randomInt(1000, 9999)}`;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class RelayDeskStore {
  private readonly db: DatabaseSync;
  private readonly listeners = new Set<EventListener>();

  constructor(db: DatabaseSync) {
    this.db = db;
    this.seedDefaults();
  }

  private seedDefaults(): void {
    const insertAgent = this.db.prepare(`
      INSERT OR IGNORE INTO agents (
        id, name, role, track, track_label, description, greeting, system_prompt,
        voice, tts_model, twilio_voice, language, voice_style, avatar_url,
        phone_label, starter_prompts_json, tool_names_json, is_custom, sort_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    DEFAULT_AGENTS.forEach((agent, index) => {
      insertAgent.run(
        agent.id,
        agent.name,
        agent.role,
        agent.track,
        agent.trackLabel,
        agent.description,
        agent.greeting,
        agent.systemPrompt,
        agent.voice,
        agent.ttsModel,
        agent.twilioVoice,
        agent.language,
        agent.voiceStyle,
        agent.avatarUrl,
        agent.phoneLabel,
        JSON.stringify(agent.starterPrompts),
        JSON.stringify(agent.toolNames),
        agent.isCustom ? 1 : 0,
        index
      );
    });

    this.db
      .prepare('INSERT OR IGNORE INTO meta (key, value, updated_at) VALUES (?, ?, ?)')
      .run(LIGHTHOUSE_STATE_KEY, JSON.stringify(DEFAULT_LIGHTHOUSE_STATE), nowIso());
  }

  subscribeEvents(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  broadcastEvent(event: ServerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore closed socket listeners
      }
    }
  }

  private mapAgentRow(row: Record<string, unknown>): VoiceAgent {
    return {
      id: String(row.id),
      name: String(row.name),
      role: String(row.role),
      track: row.track === 'track-2' ? 'track-2' : 'track-1',
      trackLabel: String(row.track_label),
      description: String(row.description),
      greeting: String(row.greeting),
      systemPrompt: String(row.system_prompt),
      voice: String(row.voice) as VoiceAgent['voice'],
      ttsModel: row.tts_model === 'gemini-3.8-flash-tts' ? 'gemini-3.8-flash-tts' : 'gemini-3.8-flash-lite-tts',
      twilioVoice: String(row.twilio_voice),
      language: String(row.language),
      voiceStyle: String(row.voice_style),
      avatarUrl: String(row.avatar_url),
      phoneLabel: String(row.phone_label),
      starterPrompts: safeJsonParse<string[]>(String(row.starter_prompts_json), []),
      toolNames: safeJsonParse<string[]>(String(row.tool_names_json), []),
      isCustom: Number(row.is_custom) === 1,
    };
  }

  listAgents(): VoiceAgent[] {
    const rows = this.db
      .prepare('SELECT * FROM agents ORDER BY sort_order ASC, name ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapAgentRow(row));
  }

  getAgent(id?: string | null): VoiceAgent {
    if (id) {
      const row = this.db
        .prepare('SELECT * FROM agents WHERE id = ?')
        .get(id) as Record<string, unknown> | undefined;
      if (row) return this.mapAgentRow(row);
    }
    const all = this.listAgents();
    return all.find((a) => a.id === 'harborline-dispatch') ?? all[0] ?? DEFAULT_AGENTS[0];
  }

  hasAgent(id: string): boolean {
    const row = this.db.prepare('SELECT id FROM agents WHERE id = ?').get(id) as { id: string } | undefined;
    return Boolean(row);
  }

  upsertAgent(agent: VoiceAgent): VoiceAgent {
    const existing = this.db
      .prepare('SELECT sort_order FROM agents WHERE id = ?')
      .get(agent.id) as { sort_order: number } | undefined;
    const sortOrder = existing?.sort_order ?? 100;

    this.db
      .prepare(`
        INSERT INTO agents (
          id, name, role, track, track_label, description, greeting, system_prompt,
          voice, tts_model, twilio_voice, language, voice_style, avatar_url,
          phone_label, starter_prompts_json, tool_names_json, is_custom, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          role = excluded.role,
          track = excluded.track,
          track_label = excluded.track_label,
          description = excluded.description,
          greeting = excluded.greeting,
          system_prompt = excluded.system_prompt,
          voice = excluded.voice,
          tts_model = excluded.tts_model,
          twilio_voice = excluded.twilio_voice,
          language = excluded.language,
          voice_style = excluded.voice_style,
          avatar_url = excluded.avatar_url,
          phone_label = excluded.phone_label,
          starter_prompts_json = excluded.starter_prompts_json,
          tool_names_json = excluded.tool_names_json,
          is_custom = excluded.is_custom
      `)
      .run(
        agent.id,
        agent.name,
        agent.role,
        agent.track,
        agent.trackLabel,
        agent.description,
        agent.greeting,
        agent.systemPrompt,
        agent.voice,
        agent.ttsModel,
        agent.twilioVoice,
        agent.language,
        agent.voiceStyle,
        agent.avatarUrl,
        agent.phoneLabel,
        JSON.stringify(agent.starterPrompts),
        JSON.stringify(agent.toolNames),
        agent.isCustom ? 1 : 0,
        sortOrder
      );

    this.broadcastEvent({ type: 'agent:updated', payload: { ...agent } });
    return { ...agent };
  }

  deleteAgent(id: string): boolean {
    const row = this.db
      .prepare('SELECT is_custom FROM agents WHERE id = ?')
      .get(id) as { is_custom: number } | undefined;
    if (!row || Number(row.is_custom) !== 1) return false;
    this.db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    this.broadcastEvent({ type: 'agent:deleted', payload: { id } });
    return true;
  }

  private getMessagesForCall(callId: string, limit?: number): TranscriptMessage[] {
    let rows: Array<Record<string, unknown>>;
    if (typeof limit === 'number' && Number.isInteger(limit) && limit > 0) {
      rows = this.db.prepare("SELECT * FROM messages WHERE call_id = ? AND speaker IN ('caller', 'agent') ORDER BY seq DESC LIMIT ?")
        .all(callId, limit).reverse() as Array<Record<string, unknown>>;
      const staged = this.db.prepare("SELECT * FROM messages WHERE call_id = ? AND tool_name = 'prepareDispatch' ORDER BY seq DESC LIMIT 1")
        .get(callId) as Record<string, unknown> | undefined;
      const dispatched = this.db.prepare("SELECT * FROM messages WHERE call_id = ? AND tool_name = 'dispatchUnit' ORDER BY seq DESC LIMIT 1")
        .get(callId) as Record<string, unknown> | undefined;
      rows = [...rows, ...(staged ? [staged] : []), ...(dispatched ? [dispatched] : [])]
        .sort((a, b) => Number(a.seq) - Number(b.seq));
    } else {
      rows = this.db.prepare('SELECT * FROM messages WHERE call_id = ? ORDER BY seq ASC').all(callId) as Array<Record<string, unknown>>;
    }

    return rows.map((row) => ({
      id: String(row.id),
      speaker: (row.speaker === 'caller' || row.speaker === 'tool' ? row.speaker : 'agent') as TranscriptMessage['speaker'],
      text: String(row.text),
      timestamp: String(row.timestamp),
      latencyMs: typeof row.latency_ms === 'number' ? row.latency_ms : undefined,
      toolName: typeof row.tool_name === 'string' ? row.tool_name : undefined,
      toolArgs: row.tool_args_json ? safeJsonParse<Record<string, unknown>>(String(row.tool_args_json), {}) : undefined,
      toolResult: row.tool_result_json ? safeJsonParse<Record<string, unknown>>(String(row.tool_result_json), {}) : undefined,
    }));
  }

  private mapCallRow(row: Record<string, unknown>, messageLimit?: number): CallSession {
    const id = String(row.id);
    return {
      id,
      agentId: String(row.agent_id),
      agentName: String(row.agent_name),
      source: (row.source === 'live-mic' || row.source === 'twilio-phone' ? row.source : 'relay-sim') as CallSource,
      status: (row.status === 'active' || row.status === 'failed' ? row.status : 'completed') as CallSession['status'],
      fromNumber: typeof row.from_number === 'string' ? row.from_number : undefined,
      twilioCallSid: typeof row.twilio_call_sid === 'string' ? row.twilio_call_sid : undefined,
      startedAt: String(row.started_at),
      endedAt: typeof row.ended_at === 'string' ? row.ended_at : undefined,
      durationSec: Number(row.duration_sec ?? 0),
      avgLatencyMs: typeof row.avg_latency_ms === 'number' ? row.avg_latency_ms : null,
      toolCallCount: Number(row.tool_call_count ?? 0),
      messages: this.getMessagesForCall(id, messageLimit),
    };
  }

  listCalls(): CallSession[] {
    const rows = this.db
      .prepare('SELECT * FROM calls ORDER BY started_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapCallRow(row));
  }

  getCallSession(id: string, messageLimit?: number): CallSession | undefined {
    const row = this.db
      .prepare('SELECT * FROM calls WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapCallRow(row, messageLimit) : undefined;
  }

  findCallByTwilioSid(callSid: string, messageLimit?: number): CallSession | undefined {
    const row = this.db
      .prepare('SELECT * FROM calls WHERE twilio_call_sid = ? ORDER BY started_at DESC LIMIT 1')
      .get(callSid) as Record<string, unknown> | undefined;
    return row ? this.mapCallRow(row, messageLimit) : undefined;
  }

  createCallSession(params: {
    id?: string;
    agentId: string;
    source: CallSource;
    fromNumber?: string;
    twilioCallSid?: string;
    includeGreeting?: boolean;
  }): CallSession {
    const agent = this.getAgent(params.agentId);
    const id = params.id ?? `call_${crypto.randomUUID().slice(0, 8)}`;
    const startedAt = nowIso();

    this.db
      .prepare(`
        INSERT INTO calls (
          id, agent_id, agent_name, source, status, from_number,
          twilio_call_sid, started_at, duration_sec, avg_latency_ms, tool_call_count
        ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, 0, NULL, 0)
      `)
      .run(
        id,
        agent.id,
        agent.name,
        params.source,
        params.fromNumber ?? null,
        params.twilioCallSid ?? null,
        startedAt
      );

    if (params.includeGreeting !== false && agent.greeting) {
      this.insertMessageInternal(id, {
        speaker: 'agent',
        text: agent.greeting,
      }, startedAt);
    }

    const created = this.getCallSession(id)!;
    this.broadcastEvent({ type: 'call:updated', payload: created });
    return created;
  }

  private insertMessageInternal(
    callId: string,
    entry: Omit<TranscriptMessage, 'id' | 'timestamp'>,
    timestamp = nowIso()
  ): TranscriptMessage {
    const seqRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages WHERE call_id = ?')
      .get(callId) as { next_seq: number };

    const msg: TranscriptMessage = {
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      timestamp,
      ...entry,
    };

    this.db
      .prepare(`
        INSERT INTO messages (
          id, call_id, seq, speaker, text, timestamp, latency_ms,
          tool_name, tool_args_json, tool_result_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        msg.id,
        callId,
        seqRow.next_seq,
        msg.speaker,
        msg.text,
        msg.timestamp,
        msg.latencyMs ?? null,
        msg.toolName ?? null,
        msg.toolArgs ? JSON.stringify(msg.toolArgs) : null,
        msg.toolResult ? JSON.stringify(msg.toolResult) : null
      );

    return msg;
  }

  appendCallMessage(
    callId: string,
    entry: Omit<TranscriptMessage, 'id' | 'timestamp'>
  ): TranscriptMessage | null {
    const existing = this.db
      .prepare('SELECT started_at, tool_call_count FROM calls WHERE id = ?')
      .get(callId) as { started_at: string; tool_call_count: number } | undefined;
    if (!existing) return null;

    const msg = this.insertMessageInternal(callId, entry);
    const durationSec = Math.max(
      1,
      Math.round((Date.now() - new Date(existing.started_at).getTime()) / 1000)
    );
    const toolCount = existing.tool_call_count + (entry.speaker === 'tool' ? 1 : 0);
    const latencyRow = this.db
      .prepare('SELECT AVG(latency_ms) AS avg_ms FROM messages WHERE call_id = ? AND latency_ms IS NOT NULL AND latency_ms > 0')
      .get(callId) as { avg_ms: number | null };

    const avgLatencyMs =
      typeof latencyRow?.avg_ms === 'number' ? Math.round(latencyRow.avg_ms) : null;

    this.db
      .prepare('UPDATE calls SET duration_sec = ?, tool_call_count = ?, avg_latency_ms = ? WHERE id = ?')
      .run(durationSec, toolCount, avgLatencyMs, callId);

    const updated = this.getCallSession(callId);
    if (updated) {
      this.broadcastEvent({ type: 'call:updated', payload: updated });
    }
    return msg;
  }

  endCallSession(callId: string, status: 'completed' | 'failed' = 'completed'): CallSession | null {
    const existing = this.db
      .prepare('SELECT started_at, status, tool_call_count FROM calls WHERE id = ?')
      .get(callId) as { started_at: string; status: string; tool_call_count: number } | undefined;
    if (!existing) return null;
    if (existing.status !== 'active') {
      return this.getCallSession(callId) ?? null;
    }

    const endedAt = nowIso();
    const durationSec = Math.max(
      1,
      Math.round((new Date(endedAt).getTime() - new Date(existing.started_at).getTime()) / 1000)
    );

    this.insertMessageInternal(callId, {
      speaker: 'tool',
      text: 'Call ended; any pending dispatch authorization was cancelled.',
      toolName: 'turnCancelled',
      toolResult: { cancelled: true },
    }, endedAt);
    this.db
      .prepare("UPDATE calls SET status = ?, ended_at = ?, duration_sec = ?, tool_call_count = ? WHERE id = ? AND status = 'active'")
      .run(status, endedAt, durationSec, Number(existing.tool_call_count) + 1, callId);

    const updated = this.getCallSession(callId)!;
    this.broadcastEvent({ type: 'call:updated', payload: updated });
    return updated;
  }

  private listTickets(): DispatchTicket[] {
    const rows = this.db
      .prepare('SELECT * FROM tickets ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      code: String(row.code),
      callId: String(row.call_id),
      callerIssue: String(row.caller_issue),
      location: String(row.location),
      vehicleOrUnit: String(row.vehicle_or_unit),
      severity: (row.severity === 'urgent' || row.severity === 'routine' ? row.severity : 'priority') as DispatchTicket['severity'],
      assignedUnit: String(row.assigned_unit),
      etaMinutes: Number(row.eta_minutes),
      status: (row.status === 'en_route' || row.status === 'resolved' ? row.status : 'dispatched') as DispatchTicket['status'],
      executionMode: 'simulated',
      createdAt: String(row.created_at),
    }));
  }

  private listReservations(): HotelReservation[] {
    const rows = this.db
      .prepare('SELECT * FROM reservations ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      confirmationCode: String(row.confirmation_code),
      callId: String(row.call_id),
      guestName: String(row.guest_name),
      roomType: String(row.room_type) as HotelReservation['roomType'],
      checkInDate: String(row.check_in_date),
      nights: Number(row.nights),
      specialRequest: String(row.special_request),
      nightlyRateUsd: Number(row.nightly_rate_usd),
      status: (row.status === 'modified' || row.status === 'cancelled' ? row.status : 'confirmed') as HotelReservation['status'],
      createdAt: String(row.created_at),
    }));
  }

  private listLighthouseLogs(): LighthouseLogEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM lighthouse_logs ORDER BY created_at DESC LIMIT 40')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      callId: String(row.call_id),
      category: String(row.category) as LighthouseLogEntry['category'],
      title: String(row.title),
      detail: String(row.detail),
      createdAt: String(row.created_at),
    }));
  }

  getLighthouseState(): LighthouseState {
    const row = this.db
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(LIGHTHOUSE_STATE_KEY) as { value: string } | undefined;
    return safeJsonParse<LighthouseState>(row?.value, { ...DEFAULT_LIGHTHOUSE_STATE });
  }

  private saveLighthouseState(state: LighthouseState): void {
    this.db
      .prepare(`
        INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `)
      .run(LIGHTHOUSE_STATE_KEY, JSON.stringify(state), nowIso());
    this.broadcastEvent({ type: 'lighthouse:state', payload: { ...state } });
  }

  getSnapshot(): AppStateSnapshot {
    return {
      agents: this.listAgents(),
      calls: this.listCalls(),
      tickets: this.listTickets(),
      reservations: this.listReservations(),
      lighthouseLogs: this.listLighthouseLogs(),
      lighthouseState: this.getLighthouseState(),
    };
  }

  executeToolAction(
    callId: string,
    name: string,
    args: Record<string, unknown>
  ): Record<string, unknown> {
    if (name === 'prepareDispatch') {
      let call: CallSession | undefined;
      let agent: VoiceAgent | undefined;
      try {
        call = this.getCallSession(callId);
        if (call) {
          const agentRow = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(call.agentId) as Record<string, unknown> | undefined;
          if (agentRow) agent = this.mapAgentRow(agentRow);
        }
      } catch {
        return { ok: false, error: 'Call session could not be verified safely.' };
      }
      if (!call) return { ok: false, error: 'Call session not found.' };
      if (!agent?.toolNames.includes('dispatchUnit')) {
        return { ok: false, error: 'This call agent is not configured to prepare a dispatch.' };
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: 'Dispatch details must be an object.' };
      }
      const detail = (key: string, max: number): string | null => {
        const value = args[key];
        if (typeof value !== 'string') return null;
        const trimmed = value.trim();
        return trimmed && trimmed.length <= max ? trimmed : null;
      };
      const vehicle = detail('vehicle', 120);
      const issue = detail('issue', 220);
      const location = detail('location', 180);
      const severity = args.severity;
      if (!vehicle || !issue || !location || typeof severity !== 'string' || !['urgent', 'priority', 'routine'].includes(severity)) {
        return { ok: false, error: 'A vehicle description, issue, location, and valid severity are required.' };
      }
      const safety = callerSafetyState(call.messages);
      if (safety !== 'safe') {
        return {
          ok: false,
          errorCode: safety === 'unsafe' ? 'CALLER_UNSAFE' : 'SAFETY_CONFIRMATION_REQUIRED',
          error: safety === 'unsafe'
            ? 'Dispatch blocked: caller has reported being in an unsafe position. No dispatch was created.'
            : 'Dispatch blocked: explicit caller confirmation that they are in a safe place is required. No dispatch was created.',
        };
      }
      const matchesUnit = DISPATCH_CAPABILITIES.some((entry) => entry.matches.test(issue));
      if (!matchesUnit) {
        return { ok: false, errorCode: 'NO_ELIGIBLE_UNIT', error: 'No synthetic demo unit is configured for this issue.' };
      }
      const readBackText = `Please confirm this simulated dispatch request: vehicle ${vehicle}; issue ${issue}; location ${location}. Should I create this simulated dispatch request? Please say yes or no.`;
      return {
        ok: true,
        confirmationToken: crypto.randomUUID(),
        vehicle,
        issue,
        location,
        severity,
        readBackText,
        simulation: true,
      };
    }

    if (name === 'dispatchUnit') {
      let call: CallSession | undefined;
      let agent: VoiceAgent | undefined;
      try {
        call = this.getCallSession(callId);
        if (call) {
          const agentRow = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(call.agentId) as Record<string, unknown> | undefined;
          if (!agentRow) return { ok: false, error: 'Call agent configuration could not be verified.' };
          agent = this.mapAgentRow(agentRow);
        }
      } catch {
        return { ok: false, error: 'Call session could not be verified safely. Please retry.' };
      }
      if (!call) return { ok: false, error: 'Call session not found.' };
      if (!agent?.toolNames.includes('dispatchUnit')) {
        return { ok: false, error: 'This call agent is not configured to dispatch units.' };
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: 'Dispatch input must be an object.' };
      }
      const stringField = (key: string, max: number, required: boolean): string | null => {
        const value = args[key];
        if (value === undefined && !required) return '';
        if (typeof value !== 'string') return null;
        const trimmed = value.trim();
        return (!trimmed && required) || trimmed.length > max ? null : trimmed;
      };
      const issue = stringField('issue', 220, true);
      const location = stringField('location', 180, true);
      const vehicle = stringField('vehicle', 120, false);
      if (issue === null || location === null || vehicle === null) {
        return { ok: false, error: 'Dispatch issue, location, or vehicle is malformed or exceeds its maximum length.' };
      }
      const severityRaw = args.severity;
      if (typeof severityRaw !== 'string' || !['urgent', 'priority', 'routine'].includes(severityRaw.trim().toLowerCase())) {
        return { ok: false, error: 'Severity must be urgent, priority, or routine.' };
      }

      const safety = callerSafetyState(call.messages);
      if (safety !== 'safe') {
        return {
          ok: false,
          errorCode: safety === 'unsafe' ? 'CALLER_UNSAFE' : 'SAFETY_CONFIRMATION_REQUIRED',
          error: safety === 'unsafe'
            ? 'Dispatch blocked: caller has reported being in an unsafe position. Advise them to move away from traffic if they can do so safely and contact local emergency services if in immediate danger. No dispatch was created.'
            : 'Dispatch blocked: explicit caller confirmation that they are in a safe place is required. No dispatch was created.',
        };
      }

      const towing = /\b(tow|towing|tow truck)\b/i.test(issue);
      const capability = DISPATCH_CAPABILITIES.find((entry) => entry.matches.test(issue));

      if (!capability) {
        return {
          ok: false,
          errorCode: 'NO_ELIGIBLE_UNIT',
          error: 'No synthetic demo unit is configured for this issue. No dispatch was created.',
        };
      }

      const existingDispatch = this.db
        .prepare('SELECT ticket_id FROM dispatch_idempotency WHERE call_id = ?')
        .get(callId) as { ticket_id: string } | undefined;
      if (existingDispatch) {
        const originalTicket = this.listTickets().find((entry) => entry.id === existingDispatch.ticket_id);
        if (!originalTicket) {
          return {
            ok: false,
            errorCode: 'DISPATCH_ALREADY_CREATED_TICKET_DELETED',
            error: 'A dispatch was already created for this call, but its original ticket has been deleted. No replacement was created.',
          };
        }
        return {
          ok: true,
          confirmationCode: originalTicket.code,
          assignedUnit: originalTicket.assignedUnit,
          etaMinutes: originalTicket.etaMinutes,
          status: originalTicket.status,
          executionMode: originalTicket.executionMode,
          simulation: true,
          idempotentReplay: true,
        };
      }

      const severity = severityRaw.trim().toLowerCase() as DispatchTicket['severity'];
      const authorized = hasValidDispatchAuthorization({
        messages: call.messages, args, issue, location, vehicle, severity,
      });
      if (!authorized) {
        return {
          ok: false,
          errorCode: 'DISPATCH_CONFIRMATION_REQUIRED',
          error: 'A fresh exact detail read-back and explicit caller authorization are required before creating this simulated dispatch.',
        };
      }

      const assignedUnit = capability.unit;

      const etaMinutes = severity === 'urgent' ? 11 : severity === 'priority' ? 18 : 29;
      let createdTicket: DispatchTicket;
      let assignmentReason: string;
      let transactionOpen = false;

      try {
        this.db.exec('BEGIN IMMEDIATE;');
        transactionOpen = true;

        const existingDispatch = this.db
          .prepare(
            'SELECT ticket_id FROM dispatch_idempotency WHERE call_id = ?'
          )
          .get(callId) as { ticket_id: string } | undefined;

        if (existingDispatch) {
          const originalTicket = this.listTickets().find(
            (entry) => entry.id === existingDispatch.ticket_id
          );

          this.db.exec('ROLLBACK;');
          transactionOpen = false;

          if (!originalTicket) {
            return {
              ok: false,
              errorCode: 'DISPATCH_ALREADY_CREATED_TICKET_DELETED',
              error: 'A dispatch was already created for this call, but its original ticket has been deleted. No replacement was created.',
            };
          }

          return {
            ok: true,
            confirmationCode: originalTicket.code,
            assignedUnit: originalTicket.assignedUnit,
            etaMinutes: originalTicket.etaMinutes,
            status: originalTicket.status,
            executionMode: originalTicket.executionMode,
            simulation: true,
            idempotentReplay: true,
          };
        }

        const currentCall = this.getCallSession(callId);
        if (!currentCall) {
          this.db.exec('ROLLBACK;');
          transactionOpen = false;
          return { ok: false, error: 'Call session could not be verified safely. Please retry.' };
        }
        const currentSafety = callerSafetyState(currentCall.messages);
        if (currentSafety !== 'safe') {
          this.db.exec('ROLLBACK;');
          transactionOpen = false;
          return {
            ok: false,
            errorCode: currentSafety === 'unsafe' ? 'CALLER_UNSAFE' : 'SAFETY_CONFIRMATION_REQUIRED',
            error: currentSafety === 'unsafe'
              ? 'Dispatch blocked: caller has reported being in an unsafe position. No dispatch was created.'
              : 'Dispatch blocked: explicit caller confirmation that they are in a safe place is required. No dispatch was created.',
          };
        }
        if (!hasValidDispatchAuthorization({ messages: currentCall.messages, args, issue, location, vehicle, severity })) {
          this.db.exec('ROLLBACK;');
          transactionOpen = false;
          return {
            ok: false,
            errorCode: 'DISPATCH_CONFIRMATION_REQUIRED',
            error: 'A fresh exact detail read-back and explicit caller authorization are required before creating this simulated dispatch.',
          };
        }

        const ticket: DispatchTicket = {
          id: `tkt_${crypto.randomUUID().slice(0, 8)}`,
          code: shortCode('HD'),
          callId,
          callerIssue: issue,
          location,
          vehicleOrUnit: vehicle || 'Standard vehicle',
          severity,
          assignedUnit,
          etaMinutes,
          status: 'dispatched',
          executionMode: 'simulated',
          createdAt: nowIso(),
        };

        assignmentReason = towing
          ? 'Explicit towing request matched the synthetic Heavy Tow capability.'
          : `Issue "${issue}" matched the configured synthetic capability for ${capability.unit}.`;

        this.db
          .prepare(`
            INSERT INTO tickets (
              id, code, call_id, caller_issue, location, vehicle_or_unit,
              severity, assigned_unit, eta_minutes, status, created_at, execution_mode
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            ticket.id,
            ticket.code,
            ticket.callId,
            ticket.callerIssue,
            ticket.location,
            ticket.vehicleOrUnit,
            ticket.severity,
            ticket.assignedUnit,
            ticket.etaMinutes,
            ticket.status,
            ticket.createdAt,
            ticket.executionMode
          );

        this.db
          .prepare(`
            INSERT INTO dispatch_idempotency (
              call_id, ticket_id, confirmation_code, created_at
            ) VALUES (?, ?, ?, ?)
          `)
          .run(callId, ticket.id, ticket.code, ticket.createdAt);

        this.db.exec('COMMIT;');
        transactionOpen = false;
        createdTicket = ticket;
      } catch {
        if (transactionOpen) {
          try {
            this.db.exec('ROLLBACK;');
          } catch {
            // Transaction may already be closed.
          }
        }

        return {
          ok: false,
          error: 'Dispatch could not be recorded safely. Please retry.',
        };
      }

    this.broadcastEvent({
      type: 'ticket:upserted',
      payload: { ...createdTicket },
    });

    return {
      ok: true,
      confirmationCode: createdTicket.code,
      assignedUnit: createdTicket.assignedUnit,
      assignmentReason,
      etaMinutes: createdTicket.etaMinutes,
      status: createdTicket.status,
      executionMode: createdTicket.executionMode,
      simulation: true,
      idempotentReplay: false,
    };
  }

    if (name === 'updateTicketStatus') {
      let call: CallSession | undefined;
      let agent: VoiceAgent | undefined;
      try {
        call = this.getCallSession(callId);
        if (call) {
          const agentRow = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(call.agentId) as Record<string, unknown> | undefined;
          if (!agentRow) return { ok: false, error: 'Call agent configuration could not be verified.' };
          agent = this.mapAgentRow(agentRow);
        }
      } catch {
        return { ok: false, error: 'Call session could not be verified safely. Please retry.' };
      }
      if (!call) return { ok: false, error: 'Call session not found.' };
      if (!agent?.toolNames.includes('updateTicketStatus')) {
        return { ok: false, error: 'This call agent is not configured to update ticket status.' };
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: 'Ticket update input must be an object.' };
      }
      const code = args.code;
      const status = args.status;
      if (typeof code !== 'string' || !/^HD-[0-9]{4}$/.test(code)) {
        return { ok: false, error: 'A valid dispatch confirmation code is required.' };
      }
      if (typeof status !== 'string' || !['en_route', 'resolved'].includes(status)) {
        return { ok: false, error: 'Status must be en_route or resolved.' };
      }

      let updated: DispatchTicket | null = null;
      try {
        this.db.exec('BEGIN IMMEDIATE;');
        const match = this.db.prepare(
          'SELECT id, status FROM tickets WHERE code = ? AND call_id = ?'
        ).get(code.trim(), callId) as { id: string; status: string } | undefined;
        if (!match) {
          this.db.exec('ROLLBACK;');
          return { ok: false, error: 'No matching dispatch ticket was found for this call.' };
        }
        const expected = status === 'en_route' ? 'dispatched' : 'en_route';
        if (match.status !== expected) {
          this.db.exec('ROLLBACK;');
          return { ok: false, error: 'Ticket status transition is not allowed.' };
        }
        const result = this.db.prepare(
          'UPDATE tickets SET status = ? WHERE id = ? AND call_id = ? AND status = ?'
        ).run(status, match.id, callId, expected);
        if (Number(result.changes) !== 1) {
          this.db.exec('ROLLBACK;');
          return { ok: false, error: 'Ticket status changed before the update could be confirmed.' };
        }
        this.db.exec('COMMIT;');
        updated = this.listTickets().find((ticket) => ticket.id === match.id) ?? null;
      } catch {
        try { this.db.exec('ROLLBACK;'); } catch { /* Transaction may already be closed. */ }
        return { ok: false, error: 'Ticket status could not be updated safely. Please retry.' };
      }
      if (!updated || updated.status !== status || updated.callId !== callId) {
        return { ok: false, error: 'Ticket status update could not be verified.' };
      }
      this.broadcastEvent({ type: 'ticket:upserted', payload: { ...updated } });
      return {
        ok: true,
        confirmationCode: updated.code,
        status: updated.status,
        assignedUnit: updated.assignedUnit,
      };
    }

    if (name === 'checkAvailability') {
      const roomType = String(args.roomType ?? 'all').slice(0, 80);
      return {
        ok: true,
        requested: roomType,
        inventory: [
          { roomType: 'Standard King', available: 4, nightlyRateUsd: 245 },
          { roomType: 'Courtyard Queen', available: 3, nightlyRateUsd: 210 },
          { roomType: 'Harbor Suite', available: 2, nightlyRateUsd: 420 },
        ],
        breakfastHours: '7:00 AM to 10:30 AM daily in the glass conservatory',
        checkInTime: '3:00 PM (late arrival supported 24/7)',
      };
    }

    if (name === 'createReservation') {
      const roomRaw = String(args.roomType ?? 'Standard King');
      const roomType: HotelReservation['roomType'] =
        roomRaw.toLowerCase().includes('suite')
          ? 'Harbor Suite'
          : roomRaw.toLowerCase().includes('queen')
            ? 'Courtyard Queen'
            : 'Standard King';
      const rate = roomType === 'Harbor Suite' ? 420 : roomType === 'Courtyard Queen' ? 210 : 245;
      const nights = Math.min(30, Math.max(1, Math.round(Number(args.nights ?? 1) || 1)));

      const reservation: HotelReservation = {
        id: `res_${crypto.randomUUID().slice(0, 8)}`,
        confirmationCode: shortCode('VP'),
        callId,
        guestName: String(args.guestName ?? 'Valued Guest').slice(0, 120),
        roomType,
        checkInDate: String(args.checkInDate ?? 'Upcoming stay').slice(0, 60),
        nights,
        specialRequest: String(args.specialRequest ?? 'None noted').slice(0, 200),
        nightlyRateUsd: rate,
        status: 'confirmed',
        createdAt: nowIso(),
      };

      this.db
        .prepare(`
          INSERT INTO reservations (
            id, confirmation_code, call_id, guest_name, room_type, check_in_date,
            nights, special_request, nightly_rate_usd, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          reservation.id,
          reservation.confirmationCode,
          reservation.callId,
          reservation.guestName,
          reservation.roomType,
          reservation.checkInDate,
          reservation.nights,
          reservation.specialRequest,
          reservation.nightlyRateUsd,
          reservation.status,
          reservation.createdAt
        );

      this.broadcastEvent({ type: 'reservation:upserted', payload: { ...reservation } });
      return {
        ok: true,
        confirmationCode: reservation.confirmationCode,
        roomType: reservation.roomType,
        nights: reservation.nights,
        nightlyRateUsd: reservation.nightlyRateUsd,
        totalUsd: reservation.nights * reservation.nightlyRateUsd,
      };
    }

    if (name === 'recordLighthouseClue') {
      const categoryRaw = String(args.category ?? 'clue').toLowerCase();
      const category: LighthouseLogEntry['category'] =
        categoryRaw === 'weather' || categoryRaw === 'vessel' || categoryRaw === 'foghorn' || categoryRaw === 'clue'
          ? categoryRaw
          : 'clue';
      const entry = this.insertLighthouseLog({
        callId,
        category,
        title: String(args.title ?? 'Station Log Entry').slice(0, 120),
        detail: String(args.detail ?? '').slice(0, 280),
      });
      return { ok: true, entryId: entry.id, logged: entry.title };
    }

    if (name === 'toggleFoghorn') {
      const active = Boolean(args.active);
      const current = this.getLighthouseState();
      const next: LighthouseState = {
        ...current,
        foghornActive: active,
        conditionSummary: active
          ? 'Steam foghorn sounding two low blasts every twenty seconds.'
          : 'Foghorn silenced; listening for bell or VHF traffic.',
      };
      this.saveLighthouseState(next);
      this.insertLighthouseLog({
        callId,
        category: 'foghorn',
        title: active ? 'Foghorn Engaged' : 'Foghorn Silenced',
        detail: String(
          args.reason ?? (active ? 'Requested by caller for vessel bearing.' : 'Cleared by caller.')
        ).slice(0, 200),
      });
      return { ok: true, foghornActive: active };
    }

    if (name === 'updateSeaCondition') {
      const current = this.getLighthouseState();
      const visibility = Number(args.visibilityMeters);
      const wind = Number(args.windKnots);
      const next: LighthouseState = {
        ...current,
        visibilityMeters:
          Number.isFinite(visibility) && visibility > 0
            ? Math.min(10000, Math.round(visibility))
            : current.visibilityMeters,
        windKnots:
          Number.isFinite(wind) && wind >= 0 ? Math.min(140, Math.round(wind)) : current.windKnots,
        conditionSummary: String(args.summary ?? current.conditionSummary).slice(0, 200),
      };
      this.saveLighthouseState(next);
      return { ok: true, state: { ...next } };
    }

    return { ok: false, error: `Unknown tool: ${name}` };
  }

  private insertLighthouseLog(params: {
    callId: string;
    category: LighthouseLogEntry['category'];
    title: string;
    detail: string;
  }): LighthouseLogEntry {
    const entry: LighthouseLogEntry = {
      id: `log_${crypto.randomUUID().slice(0, 8)}`,
      callId: params.callId,
      category: params.category,
      title: params.title,
      detail: params.detail,
      createdAt: nowIso(),
    };
    this.db
      .prepare(`
        INSERT INTO lighthouse_logs (id, call_id, category, title, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(entry.id, entry.callId, entry.category, entry.title, entry.detail, entry.createdAt);

    this.broadcastEvent({ type: 'lighthouse:log', payload: { ...entry } });
    return entry;
  }

  updateTicketStatusById(
    id: string,
    status: DispatchTicket['status']
  ): { ticket: DispatchTicket; changed: boolean } | null {
    const result = this.db
      .prepare('UPDATE tickets SET status = ? WHERE id = ? AND status <> ?')
      .run(status, id, status);
    if (Number(result.changes) === 0) {
      const exists = this.db.prepare('SELECT 1 AS found FROM tickets WHERE id = ?').get(id);
      if (!exists) return null;
      const unchanged = this.listTickets().find((ticket) => ticket.id === id);
      return unchanged ? { ticket: unchanged, changed: false } : null;
    }
    const updated = this.listTickets().find((t) => t.id === id) ?? null;
    if (!updated) return null;
    this.broadcastEvent({ type: 'ticket:upserted', payload: { ...updated } });
    return { ticket: updated, changed: true };
  }

  toggleFoghornDirect(active: boolean): LighthouseState {
    const current = this.getLighthouseState();
    const next: LighthouseState = {
      ...current,
      foghornActive: active,
      conditionSummary: active
        ? 'Steam foghorn sounding manually from the console.'
        : 'Foghorn silenced manually from the console.',
    };
    this.saveLighthouseState(next);
    return next;
  }

  deleteActionRecord(kind: string, id: string): boolean {
    if (kind === 'ticket') {
      const result = this.db.prepare('DELETE FROM tickets WHERE id = ?').run(id);
      if (Number(result.changes) > 0) {
        this.broadcastEvent({ type: 'ticket:deleted', payload: { id } });
        return true;
      }
      return false;
    }
    if (kind === 'reservation') {
      const result = this.db.prepare('DELETE FROM reservations WHERE id = ?').run(id);
      if (Number(result.changes) > 0) {
        this.broadcastEvent({ type: 'reservation:deleted', payload: { id } });
        return true;
      }
      return false;
    }
    if (kind === 'log') {
      const result = this.db.prepare('DELETE FROM lighthouse_logs WHERE id = ?').run(id);
      if (Number(result.changes) > 0) {
        this.broadcastEvent({ type: 'lighthouse:log_deleted', payload: { id } });
        return true;
      }
      return false;
    }
    return false;
  }
}
