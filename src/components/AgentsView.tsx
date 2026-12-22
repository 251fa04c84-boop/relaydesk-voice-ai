import { useRef, useState } from 'react';
import { Play, Plus, Trash2 } from 'lucide-react';
import type { AgentTrack, GeminiVoiceName, VoiceAgent } from '../types/voice.ts';
import { playBase64Wav } from '../lib/audio.ts';

interface AgentsViewProps {
  agents: VoiceAgent[];
  selectedAgentId: string;
  apiFetch: (input: string, init?: RequestInit) => Promise<Response>;
  onSelectAgent: (id: string) => void;
  onOpenConsole: (id: string) => void;
  onSaveAgent: (id: string, patch: Partial<VoiceAgent>) => Promise<void>;
  onCreateAgent: (payload: {
    name: string;
    role: string;
    track: AgentTrack;
    greeting: string;
    systemPrompt: string;
    voice: GeminiVoiceName;
    twilioVoice: string;
    toolNames: string[];
  }) => Promise<VoiceAgent | null>;
  onDeleteAgent: (id: string) => Promise<void>;
}

const VOICE_OPTIONS: Array<{ id: GeminiVoiceName; note: string }> = [
  { id: 'Kore', note: 'Clear & reassuring' },
  { id: 'Zephyr', note: 'Warm & composed' },
  { id: 'Charon', note: 'Deep & grounded' },
  { id: 'Puck', note: 'Bright & lively' },
  { id: 'Fenrir', note: 'Crisp & direct' },
  { id: 'Aoede', note: 'Expressive & steady' },
];

const TOOL_OPTIONS = [
  { id: 'dispatchUnit', label: 'Dispatch Unit' },
  { id: 'updateTicketStatus', label: 'Update Ticket Status' },
  { id: 'checkAvailability', label: 'Check Room Availability' },
  { id: 'createReservation', label: 'Create Reservation' },
  { id: 'recordLighthouseClue', label: 'Log Station Clue' },
  { id: 'toggleFoghorn', label: 'Toggle Foghorn' },
  { id: 'updateSeaCondition', label: 'Update Sea Conditions' },
];

export function AgentsView({
  agents,
  selectedAgentId,
  apiFetch,
  onSelectAgent,
  onOpenConsole,
  onSaveAgent,
  onCreateAgent,
  onDeleteAgent,
}: AgentsViewProps) {
  const activeAgent = agents.find((a) => a.id === selectedAgentId) ?? agents[0];
  const [filter, setFilter] = useState<'all' | AgentTrack>('all');
  const [creating, setCreating] = useState(false);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Edit form state keyed from activeAgent
  const [editName, setEditName] = useState(activeAgent.name);
  const [editGreeting, setEditGreeting] = useState(activeAgent.greeting);
  const [editPrompt, setEditPrompt] = useState(activeAgent.systemPrompt);
  const [editVoice, setEditVoice] = useState<GeminiVoiceName>(activeAgent.voice);
  const [editTwilioVoice, setEditTwilioVoice] = useState(activeAgent.twilioVoice);
  const [editForId, setEditForId] = useState(activeAgent.id);

  if (activeAgent.id !== editForId) {
    setEditForId(activeAgent.id);
    setEditName(activeAgent.name);
    setEditGreeting(activeAgent.greeting);
    setEditPrompt(activeAgent.systemPrompt);
    setEditVoice(activeAgent.voice);
    setEditTwilioVoice(activeAgent.twilioVoice);
    setFeedback(null);
  }

  // New agent form state
  const [newName, setNewName] = useState('');
  const [newRole, setNewRole] = useState('');
  const [newTrack, setNewTrack] = useState<AgentTrack>('track-1');
  const [newVoice, setNewVoice] = useState<GeminiVoiceName>('Puck');
  const [newGreeting, setNewGreeting] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [newTools, setNewTools] = useState<string[]>(['dispatchUnit']);

  const filteredAgents = agents.filter((a) => filter === 'all' || a.track === filter);

  const handlePreviewVoice = async (target: { id: string; text: string; voice: GeminiVoiceName; style?: string; model?: VoiceAgent['ttsModel'] }) => {
    setPreviewingId(target.id);
    setFeedback(null);
    try {
      const res = await apiFetch('/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: target.text,
          voice: target.voice,
          style: target.style,
          model: target.model,
        }),
      });
      const data = (await res.json()) as { base64Wav?: string; error?: string };
      if (!res.ok || !data.base64Wav) {
        setFeedback(data.error || 'Could not generate voice preview.');
        return;
      }
      audioRef.current?.pause();
      audioRef.current = await playBase64Wav(data.base64Wav);
    } catch {
      setFeedback('Could not reach the speech preview endpoint.');
    } finally {
      setPreviewingId(null);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      await onSaveAgent(activeAgent.id, {
        name: editName,
        greeting: editGreeting,
        systemPrompt: editPrompt,
        voice: editVoice,
        twilioVoice: editTwilioVoice,
      });
      setFeedback('Agent saved.');
    } catch {
      setFeedback('Could not save agent changes.');
    } finally {
      setSaving(false);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !newPrompt.trim()) {
      setFeedback('Provide a name and persona prompt for your new agent.');
      return;
    }
    setSaving(true);
    setFeedback(null);
    const created = await onCreateAgent({
      name: newName.trim(),
      role: newRole.trim() || (newTrack === 'track-2' ? 'Voice-First NPC' : 'Voice AI Agent'),
      track: newTrack,
      greeting: newGreeting.trim() || `Hello, this is ${newName.trim()}. How can I help?`,
      systemPrompt: newPrompt.trim(),
      voice: newVoice,
      twilioVoice: 'Polly.Danielle-Neural',
      toolNames: newTools,
    });
    setSaving(false);
    if (created) {
      setCreating(false);
      setNewName('');
      setNewRole('');
      setNewGreeting('');
      setNewPrompt('');
      onSelectAgent(created.id);
      setFeedback('Custom agent created.');
    }
  };

  const toggleNewTool = (id: string) => {
    setNewTools((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div
          role="tablist"
          aria-label="Filter agents by track"
          className="flex items-center gap-1 rounded-md border border-[#E2E6EC] bg-white p-1"
        >
          {(
            [
              { id: 'all', label: 'All Lines' },
              { id: 'track-1', label: 'Track 1 · Agents' },
              { id: 'track-2', label: 'Track 2 · NPCs' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={filter === tab.id}
              onClick={() => setFilter(tab.id)}
              className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                filter === tab.id
                  ? 'bg-[#0F172A] text-white'
                  : 'text-[#526071] hover:text-[#0F172A]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => {
            setCreating((prev) => !prev);
            setFeedback(null);
          }}
          className="flex min-h-[40px] items-center gap-2 rounded-md bg-[#0F172A] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1E293B] transition-colors whitespace-nowrap shrink-0"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{creating ? 'Cancel New Agent' : 'New Agent'}</span>
        </button>
      </div>

      {/* Agent Roster Cards */}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3 items-stretch">
        {filteredAgents.map((agent) => {
          const isSelected = agent.id === activeAgent.id;
          return (
            <article
              key={agent.id}
              className={`flex flex-col rounded-lg border bg-white p-5 transition-colors ${
                isSelected ? 'border-[#0F172A]' : 'border-[#E2E6EC] hover:border-[#C5CCD6]'
              }`}
            >
              <div className="flex items-start gap-4">
                <div className="h-14 w-14 shrink-0 overflow-hidden rounded-full bg-[#E2E6EC]">
                  <img
                    src={agent.avatarUrl}
                    alt={agent.name}
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover object-top"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <h3 className="font-display text-base font-semibold text-[#0F172A] truncate">
                    {agent.name}
                  </h3>
                  <p className="mt-0.5 text-xs text-[#526071]">
                    {agent.trackLabel} · {agent.voice}
                  </p>
                </div>
              </div>

              <p className="mt-4 flex-1 text-sm leading-relaxed text-[#526071]">
                {agent.description}
              </p>

              <div className="mt-4 border-t border-[#E2E6EC] pt-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onOpenConsole(agent.id)}
                    className="min-h-[36px] rounded-md bg-[#0F172A] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1E293B] transition-colors whitespace-nowrap shrink-0"
                  >
                    Open Call Desk
                  </button>
                  <button
                    type="button"
                    onClick={() => onSelectAgent(agent.id)}
                    className="min-h-[36px] rounded-md border border-[#E2E6EC] px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F2F4F7] transition-colors whitespace-nowrap shrink-0"
                  >
                    Configure
                  </button>
                </div>
                <button
                  type="button"
                  disabled={previewingId === agent.id}
                  onClick={() =>
                    void handlePreviewVoice({
                      id: agent.id,
                      text: agent.greeting,
                      voice: agent.voice,
                      style: agent.voiceStyle,
                      model: agent.ttsModel,
                    })
                  }
                  className="flex min-h-[36px] items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium text-[#526071] hover:bg-[#F2F4F7] hover:text-[#0F172A] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <Play className="h-3.5 w-3.5" />
                  <span>{previewingId === agent.id ? 'Playing…' : 'Preview'}</span>
                </button>
              </div>
            </article>
          );
        })}
      </div>

      {feedback && (
        <div className="rounded-md border border-[#E2E6EC] bg-white px-4 py-2.5 text-sm text-[#0F172A]">
          {feedback}
        </div>
      )}

      {/* Create or Edit Panel */}
      {creating ? (
        <form
          onSubmit={handleCreate}
          className="rounded-lg border border-[#E2E6EC] bg-white p-6 space-y-5"
        >
          <div className="border-b border-[#E2E6EC] pb-4">
            <h3 className="font-display text-lg font-semibold text-[#0F172A]">
              Create Custom Voice Agent
            </h3>
            <p className="mt-1 text-sm text-[#526071]">
              Configure a new Track 1 utility hotline or Track 2 interactive character ready for browser calls and Twilio ConversationRelay.
            </p>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label htmlFor="new-agent-name" className="block text-xs font-medium text-[#0F172A]">
                Agent Name
              </label>
              <input
                id="new-agent-name"
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="e.g. Harbor Ferry Info"
                className="mt-1.5 w-full rounded-md border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A] focus-visible:outline-2 focus-visible:outline-[#D92D41]"
              />
            </div>
            <div>
              <label htmlFor="new-agent-role" className="block text-xs font-medium text-[#0F172A]">
                Role Summary
              </label>
              <input
                id="new-agent-role"
                type="text"
                value={newRole}
                onChange={(e) => setNewRole(e.target.value)}
                placeholder="e.g. Transit Schedule Hotline"
                className="mt-1.5 w-full rounded-md border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A] focus-visible:outline-2 focus-visible:outline-[#D92D41]"
              />
            </div>
            <div>
              <label htmlFor="new-agent-track" className="block text-xs font-medium text-[#0F172A]">
                Hackathon Track
              </label>
              <select
                id="new-agent-track"
                value={newTrack}
                onChange={(e) => setNewTrack(e.target.value as AgentTrack)}
                className="mt-1.5 w-full rounded-md border border-[#E2E6EC] bg-white px-3 py-2 text-sm text-[#0F172A]"
              >
                <option value="track-1">Track 1 · Voice AI Agent</option>
                <option value="track-2">Track 2 · Voice-First NPC</option>
              </select>
            </div>
            <div>
              <label htmlFor="new-agent-voice" className="block text-xs font-medium text-[#0F172A]">
                Gemini Voice
              </label>
              <select
                id="new-agent-voice"
                value={newVoice}
                onChange={(e) => setNewVoice(e.target.value as GeminiVoiceName)}
                className="mt-1.5 w-full rounded-md border border-[#E2E6EC] bg-white px-3 py-2 text-sm text-[#0F172A]"
              >
                {VOICE_OPTIONS.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.id} — {v.note}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="new-agent-greeting" className="block text-xs font-medium text-[#0F172A]">
              Opening Greeting
            </label>
            <input
              id="new-agent-greeting"
              type="text"
              value={newGreeting}
              onChange={(e) => setNewGreeting(e.target.value)}
              placeholder="First line spoken when the phone connects"
              className="mt-1.5 w-full rounded-md border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
            />
          </div>

          <div>
            <label htmlFor="new-agent-prompt" className="block text-xs font-medium text-[#0F172A]">
              Persona & Behavior Instructions
            </label>
            <textarea
              id="new-agent-prompt"
              required
              rows={4}
              value={newPrompt}
              onChange={(e) => setNewPrompt(e.target.value)}
              placeholder="Describe how the agent speaks, what details it collects, and how it handles callers."
              className="mt-1.5 w-full rounded-md border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
            />
          </div>

          <div>
            <div className="text-xs font-medium text-[#0F172A]">Connected Tools</div>
            <div className="mt-2 flex flex-wrap gap-2">
              {TOOL_OPTIONS.map((tool) => {
                const active = newTools.includes(tool.id);
                return (
                  <button
                    key={tool.id}
                    type="button"
                    onClick={() => toggleNewTool(tool.id)}
                    className={`rounded-md border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                      active
                        ? 'border-[#0F172A] bg-[#0F172A] text-white'
                        : 'border-[#E2E6EC] bg-white text-[#526071] hover:text-[#0F172A]'
                    }`}
                  >
                    {tool.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 border-t border-[#E2E6EC] pt-4">
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="min-h-[40px] rounded-md border border-[#E2E6EC] px-4 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F2F4F7]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="min-h-[40px] rounded-md bg-[#D92D41] px-4 py-2 text-xs font-semibold text-white hover:bg-[#BE1F33] disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Create Agent'}
            </button>
          </div>
        </form>
      ) : (
        <form
          onSubmit={handleSave}
          className="rounded-lg border border-[#E2E6EC] bg-white p-6 space-y-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E6EC] pb-4">
            <div>
              <h3 className="font-display text-lg font-semibold text-[#0F172A]">
                Edit {activeAgent.name}
              </h3>
              <p className="mt-0.5 text-xs text-[#526071]">
                {activeAgent.trackLabel} · Tools: {activeAgent.toolNames.join(', ')}
              </p>
            </div>
            {activeAgent.isCustom && (
              <button
                type="button"
                onClick={() => void onDeleteAgent(activeAgent.id)}
                className="flex min-h-[36px] items-center gap-1.5 rounded-md border border-[#E2E6EC] px-3 py-1.5 text-xs font-medium text-[#991B1B] hover:bg-[#FEF2F2]"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Delete Agent</span>
              </button>
            )}
          </div>

          <div className="grid gap-4 md:grid-cols-3">
            <div>
              <label htmlFor="edit-agent-name" className="block text-xs font-medium text-[#0F172A]">
                Display Name
              </label>
              <input
                id="edit-agent-name"
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                className="mt-1.5 w-full rounded-md border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
              />
            </div>
            <div>
              <label htmlFor="edit-agent-voice" className="block text-xs font-medium text-[#0F172A]">
                Browser Live Voice
              </label>
              <select
                id="edit-agent-voice"
                value={editVoice}
                onChange={(e) => setEditVoice(e.target.value as GeminiVoiceName)}
                className="mt-1.5 w-full rounded-md border border-[#E2E6EC] bg-white px-3 py-2 text-sm text-[#0F172A]"
              >
                {VOICE_OPTIONS.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.id} — {v.note}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="edit-twilio-voice" className="block text-xs font-medium text-[#0F172A]">
                Twilio Relay Voice
              </label>
              <input
                id="edit-twilio-voice"
                type="text"
                value={editTwilioVoice}
                onChange={(e) => setEditTwilioVoice(e.target.value)}
                className="mt-1.5 w-full rounded-md border border-[#E2E6EC] px-3 py-2 font-mono text-xs text-[#0F172A]"
              />
            </div>
          </div>

          <div>
            <label htmlFor="edit-agent-greeting" className="block text-xs font-medium text-[#0F172A]">
              Opening Greeting
            </label>
            <input
              id="edit-agent-greeting"
              type="text"
              value={editGreeting}
              onChange={(e) => setEditGreeting(e.target.value)}
              className="mt-1.5 w-full rounded-md border border-[#E2E6EC] px-3 py-2 text-sm text-[#0F172A]"
            />
          </div>

          <div>
            <label htmlFor="edit-agent-prompt" className="block text-xs font-medium text-[#0F172A]">
              System Persona Prompt
            </label>
            <textarea
              id="edit-agent-prompt"
              rows={5}
              value={editPrompt}
              onChange={(e) => setEditPrompt(e.target.value)}
              className="mt-1.5 w-full rounded-md border border-[#E2E6EC] px-3 py-2 text-sm leading-relaxed text-[#0F172A]"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E2E6EC] pt-4">
            <button
              type="button"
              disabled={previewingId === 'editor'}
              onClick={() =>
                void handlePreviewVoice({
                  id: 'editor',
                  text: editGreeting,
                  voice: editVoice,
                  style: activeAgent.voiceStyle,
                  model: activeAgent.ttsModel,
                })
              }
              className="flex min-h-[40px] items-center gap-2 rounded-md border border-[#E2E6EC] px-4 py-2 text-xs font-medium text-[#0F172A] hover:bg-[#F2F4F7] disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{previewingId === 'editor' ? 'Playing Greeting…' : 'Preview Greeting'}</span>
            </button>
            <button
              type="submit"
              disabled={saving}
              className="min-h-[40px] rounded-md bg-[#0F172A] px-5 py-2 text-xs font-semibold text-white hover:bg-[#1E293B] disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
