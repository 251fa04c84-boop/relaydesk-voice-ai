import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentTrack,
  AppStateSnapshot,
  CallSession,
  DispatchTicket,
  GeminiVoiceName,
  ServerEvent,
  ServerHealth,
  VoiceAgent,
} from './types/voice.ts';
import { Sidebar, type NavTab } from './components/Sidebar.tsx';
import { LiveConsoleView } from './components/LiveConsoleView.tsx';
import { AgentsView } from './components/AgentsView.tsx';
import { CallLogsView } from './components/CallLogsView.tsx';
import { TwilioSetupView } from './components/TwilioSetupView.tsx';
import { SubmissionKitView } from './components/SubmissionKitView.tsx';

const TAB_TITLES: Record<NavTab, string> = {
  console: 'Live Console',
  agents: 'Voice Agents',
  calls: 'Call Logs',
  twilio: 'Twilio Setup',
  submission: 'Submission Kit',
};

const EMPTY_SNAPSHOT: AppStateSnapshot = {
  agents: [],
  calls: [],
  tickets: [],
  reservations: [],
  lighthouseLogs: [],
  lighthouseState: {
    foghornActive: false,
    visibilityMeters: 180,
    windKnots: 31,
    lampRotationRpm: 4,
    conditionSummary: 'Thick advection fog rolling east.',
  },
};

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('console');
  const [snapshot, setSnapshot] = useState<AppStateSnapshot>(EMPTY_SNAPSHOT);
  const [health, setHealth] = useState<ServerHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string>('harborline-dispatch');
  const [activeCallId, setActiveCallId] = useState<string | null>(null);
  const [startTriggerCount, setStartTriggerCount] = useState(0);
  const [endTriggerCount, setEndTriggerCount] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);

  const applyEvent = useCallback((event: ServerEvent) => {
    setSnapshot((prev) => {
      switch (event.type) {
        case 'state:snapshot':
          return event.payload;
        case 'call:updated': {
          const rest = prev.calls.filter((c) => c.id !== event.payload.id);
          return {
            ...prev,
            calls: [event.payload, ...rest].sort(
              (a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
            ),
          };
        }
        case 'agent:updated': {
          const exists = prev.agents.some((a) => a.id === event.payload.id);
          return {
            ...prev,
            agents: exists
              ? prev.agents.map((a) => (a.id === event.payload.id ? event.payload : a))
              : [...prev.agents, event.payload],
          };
        }
        case 'agent:deleted':
          return {
            ...prev,
            agents: prev.agents.filter((a) => a.id !== event.payload.id),
          };
        case 'ticket:upserted': {
          const exists = prev.tickets.some((t) => t.id === event.payload.id);
          return {
            ...prev,
            tickets: exists
              ? prev.tickets.map((t) => (t.id === event.payload.id ? event.payload : t))
              : [event.payload, ...prev.tickets],
          };
        }
        case 'ticket:deleted':
          return {
            ...prev,
            tickets: prev.tickets.filter((t) => t.id !== event.payload.id),
          };
        case 'reservation:upserted': {
          const exists = prev.reservations.some((r) => r.id === event.payload.id);
          return {
            ...prev,
            reservations: exists
              ? prev.reservations.map((r) => (r.id === event.payload.id ? event.payload : r))
              : [event.payload, ...prev.reservations],
          };
        }
        case 'reservation:deleted':
          return {
            ...prev,
            reservations: prev.reservations.filter((r) => r.id !== event.payload.id),
          };
        case 'lighthouse:log': {
          if (prev.lighthouseLogs.some((l) => l.id === event.payload.id)) return prev;
          return {
            ...prev,
            lighthouseLogs: [event.payload, ...prev.lighthouseLogs],
          };
        }
        case 'lighthouse:log_deleted':
          return {
            ...prev,
            lighthouseLogs: prev.lighthouseLogs.filter((l) => l.id !== event.payload.id),
          };
        case 'lighthouse:state':
          return {
            ...prev,
            lighthouseState: event.payload,
          };
        default:
          return prev;
      }
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    let reconnectTimer: number | null = null;

    const loadInitial = async () => {
      try {
        const [stateRes, healthRes] = await Promise.all([
          fetch('/api/state'),
          fetch('/api/health'),
        ]);
        if (!stateRes.ok) throw new Error('Failed to load workspace state.');
        const stateData = (await stateRes.json()) as AppStateSnapshot;
        const healthData = healthRes.ok ? ((await healthRes.json()) as ServerHealth) : null;
        if (!cancelled) {
          setSnapshot(stateData);
          setHealth(healthData);
          setLoading(false);
        }
      } catch {
        if (!cancelled) {
          setLoadError('Unable to reach the RelayDesk server. Please refresh the page.');
          setLoading(false);
        }
      }
    };

    const connectEventsSocket = () => {
      if (cancelled) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/events`);
      wsRef.current = ws;

      ws.onmessage = (msg) => {
        try {
          const event = JSON.parse(msg.data as string) as ServerEvent;
          applyEvent(event);
        } catch {
          // Ignore malformed event
        }
      };

      ws.onclose = () => {
        if (!cancelled) {
          reconnectTimer = window.setTimeout(connectEventsSocket, 2500);
        }
      };
    };

    void loadInitial();
    connectEventsSocket();

    return () => {
      cancelled = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [applyEvent]);

  const selectedAgent = useMemo(
    () => snapshot.agents.find((a) => a.id === selectedAgentId) ?? snapshot.agents[0] ?? null,
    [snapshot.agents, selectedAgentId]
  );

  const activeCall = useMemo(() => {
    if (activeCallId) {
      return snapshot.calls.find((c) => c.id === activeCallId) ?? null;
    }
    return (
      snapshot.calls.find((c) => c.status === 'active' && c.agentId === selectedAgent?.id) ??
      snapshot.calls.find((c) => c.agentId === selectedAgent?.id) ??
      null
    );
  }, [snapshot.calls, activeCallId, selectedAgent?.id]);

  const liveCallCount = useMemo(
    () => snapshot.calls.filter((c) => c.status === 'active').length,
    [snapshot.calls]
  );

  const handleSelectAgent = (id: string) => {
    setSelectedAgentId(id);
    setActiveCallId(null);
  };

  const handleStartRelayCall = async (): Promise<CallSession | null> => {
    if (!selectedAgent) return null;
    const res = await fetch('/api/calls', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: selectedAgent.id, source: 'relay-sim', includeGreeting: true }),
    });
    if (!res.ok) return null;
    const created = (await res.json()) as CallSession;
    setActiveCallId(created.id);
    return created;
  };

  const handleEndCall = async (callId: string) => {
    await fetch(`/api/calls/${encodeURIComponent(callId)}/end`, { method: 'POST' });
  };

  const handleSaveAgent = async (id: string, patch: Partial<VoiceAgent>) => {
    const res = await fetch(`/api/agents/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error('Save failed');
  };

  const handleCreateAgent = async (payload: {
    name: string;
    role: string;
    track: AgentTrack;
    greeting: string;
    systemPrompt: string;
    voice: GeminiVoiceName;
    twilioVoice: string;
    toolNames: string[];
  }): Promise<VoiceAgent | null> => {
    const res = await fetch('/api/agents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    return (await res.json()) as VoiceAgent;
  };

  const handleDeleteAgent = async (id: string) => {
    const res = await fetch(`/api/agents/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (res.ok && selectedAgentId === id) {
      setSelectedAgentId('harborline-dispatch');
    }
  };

  const handleUpdateTicketStatus = async (id: string, status: DispatchTicket['status']) => {
    await fetch(`/api/actions/ticket/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
  };

  const handleToggleFoghorn = async (active: boolean) => {
    await fetch('/api/actions/foghorn', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active }),
    });
  };

  const handleDeleteAction = async (kind: 'ticket' | 'reservation' | 'log', id: string) => {
    await fetch(`/api/actions/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  };

  const isSelectedCallLive = Boolean(activeCall && activeCall.status === 'active');

  return (
    <div className="flex min-h-screen flex-col bg-[#F6F7F9] lg:flex-row">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        agents={snapshot.agents}
        selectedAgentId={selectedAgent?.id ?? 'harborline-dispatch'}
        onSelectAgent={handleSelectAgent}
        liveCallCount={liveCallCount}
        callCount={snapshot.calls.length}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 shrink-0 items-center justify-between gap-6 border-b border-[#E2E6EC] bg-white px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-2 text-sm">
            <span className="text-[#526071] whitespace-nowrap shrink-0">RelayDesk</span>
            <span className="text-[#CBD5E1]" aria-hidden="true">/</span>
            <h1 className="font-display font-semibold text-[#0F172A] truncate">
              {TAB_TITLES[activeTab]}
            </h1>
          </div>

          <button
            type="button"
            onClick={() => {
              if (activeTab !== 'console') {
                setActiveTab('console');
                return;
              }
              if (isSelectedCallLive) {
                setEndTriggerCount((n) => n + 1);
              } else {
                setStartTriggerCount((n) => n + 1);
              }
            }}
            className="min-h-[40px] rounded-md bg-[#D92D41] px-4 py-2 text-xs font-semibold text-white hover:bg-[#BE1F33] transition-colors whitespace-nowrap shrink-0"
          >
            {activeTab === 'console' && isSelectedCallLive ? 'End Call' : 'Start Live Call'}
          </button>
        </header>

        <main className="flex-1 px-6 py-6 lg:px-8 lg:py-8">
          <div className="mx-auto max-w-[1280px]">
            {loading ? (
              <div className="grid gap-6 xl:grid-cols-[minmax(0,1.45fr)_minmax(340px,1fr)]">
                <div className="h-[520px] rounded-lg border border-[#E2E6EC] bg-white" />
                <div className="h-[520px] rounded-lg border border-[#E2E6EC] bg-white" />
              </div>
            ) : loadError ? (
              <div className="rounded-lg border border-[#E2E6EC] bg-white px-6 py-10 text-center text-sm text-[#991B1B]">
                {loadError}
              </div>
            ) : selectedAgent ? (
              <>
                {activeTab === 'console' && (
                  <LiveConsoleView
                    agent={selectedAgent}
                    activeCall={activeCall}
                    tickets={snapshot.tickets}
                    reservations={snapshot.reservations}
                    lighthouseLogs={snapshot.lighthouseLogs}
                    lighthouseState={snapshot.lighthouseState}
                    onStartRelayCall={handleStartRelayCall}
                    onEndCall={handleEndCall}
                    onUpdateTicketStatus={handleUpdateTicketStatus}
                    onToggleFoghorn={handleToggleFoghorn}
                    onDeleteAction={handleDeleteAction}
                    onRegisterLiveCallId={(callId) => setActiveCallId(callId)}
                    startTriggerCount={startTriggerCount}
                    endTriggerCount={endTriggerCount}
                  />
                )}
                {activeTab === 'agents' && (
                  <AgentsView
                    agents={snapshot.agents}
                    selectedAgentId={selectedAgent.id}
                    onSelectAgent={handleSelectAgent}
                    onOpenConsole={(id) => {
                      handleSelectAgent(id);
                      setActiveTab('console');
                    }}
                    onSaveAgent={handleSaveAgent}
                    onCreateAgent={handleCreateAgent}
                    onDeleteAgent={handleDeleteAgent}
                  />
                )}
                {activeTab === 'calls' && (
                  <CallLogsView
                    calls={snapshot.calls}
                    onStartDemoCall={() => setActiveTab('console')}
                  />
                )}
                {activeTab === 'twilio' && (
                  <TwilioSetupView
                    health={health}
                    agents={snapshot.agents}
                    selectedAgent={selectedAgent}
                    onSelectAgent={handleSelectAgent}
                    onCallStarted={(callId) => {
                      setActiveCallId(callId);
                      setActiveTab('console');
                    }}
                  />
                )}
                {activeTab === 'submission' && (
                  <SubmissionKitView agent={selectedAgent} health={health} />
                )}
              </>
            ) : null}
          </div>
        </main>
      </div>
    </div>
  );
}
