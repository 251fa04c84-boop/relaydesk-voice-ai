import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  Send,
  Square,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  CallSession,
  DispatchTicket,
  HotelReservation,
  LighthouseLogEntry,
  LighthouseState,
  VoiceAgent,
} from '../types/voice.ts';
import {
  GaplessPcmPlayer,
  playBase64Wav,
  startMicPcmCapture,
} from '../lib/audio.ts';

interface LiveConsoleViewProps {
  agent: VoiceAgent;
  activeCall: CallSession | null;
  tickets: DispatchTicket[];
  reservations: HotelReservation[];
  lighthouseLogs: LighthouseLogEntry[];
  lighthouseState: LighthouseState;
  apiFetch: (input: string, init?: RequestInit) => Promise<Response>;
  getWsTicket: (purpose: 'events' | 'live') => Promise<string | null>;
  onStartRelayCall: () => Promise<CallSession | null>;
  onEndCall: (callId: string) => Promise<void>;
  onUpdateTicketStatus: (id: string, status: DispatchTicket['status']) => Promise<void>;
  onToggleFoghorn: (active: boolean) => Promise<void>;
  onDeleteAction: (kind: 'ticket' | 'reservation' | 'log', id: string) => Promise<void>;
  onRegisterLiveCallId: (callId: string) => void;
  startTriggerCount: number;
  endTriggerCount: number;
}

type ConsoleMode = 'live-mic' | 'relay-turn';

function formatClock(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function LiveConsoleView({
  agent,
  activeCall,
  tickets,
  reservations,
  lighthouseLogs,
  lighthouseState,
  apiFetch,
  getWsTicket,
  onStartRelayCall,
  onEndCall,
  onUpdateTicketStatus,
  onToggleFoghorn,
  onDeleteAction,
  onRegisterLiveCallId,
  startTriggerCount,
  endTriggerCount,
}: LiveConsoleViewProps) {
  const [mode, setMode] = useState<ConsoleMode>('relay-turn');
  const [turnProvider, setTurnProvider] = useState<'simulation' | 'gemini' | 'custom' | null>(null);
  const [liveStatus, setLiveStatus] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isMuted, setIsMuted] = useState(false);
  const [speakReplies, setSpeakReplies] = useState(true);
  const [isSendingTurn, setIsSendingTurn] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [interimCaller, setInterimCaller] = useState('');
  const [interimAgent, setInterimAgent] = useState('');
  const [audioLevel, setAudioLevel] = useState(0);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [imgFailed, setImgFailed] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const micRef = useRef<{ stop: () => void } | null>(null);
  const playerRef = useRef<GaplessPcmPlayer | null>(null);
  const mutedRef = useRef(false);
  const startingRef = useRef(false);
  const sessionAttemptRef = useRef(0);
  const activeGenerationRef = useRef(1);
  const activeWavRef = useRef<HTMLAudioElement | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const prevStartTrigger = useRef(startTriggerCount);
  const prevEndTrigger = useRef(endTriggerCount);
  const prevAgentIdRef = useRef(agent.id);

  mutedRef.current = isMuted;

  const isCallActive = liveStatus === 'connected' || liveStatus === 'connecting' || Boolean(activeCall && activeCall.status === 'active');

  useEffect(() => {
    setImgFailed(false);
  }, [agent.avatarUrl]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [activeCall?.messages.length, interimCaller, interimAgent]);

  useEffect(() => {
    if (!isCallActive) {
      setElapsedSec(0);
      return;
    }
    const baseTime = activeCall?.startedAt ? new Date(activeCall.startedAt).getTime() : Date.now();
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - baseTime) / 1000)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [isCallActive, activeCall?.startedAt]);

  // Clean up on unmount
  useEffect(() => {
    return () => {
      stopLiveMicSession();
      activeWavRef.current?.pause();
    };
  }, []);

  // Stop any live session if operator switches to a different agent
  useEffect(() => {
    if (prevAgentIdRef.current !== agent.id) {
      prevAgentIdRef.current = agent.id;
      if (wsRef.current || micRef.current || startingRef.current) {
        stopLiveMicSession();
        setErrorMsg(null);
      }
    }
  }, [agent.id]);

  const stopLiveMicSession = (nextStatus: 'idle' | 'error' = 'idle') => {
    sessionAttemptRef.current += 1;
    startingRef.current = false;
    activeGenerationRef.current += 1;

    micRef.current?.stop();
    micRef.current = null;

    playerRef.current?.dispose();
    playerRef.current = null;

    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    }

    setInterimCaller('');
    setInterimAgent('');
    setAudioLevel(0);
    setLiveStatus(nextStatus);
  };

  const formatMicError = (err: unknown): string => {
    const name = err instanceof Error ? err.name : '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'Microphone access was denied. Allow mic access in browser settings or switch to Relay Turn + TTS mode.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'No microphone was found on this device. Connect a mic or switch to Relay Turn + TTS mode.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'Microphone is busy in another app or tab. Close it and retry, or use Relay Turn + TTS mode.';
    }
    if (name === 'SecurityError' || name === 'NotSupportedError') {
      return 'Live microphone capture requires a secure browser context (HTTPS or localhost). Switch to Relay Turn + TTS mode.';
    }
    return 'Could not start microphone audio. Switch to Relay Turn + TTS mode to test right away.';
  };

  const handleInterruptLive = () => {
    activeGenerationRef.current += 1;
    playerRef.current?.interrupt();
    setInterimAgent('');
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'interrupt' }));
    }
  };

  const handleStartLiveMic = async () => {
    // Prevent duplicate live sessions from rapid clicks or overlapping triggers
    if (startingRef.current || wsRef.current) {
      return;
    }
    startingRef.current = true;
    const attemptId = ++sessionAttemptRef.current;
    activeGenerationRef.current = 1;
    setErrorMsg(null);
    setLiveStatus('connecting');

    let localMic: { stop: () => void } | null = null;
    let localPlayer: GaplessPcmPlayer | null = null;

    try {
      localPlayer = new GaplessPcmPlayer((lvl) => setAudioLevel(lvl));
      playerRef.current = localPlayer;

      localMic = await startMicPcmCapture({
        isMutedRef: mutedRef,
        onChunk: (base64Pcm, rms) => {
          if (attemptId !== sessionAttemptRef.current) return;
          if (mutedRef.current) {
            if (!playerRef.current?.hasQueuedAudio()) setAudioLevel(0);
            return;
          }
          if (rms > 0.04) setAudioLevel(rms);
          if (base64Pcm && wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ type: 'audio', data: base64Pcm }));
          }
        },
      });

      // User ended call, switched agents, or unmounted while mic permission prompt was open
      if (attemptId !== sessionAttemptRef.current) {
        localMic.stop();
        localPlayer.dispose();
        return;
      }
      micRef.current = localMic;

      const ticket = await getWsTicket('live');
      if (attemptId !== sessionAttemptRef.current) {
        localMic.stop();
        localPlayer.dispose();
        return;
      }
      if (!ticket) {
        stopLiveMicSession('error');
        setErrorMsg('Session expired. Sign in again to start a live microphone call.');
        return;
      }

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const resumeCallId = activeCall?.status === 'active' && activeCall.source === 'live-mic' && activeCall.agentId === agent.id
        ? `&callId=${encodeURIComponent(activeCall.id)}`
        : '';
      const ws = new WebSocket(
        `${proto}//${window.location.host}/ws/live?agentId=${encodeURIComponent(agent.id)}&ticket=${encodeURIComponent(ticket)}${resumeCallId}`
      );
      wsRef.current = ws;

      ws.onmessage = (event) => {
        if (wsRef.current !== ws) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(event.data as string) as Record<string, unknown>;
        } catch {
          return;
        }

        const msgGen = typeof msg.generation === 'number' ? msg.generation : undefined;

        if (msg.type === 'session' && typeof msg.callId === 'string') {
          if (msgGen !== undefined) activeGenerationRef.current = msgGen;
          onRegisterLiveCallId(msg.callId);
        } else if (msg.type === 'ready') {
          if (msgGen !== undefined) activeGenerationRef.current = Math.max(activeGenerationRef.current, msgGen);
          startingRef.current = false;
          setLiveStatus('connected');
        } else if (msg.type === 'audio' && typeof msg.data === 'string') {
          // Drop stale audio belonging to an interrupted/superseded turn
          if (msgGen !== undefined && msgGen < activeGenerationRef.current) return;
          if (msgGen !== undefined && msgGen > activeGenerationRef.current) {
            activeGenerationRef.current = msgGen;
          }
          localPlayer?.enqueueBase64Pcm(msg.data);
        } else if (msg.type === 'inputTranscript' && typeof msg.text === 'string') {
          setInterimCaller(msg.text);
        } else if (msg.type === 'outputTranscript' && typeof msg.text === 'string') {
          if (msgGen !== undefined && msgGen < activeGenerationRef.current) return;
          if (msgGen !== undefined && msgGen > activeGenerationRef.current) {
            activeGenerationRef.current = msgGen;
          }
          setInterimAgent(msg.text);
        } else if (msg.type === 'interrupted') {
          if (msgGen !== undefined) {
            activeGenerationRef.current = Math.max(activeGenerationRef.current, msgGen);
          } else {
            activeGenerationRef.current += 1;
          }
          localPlayer?.interrupt();
          setInterimAgent('');
        } else if (msg.type === 'turnComplete') {
          if (msgGen !== undefined) {
            activeGenerationRef.current = Math.max(activeGenerationRef.current, msgGen);
          }
          setInterimCaller('');
          setInterimAgent('');
        } else if (msg.type === 'closed') {
          stopLiveMicSession('idle');
        } else if (msg.type === 'error' && typeof msg.message === 'string') {
          setErrorMsg(msg.message);
          // Non-fatal invalid chunk warning shouldn't kill an otherwise healthy call
          if (msg.code !== 'invalid_audio' && msg.code !== 'invalid_message') {
            stopLiveMicSession('error');
          }
        }
      };

      ws.onerror = () => {
        if (wsRef.current !== ws) return;
        setErrorMsg('Could not open the live voice socket. You can also test via Relay Turn mode.');
        stopLiveMicSession('error');
      };

      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        setLiveStatus((prev) => (prev === 'error' ? 'error' : 'idle'));
        startingRef.current = false;
        wsRef.current = null;
        micRef.current?.stop();
        micRef.current = null;
        playerRef.current?.dispose();
        playerRef.current = null;
        setInterimCaller('');
        setInterimAgent('');
        setAudioLevel(0);
      };
    } catch (err) {
      if (attemptId === sessionAttemptRef.current) {
        stopLiveMicSession('error');
        setErrorMsg(formatMicError(err));
      } else {
        localMic?.stop();
        localPlayer?.dispose();
      }
    }
  };

  const handleStartCall = async () => {
    setErrorMsg(null);
    if (mode === 'live-mic') {
      await handleStartLiveMic();
    } else {
      const created = await onStartRelayCall();
      if (created && speakReplies) {
        try {
          const ttsRes = await apiFetch('/api/tts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: agent.greeting,
              voice: agent.voice,
              style: agent.voiceStyle,
              model: agent.ttsModel,
            }),
          });
          if (ttsRes.ok) {
            const payload = (await ttsRes.json()) as { base64Wav?: string };
            if (payload.base64Wav) {
              activeWavRef.current?.pause();
              activeWavRef.current = await playBase64Wav(payload.base64Wav);
            }
          }
        } catch {
          // Greeting stays readable in transcript
        }
      }
    }
  };

  const handleHangUp = async () => {
    activeWavRef.current?.pause();
    if (wsRef.current || liveStatus === 'connected' || liveStatus === 'connecting') {
      stopLiveMicSession();
    }
    if (activeCall && activeCall.status === 'active') {
      await onEndCall(activeCall.id);
    }
  };

  // Wire header CTA triggers
  useEffect(() => {
    if (startTriggerCount !== prevStartTrigger.current) {
      prevStartTrigger.current = startTriggerCount;
      void handleStartCall();
    }
  }, [startTriggerCount]);

  useEffect(() => {
    if (endTriggerCount !== prevEndTrigger.current) {
      prevEndTrigger.current = endTriggerCount;
      void handleHangUp();
    }
  }, [endTriggerCount]);

  const handleSendTextTurn = async (textOverride?: string) => {
    const text = (textOverride ?? draftText).trim();
    if (!text || isSendingTurn) return;
    setErrorMsg(null);
    setDraftText('');

    // If inside an active Gemini Live session, interrupt any queued speech before injecting text
    if (liveStatus === 'connected' && wsRef.current?.readyState === WebSocket.OPEN) {
      activeGenerationRef.current += 1;
      playerRef.current?.interrupt();
      setInterimAgent('');
      wsRef.current.send(JSON.stringify({ type: 'text', text }));
      return;
    }

    setIsSendingTurn(true);
    try {
      const response = await apiFetch('/api/relay/turn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: agent.id,
          callId: activeCall?.status === 'active' ? activeCall.id : undefined,
          text,
          synthesize: speakReplies,
        }),
      });
      const data = (await response.json()) as {
        callId?: string;
        error?: string;
        audio?: { base64Wav: string } | null;
        provider?: 'simulation' | 'gemini' | 'custom';
      };
      if (!response.ok) {
        setErrorMsg(data.error || 'Could not process voice turn.');
        return;
      }
      if (data.provider) setTurnProvider(data.provider);
      if (data.callId) {
        onRegisterLiveCallId(data.callId);
      }
      if (data.audio?.base64Wav && speakReplies) {
        activeWavRef.current?.pause();
        activeWavRef.current = await playBase64Wav(data.audio.base64Wav);
      }
    } catch {
      setErrorMsg('Network error reaching the RelayDesk server.');
    } finally {
      setIsSendingTurn(false);
    }
  };

  const bars = Array.from({ length: 24 }, (_, idx) => {
    const center = 11.5;
    const dist = Math.abs(idx - center) / center;
    const envelope = Math.max(0.18, 1 - dist * 0.72);
    const activeHeight = isCallActive
      ? Math.max(12, Math.min(100, Math.round((audioLevel * 120 + 8) * envelope)))
      : Math.round(10 + envelope * 10);
    return activeHeight;
  });

  const actionCount =
    agent.id === 'hotel-vesper'
      ? reservations.length
      : agent.id === 'lighthouse-marek'
        ? lighthouseLogs.length
        : tickets.length;

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1.45fr)_minmax(340px,1fr)] items-stretch">
      {/* Primary Live Voice Stage */}
      <section className="flex flex-col overflow-hidden rounded-lg border border-[#E2E6EC] bg-white">
        {/* Hardware-inspired Dark Voice Stage */}
        <div className="relative overflow-hidden bg-[#0F172A] px-6 py-6 text-white">
          <img
            src="/src/assets/images/studio_hero_backdrop_1797742203635.jpg"
            alt="Broadcast voice studio microphone desk"
            referrerPolicy="no-referrer"
            className="pointer-events-none absolute inset-0 h-full w-full object-cover opacity-28"
          />
          <div
            className="pointer-events-none absolute inset-0 bg-gradient-to-r from-[#0F172A]/95 via-[#0F172A]/85 to-[#0F172A]/70"
            aria-hidden="true"
          />

          <div className="relative flex flex-col gap-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-4 min-w-0">
                <div className="h-14 w-14 shrink-0 overflow-hidden rounded-full border border-white/15 bg-[#172033]">
                  {imgFailed ? (
                    <div className="flex h-full w-full items-center justify-center text-sm font-semibold text-white/80">
                      {agent.name.slice(0, 2)}
                    </div>
                  ) : (
                    <img
                      src={agent.avatarUrl}
                      alt={agent.name}
                      referrerPolicy="no-referrer"
                      onError={() => setImgFailed(true)}
                      className="h-full w-full object-cover object-top"
                    />
                  )}
                </div>
                <div className="min-w-0">
                  <h2 className="font-display text-xl font-semibold tracking-tight text-white truncate balanced">
                    {agent.name}
                  </h2>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-300">
                    <span>{agent.trackLabel}</span>
                    <span aria-hidden="true">·</span>
                    <span>Voice: {agent.voice}</span>
                    <span aria-hidden="true">·</span>
                    <span>{agent.language}</span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-4 shrink-0">
                <div className="text-right">
                  <div className="font-mono text-lg font-medium text-white tabular-nums">
                    {formatClock(elapsedSec)}
                  </div>
                  <div className="flex items-center justify-end gap-1.5 text-xs text-slate-300">
                    {isCallActive && (
                      <span className="h-1.5 w-1.5 rounded-full bg-[#D92D41]" aria-hidden="true" />
                    )}
                    <span>
                      {liveStatus === 'connecting'
                        ? 'Connecting'
                        : isCallActive
                          ? 'On call'
                          : 'Ready'}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Waveform Display */}
            <div
              aria-label="Live audio level indicator"
              className="flex h-14 items-center justify-center gap-1.5 rounded-md bg-white/[0.04] px-4 border border-white/10"
            >
              {bars.map((pct, idx) => (
                <div
                  key={idx}
                  className="w-1.5 rounded-full transition-transform duration-100"
                  style={{
                    height: '40px',
                    transform: `scaleY(${pct / 100})`,
                    backgroundColor: isCallActive
                      ? idx % 3 === 0
                        ? '#D92D41'
                        : 'rgba(255,255,255,0.82)'
                      : 'rgba(255,255,255,0.22)',
                  }}
                />
              ))}
            </div>

            {/* Mode Switch & Call Controls */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div
                role="tablist"
                aria-label="Voice transport mode"
                className="flex items-center gap-1 rounded-md bg-white/[0.08] p-1"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'live-mic'}
                  disabled={isCallActive}
                  onClick={() => setMode('live-mic')}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 ${
                    mode === 'live-mic'
                      ? 'bg-white text-[#0F172A]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Live Microphone
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'relay-turn'}
                  disabled={isCallActive}
                  onClick={() => setMode('relay-turn')}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 disabled:opacity-60 ${
                    mode === 'relay-turn'
                      ? 'bg-white text-[#0F172A]'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  Relay Turn + TTS
                </button>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {mode === 'relay-turn' && (
                  <span className="text-[11px] text-slate-400" aria-live="polite">
                    {turnProvider ? `Execution: ${turnProvider === 'simulation' ? 'Deterministic simulation' : turnProvider === 'gemini' ? 'Gemini' : 'Custom provider'}` : 'Provider selected by server'}
                  </span>
                )}
                {mode === 'live-mic' && liveStatus === 'connected' && (
                  <>
                    <button
                      type="button"
                      onClick={handleInterruptLive}
                      className="flex min-h-[40px] items-center gap-2 rounded-md border border-white/15 bg-white/[0.06] px-3.5 py-2 text-xs font-medium text-white hover:bg-white/12 transition-colors whitespace-nowrap shrink-0"
                    >
                      <Square className="h-3 w-3" />
                      <span>Interrupt</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsMuted((prev) => !prev)}
                      className="flex min-h-[40px] items-center gap-2 rounded-md border border-white/15 bg-white/[0.06] px-3.5 py-2 text-xs font-medium text-white hover:bg-white/12 transition-colors whitespace-nowrap shrink-0"
                    >
                      {isMuted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
                      <span>{isMuted ? 'Unmute' : 'Mute'}</span>
                    </button>
                  </>
                )}

                {mode === 'relay-turn' && (
                  <button
                    type="button"
                    onClick={() => {
                      if (speakReplies) activeWavRef.current?.pause();
                      setSpeakReplies((prev) => !prev);
                    }}
                    className="flex min-h-[40px] items-center gap-2 rounded-md border border-white/15 bg-white/[0.06] px-3.5 py-2 text-xs font-medium text-white hover:bg-white/12 transition-colors whitespace-nowrap shrink-0"
                  >
                    {speakReplies ? (
                      <Volume2 className="h-3.5 w-3.5" />
                    ) : (
                      <VolumeX className="h-3.5 w-3.5" />
                    )}
                    <span>{speakReplies ? 'Voice On' : 'Voice Off'}</span>
                  </button>
                )}

                {isCallActive ? (
                  <button
                    type="button"
                    onClick={handleHangUp}
                    className="flex min-h-[40px] items-center gap-2 rounded-md bg-[#D92D41] px-4 py-2 text-xs font-semibold text-white hover:bg-[#BE1F33] transition-colors whitespace-nowrap shrink-0"
                  >
                    <PhoneOff className="h-3.5 w-3.5" />
                    <span>End Call</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleStartCall}
                    className="flex min-h-[40px] items-center gap-2 rounded-md bg-[#D92D41] px-4 py-2 text-xs font-semibold text-white hover:bg-[#BE1F33] transition-colors whitespace-nowrap shrink-0"
                  >
                    <Phone className="h-3.5 w-3.5" />
                    <span>Start Call</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

        {errorMsg && (
          <div className="border-b border-[#E2E6EC] bg-[#FEF2F2] px-6 py-3 text-sm text-[#991B1B]">
            {errorMsg}
          </div>
        )}

        {/* Live Transcript Feed */}
        <div className="flex min-h-[340px] flex-1 flex-col justify-between">
          <div className="max-h-[420px] flex-1 overflow-y-auto px-6 py-5 space-y-4">
            {(!activeCall || activeCall.messages.length === 0) && !interimCaller && !interimAgent ? (
              <div className="flex h-full min-h-[240px] flex-col justify-center gap-3 py-6">
                <p className="font-display text-base font-semibold text-[#0F172A]">
                  Place a test call to {agent.name}
                </p>
                <p className="max-w-xl text-sm leading-relaxed text-[#526071]">
                  {agent.description} Use Live Microphone for two-way spoken audio, or pick one of the prompts below to test a ConversationRelay turn with live tool execution.
                </p>
                <div className="pt-2 flex flex-wrap gap-2">
                  {agent.starterPrompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => void handleSendTextTurn(prompt)}
                      className="rounded-md border border-[#E2E6EC] bg-[#F6F7F9] px-3 py-2 text-left text-xs font-medium text-[#0F172A] hover:bg-[#EBEEF3] transition-colors"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                {activeCall?.messages.map((msg) => {
                  if (msg.speaker === 'tool') {
                    return (
                      <div
                        key={msg.id}
                        className="flex flex-wrap items-center justify-between gap-2 border-y border-[#E2E6EC] py-2 text-xs text-[#526071]"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <Check className="h-3.5 w-3.5 shrink-0 text-[#15803D]" />
                          <span className="font-mono font-medium text-[#0F172A]">
                            {msg.toolName}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="truncate">
                            {msg.toolResult
                              ? Object.entries(msg.toolResult)
                                  .filter(([k]) => k !== 'ok')
                                  .slice(0, 3)
                                  .map(([k, v]) => `${k}: ${String(v)}`)
                                  .join(' · ')
                              : msg.text}
                          </span>
                        </div>
                        <span className="font-mono tabular-nums shrink-0">
                          {formatTime(msg.timestamp)}
                        </span>
                      </div>
                    );
                  }

                  const isCaller = msg.speaker === 'caller';
                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col ${isCaller ? 'items-end' : 'items-start'}`}
                    >
                      <div className="mb-1 flex items-center gap-2 text-xs text-[#526071]">
                        <span className="font-medium text-[#0F172A]">
                          {isCaller ? 'Caller' : agent.name}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {formatTime(msg.timestamp)}
                        </span>
                        {typeof msg.latencyMs === 'number' && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {msg.latencyMs} ms
                            </span>
                          </>
                        )}
                      </div>
                      <p
                        className={`max-w-[85%] rounded-md px-4 py-2.5 text-sm leading-relaxed ${
                          isCaller
                            ? 'bg-[#0F172A] text-white'
                            : 'bg-[#F2F4F7] text-[#0F172A]'
                        }`}
                      >
                        {msg.text}
                      </p>
                    </div>
                  );
                })}

                {interimCaller && (
                  <div className="flex flex-col items-end">
                    <div className="mb-1 text-xs text-[#526071]">Caller · speaking</div>
                    <p className="max-w-[85%] rounded-md bg-[#0F172A]/80 px-4 py-2.5 text-sm text-white">
                      {interimCaller}
                    </p>
                  </div>
                )}

                {interimAgent && (
                  <div className="flex flex-col items-start">
                    <div className="mb-1 text-xs text-[#526071]">{agent.name} · speaking</div>
                    <p className="max-w-[85%] rounded-md bg-[#F2F4F7] px-4 py-2.5 text-sm text-[#0F172A]">
                      {interimAgent}
                    </p>
                  </div>
                )}

                {isSendingTurn && (
                  <div className="text-xs text-[#526071]">
                    Waiting for {agent.name} reply…
                  </div>
                )}
              </>
            )}
            <div ref={transcriptEndRef} />
          </div>

          {/* Composer Bar */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendTextTurn();
            }}
            className="border-t border-[#E2E6EC] bg-[#FAFBFD] px-4 py-3"
          >
            <div className="flex items-center gap-2">
              <label htmlFor="caller-prompt-input" className="sr-only">
                Speak or type a caller turn
              </label>
              <input
                id="caller-prompt-input"
                type="text"
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                placeholder={`Say something to ${agent.name}…`}
                className="min-h-[40px] flex-1 rounded-md border border-[#E2E6EC] bg-white px-3.5 text-sm text-[#0F172A] placeholder:text-[#7A8798] focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-[#D92D41]"
              />
              <button
                type="submit"
                disabled={!draftText.trim() || isSendingTurn}
                className="flex min-h-[40px] items-center gap-2 rounded-md bg-[#0F172A] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1E293B] disabled:opacity-45 transition-colors whitespace-nowrap shrink-0"
              >
                <Send className="h-3.5 w-3.5" />
                <span>Send Turn</span>
              </button>
            </div>
            {activeCall && activeCall.messages.length > 0 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                {agent.starterPrompts.slice(0, 2).map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    disabled={isSendingTurn}
                    onClick={() => void handleSendTextTurn(prompt)}
                    className="max-w-full truncate rounded px-2 py-1 text-xs text-[#526071] hover:bg-[#EBEEF3] hover:text-[#0F172A] transition-colors"
                  >
                    Try: {prompt}
                  </button>
                ))}
              </div>
            )}
          </form>
        </div>
      </section>

      {/* Right Rail: Live Action Board */}
      <aside className="flex flex-col rounded-lg border border-[#E2E6EC] bg-white">
        <div className="flex items-center justify-between border-b border-[#E2E6EC] px-6 py-4">
          <div>
            <h3 className="font-display text-base font-semibold text-[#0F172A]">
              {agent.id === 'hotel-vesper'
                ? 'Reservations'
                : agent.id === 'lighthouse-marek'
                  ? 'Station 14 Logbook'
                  : 'Dispatch Board'}
            </h3>
            <p className="mt-0.5 text-xs text-[#526071]">
              {agent.id === 'harborline-dispatch'
                ? 'Local demo records created by simulated turns'
                : 'Records written by agent tools'}
            </p>
          </div>
          <span className="font-mono text-xs text-[#526071] tabular-nums">
            {actionCount}
          </span>
        </div>

        {/* Agent-specific live state panel */}
        {agent.id === 'lighthouse-marek' && (
          <div className="border-b border-[#E2E6EC] bg-[#FAFBFD] px-6 py-4 space-y-3">
            <div className="grid grid-cols-3 gap-3 text-xs">
              <div>
                <div className="text-[#526071]">Visibility</div>
                <div className="mt-0.5 font-mono text-sm font-medium text-[#0F172A] tabular-nums">
                  {lighthouseState.visibilityMeters} m
                </div>
              </div>
              <div>
                <div className="text-[#526071]">Wind</div>
                <div className="mt-0.5 font-mono text-sm font-medium text-[#0F172A] tabular-nums">
                  {lighthouseState.windKnots} kt
                </div>
              </div>
              <div>
                <div className="text-[#526071]">Foghorn</div>
                <div className="mt-0.5 text-sm font-medium text-[#0F172A]">
                  {lighthouseState.foghornActive ? 'Sounding' : 'Silent'}
                </div>
              </div>
            </div>
            <p className="text-xs leading-relaxed text-[#526071]">
              {lighthouseState.conditionSummary}
            </p>
            <button
              type="button"
              onClick={() => void onToggleFoghorn(!lighthouseState.foghornActive)}
              className="min-h-[36px] rounded-md border border-[#E2E6EC] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F2F4F7] transition-colors whitespace-nowrap shrink-0"
            >
              {lighthouseState.foghornActive ? 'Silence Foghorn' : 'Sound Foghorn'}
            </button>
          </div>
        )}

        <div className="flex-1 divide-y divide-[#E2E6EC] overflow-y-auto max-h-[540px]">
          {agent.id === 'hotel-vesper' ? (
            reservations.length === 0 ? (
              <div className="px-6 py-10 text-sm leading-relaxed text-[#526071]">
                No reservations yet. Ask Clara to check availability or book a room during the call and confirmations appear here live.
              </div>
            ) : (
              reservations.map((res) => (
                <div key={res.id} className="px-6 py-4 space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium text-sm text-[#0F172A] truncate">
                        {res.guestName}
                      </div>
                      <div className="text-xs text-[#526071] tabular-nums">
                        <span className="font-mono">{res.confirmationCode}</span> · {res.roomType} · {res.nights}n
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove reservation ${res.confirmationCode}`}
                      onClick={() => void onDeleteAction('reservation', res.id)}
                      className="rounded p-1.5 text-[#7A8798] hover:bg-[#F2F4F7] hover:text-[#0F172A] transition-colors"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="flex items-center justify-between text-xs text-[#526071] tabular-nums">
                    <span>Check-in: {res.checkInDate}</span>
                    <span className="font-mono text-[#0F172A]">
                      ${res.nightlyRateUsd * res.nights}
                    </span>
                  </div>
                  {res.specialRequest && (
                    <div className="text-xs text-[#526071]">
                      Note: {res.specialRequest}
                    </div>
                  )}
                </div>
              ))
            )
          ) : agent.id === 'lighthouse-marek' ? (
            lighthouseLogs.length === 0 ? (
              <div className="px-6 py-10 text-sm leading-relaxed text-[#526071]">
                Station logbook is clear. Ask Captain Marek about the green flare, vessel sightings, or foghorn to write entries here live.
              </div>
            ) : (
              lighthouseLogs.map((entry) => (
                <div key={entry.id} className="px-6 py-4 space-y-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-[#0F172A]">
                        {entry.title}
                      </div>
                      <div className="text-xs text-[#526071] tabular-nums">
                        {entry.category} · <span className="font-mono">{formatTime(entry.createdAt)}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove log entry ${entry.title}`}
                      onClick={() => void onDeleteAction('log', entry.id)}
                      className="rounded p-1.5 text-[#7A8798] hover:bg-[#F2F4F7] hover:text-[#0F172A] transition-colors"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <p className="text-xs leading-relaxed text-[#526071]">
                    {entry.detail}
                  </p>
                </div>
              ))
            )
          ) : tickets.length === 0 ? (
            <div className="px-6 py-10 text-sm leading-relaxed text-[#526071]">
              No simulated dispatch records yet. Report a breakdown or lockout on the call and Tessa will create a local demo record here. No real crew is contacted.
            </div>
          ) : (
            tickets.map((tkt) => (
              <div key={tkt.id} className="px-6 py-4 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-[#0F172A]">
                      {tkt.callerIssue}
                    </div>
                    <div className="mt-1 inline-flex rounded bg-[#FFF4E5] px-2 py-0.5 text-[10px] font-semibold tracking-wide text-[#9A5700]">
                      SIMULATED · LOCAL DEMO
                    </div>
                    <div className="mt-0.5 text-xs text-[#526071] tabular-nums">
                      <span className="font-mono">{tkt.code}</span> · {tkt.severity} · ETA {tkt.etaMinutes} min
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Remove ticket ${tkt.code}`}
                    onClick={() => void onDeleteAction('ticket', tkt.id)}
                    className="rounded p-1.5 text-[#7A8798] hover:bg-[#F2F4F7] hover:text-[#0F172A] transition-colors"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="text-xs text-[#526071]">
                  <div>{tkt.location}</div>
                  <div className="mt-0.5">{tkt.assignedUnit}</div>
                </div>
                <div className="flex items-center gap-1 pt-1">
                  {(['dispatched', 'en_route', 'resolved'] as const).map((status) => (
                    <button
                      key={status}
                      type="button"
                      onClick={() => void onUpdateTicketStatus(tkt.id, status)}
                      className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                        tkt.status === status
                          ? 'bg-[#0F172A] text-white'
                          : 'bg-[#F2F4F7] text-[#526071] hover:text-[#0F172A]'
                      }`}
                    >
                      {status === 'en_route' ? 'En Route' : status === 'dispatched' ? 'Dispatched' : 'Resolved'}
                    </button>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}
