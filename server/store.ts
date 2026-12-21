import crypto from 'node:crypto';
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

const listeners = new Set<EventListener>();

const agents = new Map<string, VoiceAgent>(
  DEFAULT_AGENTS.map((agent) => [agent.id, { ...agent }])
);

const calls = new Map<string, CallSession>();
const tickets = new Map<string, DispatchTicket>();
const reservations = new Map<string, HotelReservation>();
const lighthouseLogs: LighthouseLogEntry[] = [];

let lighthouseState: LighthouseState = {
  foghornActive: false,
  visibilityMeters: 180,
  windKnots: 31,
  lampRotationRpm: 4,
  conditionSummary: 'Thick advection fog rolling east; green flare reported off western shoal.',
};

const DISPATCH_UNITS = [
  'Unit 04 · Heavy Tow',
  'Unit 11 · Rapid Assist',
  'Unit 07 · Utility Van',
  'Unit 19 · Harbor Rescue',
];

function nowIso(): string {
  return new Date().toISOString();
}

function shortCode(prefix: string): string {
  const num = crypto.randomInt(1000, 9999);
  return `${prefix}-${num}`;
}

export function subscribeEvents(listener: EventListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function broadcastEvent(event: ServerEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {
      // Ignore closed listener failures
    }
  }
}

export function getSnapshot(): AppStateSnapshot {
  return {
    agents: Array.from(agents.values()),
    calls: Array.from(calls.values()).sort(
      (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
    ),
    tickets: Array.from(tickets.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    ),
    reservations: Array.from(reservations.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    ),
    lighthouseLogs: [...lighthouseLogs].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    ),
    lighthouseState: { ...lighthouseState },
  };
}

export function listAgents(): VoiceAgent[] {
  return Array.from(agents.values());
}

export function getAgent(id?: string | null): VoiceAgent {
  if (id && agents.has(id)) {
    return agents.get(id)!;
  }
  return agents.get('harborline-dispatch') ?? Array.from(agents.values())[0];
}

export function upsertAgent(agent: VoiceAgent): VoiceAgent {
  const stored: VoiceAgent = { ...agent };
  agents.set(stored.id, stored);
  broadcastEvent({ type: 'agent:updated', payload: stored });
  return stored;
}

export function deleteAgent(id: string): boolean {
  const existing = agents.get(id);
  if (!existing || !existing.isCustom) return false;
  agents.delete(id);
  broadcastEvent({ type: 'agent:deleted', payload: { id } });
  return true;
}

export function createCallSession(params: {
  id?: string;
  agentId: string;
  source: CallSource;
  fromNumber?: string;
  twilioCallSid?: string;
  includeGreeting?: boolean;
}): CallSession {
  const agent = getAgent(params.agentId);
  const id = params.id ?? `call_${crypto.randomUUID().slice(0, 8)}`;
  const startedAt = nowIso();
  const messages: TranscriptMessage[] = [];

  if (params.includeGreeting !== false && agent.greeting) {
    messages.push({
      id: `msg_${crypto.randomUUID().slice(0, 8)}`,
      speaker: 'agent',
      text: agent.greeting,
      timestamp: startedAt,
    });
  }

  const session: CallSession = {
    id,
    agentId: agent.id,
    agentName: agent.name,
    source: params.source,
    status: 'active',
    fromNumber: params.fromNumber,
    twilioCallSid: params.twilioCallSid,
    startedAt,
    durationSec: 0,
    avgLatencyMs: null,
    toolCallCount: 0,
    messages,
  };

  calls.set(session.id, session);
  broadcastEvent({ type: 'call:updated', payload: cloneCall(session) });
  return session;
}

export function getCallSession(id: string): CallSession | undefined {
  return calls.get(id);
}

export function appendCallMessage(
  callId: string,
  entry: Omit<TranscriptMessage, 'id' | 'timestamp'>
): TranscriptMessage | null {
  const session = calls.get(callId);
  if (!session) return null;

  const message: TranscriptMessage = {
    id: `msg_${crypto.randomUUID().slice(0, 8)}`,
    timestamp: nowIso(),
    ...entry,
  };

  session.messages.push(message);
  session.durationSec = Math.max(
    1,
    Math.round((Date.now() - new Date(session.startedAt).getTime()) / 1000)
  );

  if (entry.speaker === 'tool') {
    session.toolCallCount += 1;
  }

  const latencies = session.messages
    .map((m) => m.latencyMs)
    .filter((n): n is number => typeof n === 'number' && n > 0);
  if (latencies.length > 0) {
    session.avgLatencyMs = Math.round(
      latencies.reduce((acc, v) => acc + v, 0) / latencies.length
    );
  }

  broadcastEvent({ type: 'call:updated', payload: cloneCall(session) });
  return message;
}

export function endCallSession(callId: string, status: 'completed' | 'failed' = 'completed'): CallSession | null {
  const session = calls.get(callId);
  if (!session) return null;
  session.status = status;
  session.endedAt = nowIso();
  session.durationSec = Math.max(
    1,
    Math.round((new Date(session.endedAt).getTime() - new Date(session.startedAt).getTime()) / 1000)
  );
  broadcastEvent({ type: 'call:updated', payload: cloneCall(session) });
  return session;
}

function cloneCall(session: CallSession): CallSession {
  return {
    ...session,
    messages: session.messages.map((m) => ({ ...m })),
  };
}

export function executeToolAction(
  callId: string,
  name: string,
  args: Record<string, unknown>
): Record<string, unknown> {
  if (name === 'dispatchUnit') {
    const severityRaw = String(args.severity ?? 'priority').toLowerCase();
    const severity: DispatchTicket['severity'] =
      severityRaw === 'urgent' || severityRaw === 'routine' || severityRaw === 'priority'
        ? severityRaw
        : 'priority';

    const assignedUnit =
      DISPATCH_UNITS[tickets.size % DISPATCH_UNITS.length];
    const etaMinutes = severity === 'urgent' ? 11 : severity === 'priority' ? 18 : 29;

    const ticket: DispatchTicket = {
      id: `tkt_${crypto.randomUUID().slice(0, 8)}`,
      code: shortCode('HD'),
      callId,
      callerIssue: String(args.issue ?? 'Roadside assistance requested').slice(0, 220),
      location: String(args.location ?? 'Location pending verification').slice(0, 180),
      vehicleOrUnit: String(args.vehicle ?? 'Standard vehicle').slice(0, 120),
      severity,
      assignedUnit,
      etaMinutes,
      status: 'dispatched',
      createdAt: nowIso(),
    };
    tickets.set(ticket.id, ticket);
    broadcastEvent({ type: 'ticket:upserted', payload: { ...ticket } });
    return {
      ok: true,
      confirmationCode: ticket.code,
      assignedUnit: ticket.assignedUnit,
      etaMinutes: ticket.etaMinutes,
      status: ticket.status,
    };
  }

  if (name === 'updateTicketStatus') {
    const targetCode = String(args.code ?? '').trim().toUpperCase();
    const nextStatusRaw = String(args.status ?? 'en_route').toLowerCase();
    const nextStatus: DispatchTicket['status'] =
      nextStatusRaw === 'resolved' || nextStatusRaw === 'en_route' || nextStatusRaw === 'dispatched'
        ? nextStatusRaw
        : 'en_route';

    const match =
      Array.from(tickets.values()).find((t) => t.code.toUpperCase() === targetCode) ??
      Array.from(tickets.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      )[0];

    if (!match) {
      return { ok: false, error: 'No open dispatch ticket found to update.' };
    }

    match.status = nextStatus;
    broadcastEvent({ type: 'ticket:upserted', payload: { ...match } });
    return {
      ok: true,
      confirmationCode: match.code,
      status: match.status,
      assignedUnit: match.assignedUnit,
    };
  }

  if (name === 'checkAvailability') {
    const roomType = String(args.roomType ?? 'all');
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
    reservations.set(reservation.id, reservation);
    broadcastEvent({ type: 'reservation:upserted', payload: { ...reservation } });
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
    const entry: LighthouseLogEntry = {
      id: `log_${crypto.randomUUID().slice(0, 8)}`,
      callId,
      category,
      title: String(args.title ?? 'Station Log Entry').slice(0, 120),
      detail: String(args.detail ?? '').slice(0, 280),
      createdAt: nowIso(),
    };
    lighthouseLogs.unshift(entry);
    if (lighthouseLogs.length > 40) lighthouseLogs.length = 40;
    broadcastEvent({ type: 'lighthouse:log', payload: { ...entry } });
    return { ok: true, entryId: entry.id, logged: entry.title };
  }

  if (name === 'toggleFoghorn') {
    const active = Boolean(args.active);
    lighthouseState = {
      ...lighthouseState,
      foghornActive: active,
      conditionSummary: active
        ? 'Steam foghorn sounding two low blasts every twenty seconds.'
        : 'Foghorn silenced; listening for bell or VHF traffic.',
    };
    const entry: LighthouseLogEntry = {
      id: `log_${crypto.randomUUID().slice(0, 8)}`,
      callId,
      category: 'foghorn',
      title: active ? 'Foghorn Engaged' : 'Foghorn Silenced',
      detail: String(args.reason ?? (active ? 'Requested by caller for vessel bearing.' : 'Cleared by caller.')).slice(0, 200),
      createdAt: nowIso(),
    };
    lighthouseLogs.unshift(entry);
    broadcastEvent({ type: 'lighthouse:state', payload: { ...lighthouseState } });
    broadcastEvent({ type: 'lighthouse:log', payload: { ...entry } });
    return { ok: true, foghornActive: active };
  }

  if (name === 'updateSeaCondition') {
    const visibility = Number(args.visibilityMeters);
    const wind = Number(args.windKnots);
    lighthouseState = {
      ...lighthouseState,
      visibilityMeters: Number.isFinite(visibility) && visibility > 0 ? Math.min(10000, Math.round(visibility)) : lighthouseState.visibilityMeters,
      windKnots: Number.isFinite(wind) && wind >= 0 ? Math.min(140, Math.round(wind)) : lighthouseState.windKnots,
      conditionSummary: String(args.summary ?? lighthouseState.conditionSummary).slice(0, 200),
    };
    broadcastEvent({ type: 'lighthouse:state', payload: { ...lighthouseState } });
    return { ok: true, state: { ...lighthouseState } };
  }

  return { ok: false, error: `Unknown tool: ${name}` };
}

export function updateTicketStatusById(id: string, status: DispatchTicket['status']): DispatchTicket | null {
  const existing = tickets.get(id);
  if (!existing) return null;
  existing.status = status;
  broadcastEvent({ type: 'ticket:upserted', payload: { ...existing } });
  return existing;
}

export function toggleFoghornDirect(active: boolean): LighthouseState {
  lighthouseState = {
    ...lighthouseState,
    foghornActive: active,
    conditionSummary: active
      ? 'Steam foghorn sounding manually from the console.'
      : 'Foghorn silenced manually from the console.',
  };
  broadcastEvent({ type: 'lighthouse:state', payload: { ...lighthouseState } });
  return { ...lighthouseState };
}

export function deleteActionRecord(kind: string, id: string): boolean {
  if (kind === 'ticket') {
    const ok = tickets.delete(id);
    if (ok) broadcastEvent({ type: 'ticket:deleted', payload: { id } });
    return ok;
  }
  if (kind === 'reservation') {
    const ok = reservations.delete(id);
    if (ok) broadcastEvent({ type: 'reservation:deleted', payload: { id } });
    return ok;
  }
  if (kind === 'log') {
    const idx = lighthouseLogs.findIndex((item) => item.id === id);
    if (idx === -1) return false;
    lighthouseLogs.splice(idx, 1);
    broadcastEvent({ type: 'lighthouse:log_deleted', payload: { id } });
    return true;
  }
  return false;
}
