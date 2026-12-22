import {
  FileText,
  History,
  PhoneCall,
  Radio,
  Users,
} from 'lucide-react';
import type { VoiceAgent } from '../types/voice.ts';

export type NavTab = 'console' | 'agents' | 'calls' | 'twilio' | 'submission';

interface SidebarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  agents: VoiceAgent[];
  selectedAgentId: string;
  onSelectAgent: (id: string) => void;
  liveCallCount: number;
  callCount: number;
  onLogout?: () => void;
}

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: typeof Radio }> = [
  { id: 'console', label: 'Live Console', icon: Radio },
  { id: 'agents', label: 'Agents', icon: Users },
  { id: 'calls', label: 'Call Logs', icon: History },
  { id: 'twilio', label: 'Twilio Setup', icon: PhoneCall },
  { id: 'submission', label: 'Submission Kit', icon: FileText },
];

export function Sidebar({
  activeTab,
  onSelectTab,
  agents,
  selectedAgentId,
  onSelectAgent,
  liveCallCount,
  callCount,
  onLogout,
}: SidebarProps) {
  return (
    <aside className="flex w-full shrink-0 flex-col border-b border-[#E2E6EC] bg-white lg:h-screen lg:w-[252px] lg:sticky lg:top-0 lg:border-r lg:border-b-0">
      <div className="flex h-16 items-center justify-between border-b border-[#E2E6EC] px-6">
        <button
          type="button"
          onClick={() => onSelectTab('console')}
          className="font-display text-lg font-bold tracking-tight text-[#0F172A] whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D92D41]"
        >
          RelayDesk
        </button>
      </div>

      <nav aria-label="Primary navigation" className="flex gap-1 overflow-x-auto px-3 py-3 lg:flex-col lg:py-4">
        {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
          const isActive = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => onSelectTab(id)}
              className={`flex min-h-[40px] items-center justify-between rounded-md px-3 py-2 text-left text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D92D41] ${
                isActive
                  ? 'bg-[#F2F4F7] text-[#0F172A]'
                  : 'text-[#526071] hover:bg-[#F6F7F9] hover:text-[#0F172A]'
              }`}
            >
              <span className="flex items-center gap-2.5">
                <Icon className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                <span>{label}</span>
              </span>
              {id === 'calls' && callCount > 0 && (
                <span className="ml-2 font-mono text-xs text-[#526071] tabular-nums">
                  {callCount}
                </span>
              )}
              {id === 'console' && liveCallCount > 0 && (
                <span className="ml-2 flex items-center gap-1.5 text-xs font-medium text-[#D92D41] tabular-nums">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#D92D41]" aria-hidden="true" />
                  <span>{liveCallCount}</span>
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <div className="hidden flex-1 flex-col justify-between border-t border-[#E2E6EC] px-4 py-5 lg:flex">
        <div className="space-y-2.5">
          <div className="px-2 text-xs font-medium text-[#526071]">
            Active line
          </div>
          <div className="space-y-1">
            {agents.map((agent) => {
              const selected = agent.id === selectedAgentId;
              return (
                <button
                  key={agent.id}
                  type="button"
                  onClick={() => {
                    onSelectAgent(agent.id);
                    onSelectTab('console');
                  }}
                  className={`flex w-full items-center gap-3 rounded-md px-2 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#D92D41] ${
                    selected
                      ? 'bg-[#F2F4F7] text-[#0F172A]'
                      : 'text-[#526071] hover:bg-[#F6F7F9] hover:text-[#0F172A]'
                  }`}
                >
                  <div className="h-8 w-8 shrink-0 overflow-hidden rounded-full bg-[#E2E6EC]">
                    <img
                      src={agent.avatarUrl}
                      alt={agent.name}
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-cover object-top"
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-[#0F172A]">
                      {agent.name}
                    </div>
                    <div className="truncate text-xs text-[#526071]">
                      {agent.track === 'track-2' ? 'Track 2 · NPC' : 'Track 1 · Agent'}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="border-t border-[#E2E6EC] px-2 pt-4 text-xs leading-relaxed text-[#526071] space-y-2">
          <div>
            <div>Twilio Voice AI Studio</div>
            <div className="mt-0.5 font-mono text-[11px] tabular-nums">
              Deadline · 26 Jan 2027
            </div>
          </div>
          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              className="text-xs font-medium text-[#526071] hover:text-[#0F172A] underline underline-offset-2 transition-colors"
            >
              Sign out
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
