import { useState } from 'react';
import { Search } from 'lucide-react';
import type { CallSession, CallSource } from '../types/voice.ts';

interface CallLogsViewProps {
  calls: CallSession[];
  onStartDemoCall: () => void;
}

function sourceLabel(source: CallSource): string {
  switch (source) {
    case 'live-mic':
      return 'Live Mic';
    case 'twilio-phone':
      return 'Twilio Phone';
    default:
      return 'Relay Turn';
  }
}

export function CallLogsView({ calls, onStartDemoCall }: CallLogsViewProps) {
  const [sourceFilter, setSourceFilter] = useState<'all' | CallSource>('all');
  const [query, setQuery] = useState('');
  const [selectedCallId, setSelectedCallId] = useState<string | null>(calls[0]?.id ?? null);

  const filtered = calls.filter((call) => {
    if (sourceFilter !== 'all' && call.source !== sourceFilter) return false;
    if (query.trim()) {
      const q = query.toLowerCase();
      return (
        call.agentName.toLowerCase().includes(q) ||
        call.id.toLowerCase().includes(q) ||
        (call.fromNumber ?? '').toLowerCase().includes(q) ||
        call.messages.some((m) => m.text.toLowerCase().includes(q))
      );
    }
    return true;
  });

  const selectedCall =
    filtered.find((c) => c.id === selectedCallId) ?? filtered[0] ?? null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div
          role="tablist"
          aria-label="Filter calls by channel"
          className="flex items-center gap-1 rounded-md border border-[#E2E6EC] bg-white p-1"
        >
          {(
            [
              { id: 'all', label: 'All Calls' },
              { id: 'live-mic', label: 'Live Mic' },
              { id: 'relay-sim', label: 'Relay Turn' },
              { id: 'twilio-phone', label: 'Twilio Phone' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={sourceFilter === tab.id}
              onClick={() => setSourceFilter(tab.id)}
              className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                sourceFilter === tab.id
                  ? 'bg-[#0F172A] text-white'
                  : 'text-[#526071] hover:text-[#0F172A]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#7A8798]" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search transcript or line…"
            aria-label="Search call logs"
            className="min-h-[40px] w-full rounded-md border border-[#E2E6EC] bg-white pl-9 pr-3 text-sm text-[#0F172A] placeholder:text-[#7A8798] focus-visible:outline-2 focus-visible:outline-[#D92D41]"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-lg border border-[#E2E6EC] bg-white px-8 py-14 text-center">
          <h3 className="font-display text-base font-semibold text-[#0F172A]">
            No calls recorded yet
          </h3>
          <p className="mx-auto mt-2 max-w-md text-sm leading-relaxed text-[#526071]">
            Start a call in the Live Console or dial your connected Twilio number. Every transcript, tool action, and measured turn latency appears here automatically.
          </p>
          <button
            type="button"
            onClick={onStartDemoCall}
            className="mt-5 min-h-[40px] rounded-md bg-[#D92D41] px-4 py-2 text-xs font-semibold text-white hover:bg-[#BE1F33] transition-colors"
          >
            Go to Live Console
          </button>
        </div>
      ) : (
        <div className="grid gap-6 xl:grid-cols-[minmax(0,1.2fr)_minmax(340px,1fr)] items-stretch">
          <div className="overflow-x-auto rounded-lg border border-[#E2E6EC] bg-white">
            <table className="w-full min-w-[600px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[#E2E6EC] text-xs font-medium text-[#526071]">
                  <th className="px-5 py-3">Agent</th>
                  <th className="px-4 py-3">Channel</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Duration</th>
                  <th className="px-4 py-3 text-right">Avg Turn</th>
                  <th className="px-5 py-3 text-right">Tools</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E6EC]">
                {filtered.map((call) => {
                  const selected = selectedCall?.id === call.id;
                  return (
                    <tr
                      key={call.id}
                      onClick={() => setSelectedCallId(call.id)}
                      className={`cursor-pointer transition-colors ${
                        selected ? 'bg-[#F2F4F7]' : 'hover:bg-[#FAFBFD]'
                      }`}
                    >
                      <td className="px-5 py-3">
                        <div className="font-medium text-[#0F172A]">{call.agentName}</div>
                        <div className="font-mono text-xs text-[#526071] tabular-nums">
                          {new Date(call.startedAt).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                          {call.fromNumber ? ` · ${call.fromNumber}` : ''}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs text-[#526071]">
                        {sourceLabel(call.source)}
                      </td>
                      <td className="px-4 py-3 text-xs capitalize text-[#0F172A]">
                        {call.status}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-[#0F172A] tabular-nums">
                        {call.durationSec}s
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-xs text-[#0F172A] tabular-nums">
                        {call.avgLatencyMs !== null ? `${call.avgLatencyMs} ms` : '—'}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs text-[#0F172A] tabular-nums">
                        {call.toolCallCount}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <aside className="flex flex-col rounded-lg border border-[#E2E6EC] bg-white">
            {selectedCall ? (
              <>
                <div className="border-b border-[#E2E6EC] px-6 py-4">
                  <h3 className="font-display text-base font-semibold text-[#0F172A]">
                    {selectedCall.agentName}
                  </h3>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-[#526071] tabular-nums">
                    <span>{sourceLabel(selectedCall.source)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono">{selectedCall.id}</span>
                    {selectedCall.twilioCallSid && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">{selectedCall.twilioCallSid}</span>
                      </>
                    )}
                  </div>
                </div>
                <div className="max-h-[460px] flex-1 overflow-y-auto px-6 py-4 space-y-3">
                  {selectedCall.messages.map((msg) => (
                    <div key={msg.id} className="space-y-0.5 text-xs">
                      <div className="flex items-center justify-between text-[#526071]">
                        <span className="font-medium text-[#0F172A]">
                          {msg.speaker === 'tool'
                            ? `Tool · ${msg.toolName ?? 'action'}`
                            : msg.speaker === 'caller'
                              ? 'Caller'
                              : selectedCall.agentName}
                        </span>
                        <span className="font-mono tabular-nums">
                          {msg.latencyMs ? `${msg.latencyMs} ms` : new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                        </span>
                      </div>
                      <p className="text-sm leading-relaxed text-[#334155]">
                        {msg.speaker === 'tool' && msg.toolResult
                          ? JSON.stringify(msg.toolResult)
                          : msg.text}
                      </p>
                    </div>
                  ))}
                </div>
              </>
            ) : null}
          </aside>
        </div>
      )}
    </div>
  );
}
