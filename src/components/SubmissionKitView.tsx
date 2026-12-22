import { useState } from 'react';
import { Check, Copy, Download, RefreshCw } from 'lucide-react';
import type { HackathonDraft, ServerHealth, VoiceAgent } from '../types/voice.ts';
import {
  buildDefaultArchitecture,
  buildDefaultDescription,
  buildDefaultVideoScript,
  MIT_LICENSE_TEXT,
} from '../lib/submissionTemplates.ts';

interface SubmissionKitViewProps {
  agent: VoiceAgent;
  health: ServerHealth | null;
  apiFetch: (input: string, init?: RequestInit) => Promise<Response>;
}

type DocTab = 'description' | 'video-script' | 'architecture' | 'license';

export function SubmissionKitView({ agent, health, apiFetch }: SubmissionKitViewProps) {
  const [activeDoc, setActiveDoc] = useState<DocTab>('description');
  const [generated, setGenerated] = useState<Record<string, HackathonDraft>>({});
  const [generating, setGenerating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const appUrl =
    health?.appUrl && !health.appUrl.includes('localhost')
      ? health.appUrl
      : window.location.origin;

  const currentContent = (() => {
    const key = `${agent.id}:${activeDoc}`;
    if (generated[key]) return generated[key].content;
    if (activeDoc === 'description') return buildDefaultDescription(agent, appUrl);
    if (activeDoc === 'video-script') return buildDefaultVideoScript(agent);
    if (activeDoc === 'architecture') return buildDefaultArchitecture(agent, appUrl);
    return MIT_LICENSE_TEXT;
  })();

  const currentFilename =
    activeDoc === 'license'
      ? 'LICENSE'
      : activeDoc === 'video-script'
        ? `${agent.id}-demo-script.md`
        : activeDoc === 'architecture'
          ? 'ARCHITECTURE.md'
          : `${agent.id}-devpost.md`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(currentContent);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleDownload = () => {
    const blob = new Blob([currentContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = currentFilename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleRegenerate = async () => {
    if (activeDoc === 'license') return;
    setGenerating(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch('/api/hackathon/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: agent.id, kind: activeDoc }),
      });
      const data = (await res.json()) as HackathonDraft & { error?: string };
      if (!res.ok) {
        setErrorMsg(data.error || 'Could not generate updated draft.');
        return;
      }
      setGenerated((prev) => ({
        ...prev,
        [`${agent.id}:${activeDoc}`]: data,
      }));
    } catch {
      setErrorMsg('Network error contacting draft endpoint.');
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Architecture Diagram */}
      <section className="rounded-lg border border-[#E2E6EC] bg-white p-6">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-display text-lg font-semibold text-[#0F172A]">
            Submission Architecture
          </h2>
          <div className="text-xs text-[#526071] tabular-nums">
            {agent.name} · {agent.trackLabel} · Prize Pool $30,000
          </div>
        </div>
        <div className="overflow-x-auto">
          <svg
            viewBox="0 0 920 156"
            className="w-full min-w-[680px]"
            role="img"
            aria-label="Diagram showing Caller connecting through Twilio ConversationRelay to RelayDesk Express server, Gemini AI models, tool execution store, and live browser console."
          >
            <defs>
              <marker
                id="arrow"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" fill="#64748B" />
              </marker>
            </defs>

            <rect x="12" y="34" width="142" height="84" rx="8" fill="#F6F7F9" stroke="#CBD5E1" />
            <text x="83" y="68" textAnchor="middle" fill="#0F172A" fontSize="13" fontWeight="600" fontFamily="Plus Jakarta Sans, sans-serif">
              Caller Phone
            </text>
            <text x="83" y="88" textAnchor="middle" fill="#526071" fontSize="11" fontFamily="DM Sans, sans-serif">
              PSTN or Browser Mic
            </text>

            <line x1="154" y1="76" x2="196" y2="76" stroke="#64748B" strokeWidth="1.5" markerEnd="url(#arrow)" markerStart="url(#arrow)" />

            <rect x="200" y="34" width="174" height="84" rx="8" fill="#F6F7F9" stroke="#CBD5E1" />
            <text x="287" y="64" textAnchor="middle" fill="#0F172A" fontSize="13" fontWeight="600" fontFamily="Plus Jakarta Sans, sans-serif">
              Twilio Voice
            </text>
            <text x="287" y="84" textAnchor="middle" fill="#526071" fontSize="11" fontFamily="DM Sans, sans-serif">
              ConversationRelay
            </text>
            <text x="287" y="100" textAnchor="middle" fill="#526071" fontSize="10" fontFamily="IBM Plex Mono, monospace">
              STT · TTS · Barge-in
            </text>

            <line x1="374" y1="76" x2="416" y2="76" stroke="#64748B" strokeWidth="1.5" markerEnd="url(#arrow)" markerStart="url(#arrow)" />

            <rect x="420" y="24" width="214" height="104" rx="8" fill="#0F172A" />
            <text x="527" y="58" textAnchor="middle" fill="#FFFFFF" fontSize="13" fontWeight="600" fontFamily="Plus Jakarta Sans, sans-serif">
              RelayDesk Server
            </text>
            <text x="527" y="78" textAnchor="middle" fill="#CBD5E1" fontSize="11" fontFamily="IBM Plex Mono, monospace">
              /twilio/voice · /twilio/relay
            </text>
            <text x="527" y="96" textAnchor="middle" fill="#CBD5E1" fontSize="11" fontFamily="IBM Plex Mono, monospace">
              /ws/live · /ws/events
            </text>
            <text x="527" y="113" textAnchor="middle" fill="#FCA5A5" fontSize="10" fontFamily="DM Sans, sans-serif">
              Gemini Tools + State Store
            </text>

            <line x1="634" y1="54" x2="684" y2="54" stroke="#64748B" strokeWidth="1.5" markerEnd="url(#arrow)" markerStart="url(#arrow)" />
            <line x1="634" y1="98" x2="684" y2="98" stroke="#64748B" strokeWidth="1.5" markerEnd="url(#arrow)" />

            <rect x="688" y="20" width="218" height="54" rx="8" fill="#F6F7F9" stroke="#CBD5E1" />
            <text x="797" y="44" textAnchor="middle" fill="#0F172A" fontSize="12" fontWeight="600" fontFamily="Plus Jakarta Sans, sans-serif">
              Gemini AI Backend
            </text>
            <text x="797" y="61" textAnchor="middle" fill="#526071" fontSize="10" fontFamily="IBM Plex Mono, monospace">
              gemini-4-live · helium · 3.8 TTS
            </text>

            <rect x="688" y="84" width="218" height="52" rx="8" fill="#F6F7F9" stroke="#CBD5E1" />
            <text x="797" y="107" textAnchor="middle" fill="#0F172A" fontSize="12" fontWeight="600" fontFamily="Plus Jakarta Sans, sans-serif">
              Live Operator Console
            </text>
            <text x="797" y="124" textAnchor="middle" fill="#526071" fontSize="10" fontFamily="DM Sans, sans-serif">
              Transcripts &amp; Action Board
            </text>
          </svg>
        </div>
      </section>

      {/* Deliverables Editor / Export */}
      <section className="rounded-lg border border-[#E2E6EC] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E6EC] px-6 py-4">
          <div
            role="tablist"
            aria-label="Submission deliverables"
            className="flex flex-wrap items-center gap-1 rounded-md bg-[#F2F4F7] p-1"
          >
            {(
              [
                { id: 'description', label: 'Devpost Copy' },
                { id: 'video-script', label: '3-Min Video Script' },
                { id: 'architecture', label: 'Architecture' },
                { id: 'license', label: 'MIT License' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeDoc === tab.id}
                onClick={() => {
                  setActiveDoc(tab.id);
                  setErrorMsg(null);
                }}
                className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  activeDoc === tab.id
                    ? 'bg-white text-[#0F172A] shadow-sm'
                    : 'text-[#526071] hover:text-[#0F172A]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {activeDoc !== 'license' && (
              <button
                type="button"
                disabled={generating}
                onClick={() => void handleRegenerate()}
                className="flex min-h-[36px] items-center gap-1.5 rounded-md border border-[#E2E6EC] px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F2F4F7] disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${generating ? 'animate-spin' : ''}`} />
                <span>{generating ? 'Drafting…' : 'Tailor Copy'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="flex min-h-[36px] items-center gap-1.5 rounded-md border border-[#E2E6EC] px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F2F4F7] whitespace-nowrap shrink-0"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-[#15803D]" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownload}
              className="flex min-h-[36px] items-center gap-1.5 rounded-md bg-[#0F172A] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#1E293B] whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Download</span>
            </button>
          </div>
        </div>

        {errorMsg && (
          <div className="border-b border-[#E2E6EC] bg-[#FEF2F2] px-6 py-3 text-sm text-[#991B1B]">
            {errorMsg}
          </div>
        )}

        <pre className="max-h-[480px] overflow-auto whitespace-pre-wrap px-6 py-5 font-mono text-xs leading-relaxed text-[#0F172A]">
          {currentContent}
        </pre>
      </section>

      {/* Final Submission Checklist */}
      <section className="rounded-lg border border-[#E2E6EC] bg-white p-6">
        <h3 className="font-display text-base font-semibold text-[#0F172A]">
          Hackathon Submission Checklist
        </h3>
        <div className="mt-4 grid gap-4 md:grid-cols-2 text-sm text-[#526071]">
          <div className="border-t border-[#E2E6EC] pt-3">
            <div className="font-medium text-[#0F172A]">Working Voice Agent</div>
            <p className="mt-1 text-xs leading-relaxed">
              ConversationRelay webhook and WebSocket server live at <span className="font-mono">/twilio/voice</span> and <span className="font-mono">/twilio/relay</span>.
            </p>
          </div>
          <div className="border-t border-[#E2E6EC] pt-3">
            <div className="font-medium text-[#0F172A]">Public Repository &amp; License</div>
            <p className="mt-1 text-xs leading-relaxed">
              Download the generated <span className="font-mono">LICENSE</span> file and commit it at the root of GitHub, GitLab, or Bitbucket.
            </p>
          </div>
          <div className="border-t border-[#E2E6EC] pt-3">
            <div className="font-medium text-[#0F172A]">Demo Video Under 3 Minutes</div>
            <p className="mt-1 text-xs leading-relaxed">
              Use the timed script above to open on a live call inside the first 10 to 15 seconds on YouTube.
            </p>
          </div>
          <div className="border-t border-[#E2E6EC] pt-3">
            <div className="font-medium text-[#0F172A]">Judge Testing Access</div>
            <p className="mt-1 text-xs leading-relaxed">
              Share your Twilio phone number or the hosted link to Twilio Setup so judges can place a live outbound test call.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
