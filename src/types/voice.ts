export type AgentTrack = 'track-1' | 'track-2';

export type GeminiVoiceName =
  | 'Zephyr'
  | 'Puck'
  | 'Charon'
  | 'Kore'
  | 'Fenrir'
  | 'Aoede';

export type CallSource = 'live-mic' | 'relay-sim' | 'twilio-phone';

export type CallStatus = 'active' | 'completed' | 'failed';

export interface VoiceAgent {
  id: string;
  name: string;
  role: string;
  track: AgentTrack;
  trackLabel: string;
  description: string;
  greeting: string;
  systemPrompt: string;
  voice: GeminiVoiceName;
  ttsModel: 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts';
  twilioVoice: string;
  language: string;
  voiceStyle: string;
  avatarUrl: string;
  phoneLabel: string;
  starterPrompts: string[];
  toolNames: string[];
  isCustom?: boolean;
}

export interface TranscriptMessage {
  id: string;
  speaker: 'caller' | 'agent' | 'tool';
  text: string;
  timestamp: string;
  latencyMs?: number;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolResult?: Record<string, unknown>;
}

export interface CallSession {
  id: string;
  agentId: string;
  agentName: string;
  source: CallSource;
  status: CallStatus;
  fromNumber?: string;
  twilioCallSid?: string;
  startedAt: string;
  endedAt?: string;
  durationSec: number;
  avgLatencyMs: number | null;
  toolCallCount: number;
  messages: TranscriptMessage[];
}

export interface DispatchTicket {
  id: string;
  code: string;
  callId: string;
  callerIssue: string;
  location: string;
  vehicleOrUnit: string;
  severity: 'routine' | 'priority' | 'urgent';
  assignedUnit: string;
  etaMinutes: number;
  status: 'dispatched' | 'en_route' | 'resolved';
  executionMode: 'simulated';
  createdAt: string;
}

export interface HotelReservation {
  id: string;
  confirmationCode: string;
  callId: string;
  guestName: string;
  roomType: 'Standard King' | 'Courtyard Queen' | 'Harbor Suite';
  checkInDate: string;
  nights: number;
  specialRequest: string;
  nightlyRateUsd: number;
  status: 'confirmed' | 'modified' | 'cancelled';
  createdAt: string;
}

export interface LighthouseLogEntry {
  id: string;
  callId: string;
  category: 'clue' | 'weather' | 'foghorn' | 'vessel';
  title: string;
  detail: string;
  createdAt: string;
}

export interface LighthouseState {
  foghornActive: boolean;
  visibilityMeters: number;
  windKnots: number;
  lampRotationRpm: number;
  conditionSummary: string;
}

export interface AppStateSnapshot {
  agents: VoiceAgent[];
  calls: CallSession[];
  tickets: DispatchTicket[];
  reservations: HotelReservation[];
  lighthouseLogs: LighthouseLogEntry[];
  lighthouseState: LighthouseState;
}

export interface ServerHealth {
  ok: boolean;
  geminiConfigured: boolean;
  twilioConfigured: boolean;
  twilioPhoneNumber: string | null;
  appUrl: string;
  voiceWebhookUrl: string;
  statusWebhookUrl: string;
  relayWsUrl: string;
  mediaWsUrl: string;
  outboundCallsEnabled?: boolean;
  destinationRestricted?: boolean;
  allowlistCount?: number;
  signatureVerificationEnforced?: boolean;
}

export interface HackathonDraft {
  kind: 'description' | 'video-script' | 'architecture';
  title: string;
  content: string;
  generatedAt: string;
}

export type ServerEvent =
  | { type: 'state:snapshot'; payload: AppStateSnapshot }
  | { type: 'call:updated'; payload: CallSession }
  | { type: 'agent:updated'; payload: VoiceAgent }
  | { type: 'agent:deleted'; payload: { id: string } }
  | { type: 'ticket:upserted'; payload: DispatchTicket }
  | { type: 'ticket:deleted'; payload: { id: string } }
  | { type: 'reservation:upserted'; payload: HotelReservation }
  | { type: 'reservation:deleted'; payload: { id: string } }
  | { type: 'lighthouse:log'; payload: LighthouseLogEntry }
  | { type: 'lighthouse:log_deleted'; payload: { id: string } }
  | { type: 'lighthouse:state'; payload: LighthouseState };
