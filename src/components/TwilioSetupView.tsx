import { useState } from 'react';
import { Check, Copy, PhoneOutgoing } from 'lucide-react';
import type { ServerHealth, VoiceAgent } from '../types/voice.ts';
import { formatTwimlSnippet } from '../lib/submissionTemplates.ts';

interface TwilioSetupViewProps {
  health: ServerHealth | null;
  agents: VoiceAgent[];
  selectedAgent: VoiceAgent;
  apiFetch: (input: string, init?: RequestInit) => Promise<Response>;
  onSelectAgent: (id: string) => void;
  onCallStarted: (callId: string) => void;
}

export function TwilioSetupView({
  health,
  agents,
  selectedAgent,
  apiFetch,
  onSelectAgent,
  onCallStarted,
}: TwilioSetupViewProps) {
  const [phoneNumber, setPhoneNumber] = useState('');
  const [calling, setCalling] = useState(false);
  const [callFeedback, setCallFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const origin =
    health?.appUrl && !health.appUrl.includes('localhost')
      ? health.appUrl
      : window.location.origin;

  const voiceWebhook = `${origin}/twilio/voice?agentId=${encodeURIComponent(selectedAgent.id)}`;
  const statusWebhook = `${origin}/twilio/status`;
  const relayWs = `${origin.replace(/^http/i, 'ws')}/twilio/relay`;
  const twiml = formatTwimlSnippet(selectedAgent, relayWs);

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleOutboundCall = async (e: React.FormEvent) => {
    e.preventDefault();
    setCallFeedback(null);
    setCalling(true);
    try {
      const res = await apiFetch('/api/twilio/call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: phoneNumber.trim(), agentId: selectedAgent.id }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        callSid?: string;
        callId?: string;
        error?: string;
      };
      if (!res.ok) {
        setCallFeedback({
          kind: 'error',
          text: data.error || 'Could not place outbound call.',
        });
        return;
      }
      setCallFeedback({
        kind: 'ok',
        text: `Outbound call queued (${data.callSid}). Open Live Console to follow the call transcript.`,
      });
      if (data.callId) onCallStarted(data.callId);
    } catch {
      setCallFeedback({ kind: 'error', text: 'Network error reaching /api/twilio/call.' });
    } finally {
      setCalling(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="grid gap-6 xl:grid-cols-[minmax(0,1.25fr)_minmax(340px,1fr)] items-stretch">
        {/* Endpoints & TwiML */}
        <section className="rounded-lg border border-[#E2E6EC] bg-white p-6 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E2E6EC] pb-4">
            <div>
              <h2 className="font-display text-lg font-semibold text-[#0F172A]">
                Twilio ConversationRelay Endpoints
              </h2>
              <p className="mt-1 text-sm text-[#526071]">
                Point any Twilio Voice phone number webhook to the endpoints below for real-time inbound and outbound calls.
              </p>
            </div>
            <select
              aria-label="Select agent for webhook preview"
              value={selectedAgent.id}
              onChange={(e) => onSelectAgent(e.target.value)}
              className="rounded-md border border-[#E2E6EC] bg-white px-3 py-2 text-xs font-medium text-[#0F172A]"
            >
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-4">
            {[
              { key: 'voice', label: 'A Call Comes In (HTTP POST)', value: voiceWebhook },
              { key: 'relay', label: 'ConversationRelay WebSocket', value: `${relayWs}?agentId=${encodeURIComponent(selectedAgent.id)}` },
              { key: 'status', label: 'Call Status Callback (HTTP POST)', value: statusWebhook },
            ].map((item) => (
              <div key={item.key}>
                <div className="text-xs font-medium text-[#526071]">{item.label}</div>
                <div className="mt-1.5 flex items-center gap-2">
                  <code className="flex-1 overflow-x-auto rounded-md border border-[#E2E6EC] bg-[#FAFBFD] px-3 py-2 text-xs text-[#0F172A] whitespace-nowrap">
                    {item.value}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copyText(item.key, item.value)}
                    className="flex min-h-[36px] items-center gap-1.5 rounded-md border border-[#E2E6EC] bg-white px-3 py-1.5 text-xs font-medium text-[#0F172A] hover:bg-[#F2F4F7] whitespace-nowrap shrink-0"
                  >
                    {copiedKey === item.key ? <Check className="h-3.5 w-3.5 text-[#15803D]" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copiedKey === item.key ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div>
            <div className="flex items-center justify-between">
              <div className="text-xs font-medium text-[#526071]">
                Live TwiML Response Preview
              </div>
              <button
                type="button"
                onClick={() => void copyText('twiml', twiml)}
                className="flex items-center gap-1.5 rounded px-2 py-1 text-xs font-medium text-[#0F172A] hover:bg-[#F2F4F7]"
              >
                {copiedKey === 'twiml' ? <Check className="h-3.5 w-3.5 text-[#15803D]" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedKey === 'twiml' ? 'Copied' : 'Copy XML'}</span>
              </button>
            </div>
            <pre className="mt-2 overflow-x-auto rounded-md bg-[#0F172A] p-4 text-xs leading-relaxed text-slate-200">
              {twiml}
            </pre>
          </div>
        </section>

        {/* Outbound Call Trigger & Readiness */}
        <aside className="flex flex-col gap-6">
          <form
            onSubmit={handleOutboundCall}
            className="rounded-lg border border-[#E2E6EC] bg-white p-6 space-y-4"
          >
            <div>
              <h3 className="font-display text-base font-semibold text-[#0F172A]">
                Trigger Outbound Call
              </h3>
              <p className="mt-1 text-sm text-[#526071]">
                Place a real phone call from your Twilio number so judges or teammates can pick up and speak with {selectedAgent.name}.
              </p>
            </div>

            <div>
              <label htmlFor="outbound-phone" className="block text-xs font-medium text-[#0F172A]">
                Destination Number (E.164)
              </label>
              <input
                id="outbound-phone"
                type="tel"
                required
                value={phoneNumber}
                onChange={(e) => setPhoneNumber(e.target.value)}
                placeholder="+14155550199"
                className="mt-1.5 min-h-[40px] w-full rounded-md border border-[#E2E6EC] px-3 font-mono text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus-visible:outline-2 focus-visible:outline-[#D92D41]"
              />
            </div>

            <button
              type="submit"
              disabled={calling}
              className="flex min-h-[40px] w-full items-center justify-center gap-2 rounded-md bg-[#D92D41] px-4 py-2 text-xs font-semibold text-white hover:bg-[#BE1F33] disabled:opacity-50 transition-colors"
            >
              <PhoneOutgoing className="h-3.5 w-3.5" />
              <span>{calling ? 'Dialing via Twilio…' : `Call with ${selectedAgent.name}`}</span>
            </button>

            {callFeedback && (
              <p
                className={`text-xs leading-relaxed ${
                  callFeedback.kind === 'error' ? 'text-[#991B1B]' : 'text-[#15803D]'
                }`}
              >
                {callFeedback.text}
              </p>
            )}
          </form>

          <section className="rounded-lg border border-[#E2E6EC] bg-white p-6 space-y-4">
            <h3 className="font-display text-base font-semibold text-[#0F172A]">
              Environment Checklist
            </h3>
            <p className="text-xs leading-relaxed text-[#526071]">
              Configure secrets in the Settings &gt; Secrets panel on the server. RelayDesk never asks for or stores keys in the browser.
            </p>
            <dl className="divide-y divide-[#E2E6EC] text-xs">
              <div className="flex items-center justify-between py-2.5">
                <dt className="font-mono text-[#0F172A]">GEMINI_API_KEY</dt>
                <dd className={health?.geminiConfigured ? 'font-medium text-[#15803D]' : 'text-[#526071]'}>
                  {health?.geminiConfigured ? 'Configured' : 'Missing'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="font-mono text-[#0F172A]">TWILIO_ACCOUNT_SID</dt>
                <dd className={health?.twilioConfigured ? 'font-medium text-[#15803D]' : 'text-[#526071]'}>
                  {health?.twilioConfigured ? 'Configured' : 'Optional for browser test'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="font-mono text-[#0F172A]">TWILIO_AUTH_TOKEN</dt>
                <dd className={health?.twilioConfigured ? 'font-medium text-[#15803D]' : 'text-[#526071]'}>
                  {health?.twilioConfigured ? 'Signature verified' : 'Optional for browser test'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="font-mono text-[#0F172A]">TWILIO_PHONE_NUMBER</dt>
                <dd className="font-mono text-[#0F172A] tabular-nums">
                  {health?.twilioPhoneNumber || 'Not set'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-[#0F172A]">Outbound Calling</dt>
                <dd className={health?.outboundCallsEnabled ? 'font-medium text-[#15803D]' : 'text-[#526071]'}>
                  {health?.outboundCallsEnabled ? 'Enabled (rate-limited)' : 'Disabled by default'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-[#0F172A]">Destination Allowlist</dt>
                <dd className="text-[#0F172A] tabular-nums">
                  {health?.destinationRestricted
                    ? `${health?.allowlistCount ?? 0} approved numbers`
                    : 'Unrestricted'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2.5">
                <dt className="text-[#0F172A]">Webhook Signatures</dt>
                <dd className={health?.signatureVerificationEnforced ? 'font-medium text-[#15803D]' : 'text-[#526071]'}>
                  {health?.signatureVerificationEnforced ? 'Enforced (fail-closed)' : 'Dev override'}
                </dd>
              </div>
            </dl>
          </section>
        </aside>
      </div>

      {/* Twilio Voice Stack Comparison */}
      <section className="overflow-x-auto rounded-lg border border-[#E2E6EC] bg-white">
        <div className="border-b border-[#E2E6EC] px-6 py-4">
          <h3 className="font-display text-base font-semibold text-[#0F172A]">
            Supported Twilio Voice Transports
          </h3>
        </div>
        <table className="w-full min-w-[640px] border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-[#E2E6EC] text-xs font-medium text-[#526071]">
              <th className="px-6 py-3">Transport</th>
              <th className="px-4 py-3">Endpoint in RelayDesk</th>
              <th className="px-4 py-3">Best Fit</th>
              <th className="px-6 py-3">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E2E6EC] text-xs">
            <tr>
              <td className="px-6 py-3.5 font-medium text-[#0F172A]">ConversationRelay</td>
              <td className="px-4 py-3.5 font-mono text-[#526071]">POST /twilio/voice · WS /twilio/relay</td>
              <td className="px-4 py-3.5 text-[#526071]">Fastest path: Twilio handles STT, TTS, and barge-in</td>
              <td className="px-6 py-3.5 font-medium text-[#15803D]">Ready</td>
            </tr>
            <tr>
              <td className="px-6 py-3.5 font-medium text-[#0F172A]">Media Streams</td>
              <td className="px-4 py-3.5 font-mono text-[#526071]">WS /twilio/media</td>
              <td className="px-4 py-3.5 text-[#526071]">Raw 8kHz mu-law audio stream lifecycle listener</td>
              <td className="px-6 py-3.5 text-[#0F172A]">Listener active</td>
            </tr>
            <tr>
              <td className="px-6 py-3.5 font-medium text-[#0F172A]">Browser Live Audio</td>
              <td className="px-4 py-3.5 font-mono text-[#526071]">WS /ws/live</td>
              <td className="px-4 py-3.5 text-[#526071]">Instant full-duplex mic test with Gemini Live</td>
              <td className="px-6 py-3.5 font-medium text-[#15803D]">Ready</td>
            </tr>
          </tbody>
        </table>
      </section>
    </div>
  );
}
