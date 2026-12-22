import type { VoiceAgent } from '../src/types/voice.ts';
import type { RelayDeskStore } from './store.ts';
import type { AgentTurnRunner, AgentTurnRunnerResult } from './gemini.ts';

function extractDispatchLocation(text: string): string | null {
  const highway = text.match(/\b((?:I|US|SR|State Route|Highway|Route)[-\s]?\d{1,4}(?:\s+(?:East|West|North|South))?(?:\s+near\s+mile\s+marker\s+\d{1,4})?)\b/i);
  if (highway?.[1]) return highway[1].trim().slice(0, 180);
  const address = text.match(/\b(\d{1,6}\s+[A-Za-z0-9 .'-]{2,55}\b(?:Street|St|Road|Rd|Avenue|Ave|Boulevard|Blvd|Drive|Dr|Lane|Ln|Highway|Hwy))\b/i);
  if (address?.[1]) return address[1].trim().slice(0, 180);
  return null;
}

function inferIssue(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\b(bl(e|o)w(?:n)?\s+(?:a\s+)?tire|flat tire|tire failure|puncture)\b/.test(lower)) {
    return /\b(block(?:ing)?|stuck)\b.{0,30}\b(shoulder|lane|road|traffic)\b/.test(lower) ||
      /\b(shoulder|lane)\b.{0,30}\b(block(?:ed|ing)?)\b/.test(lower)
      ? 'Tire failure; vehicle obstructing the roadside'
      : 'Tire failure';
  }
  if (/\b(engine (?:failure|trouble)|overheat(?:ed|ing)?|broke down|breakdown)\b/.test(lower)) return 'Vehicle breakdown';
  if (/\b(battery|dead battery|won't start|will not start)\b/.test(lower)) return 'Vehicle will not start';
  return null;
}

export const runSimulationTurn: AgentTurnRunner = async ({ agent, callId, callerText, store }) => {
  const started = Date.now();
  if (!agent.toolNames.includes('dispatchUnit')) {
    return {
      replyText: 'This deterministic demo currently supports the Harborline dispatch workflow. Select Harborline Dispatch to create a test dispatch ticket.',
      latencyMs: Math.max(1, Date.now() - started),
      toolsExecuted: [],
    };
  }

  const issue = inferIssue(callerText);
  const dispatchIntent = /\b(dispatch|roadside|tow|tire|puncture|breakdown|broke down|won't start|will not start)\b/i.test(callerText);
  if (!dispatchIntent || !issue) {
    return {
      replyText: 'I can create a dispatch ticket for a roadside issue. What happened to the vehicle?',
      latencyMs: Math.max(1, Date.now() - started),
      toolsExecuted: [],
    };
  }

  const location = extractDispatchLocation(callerText);
  if (!location) {
    return {
      replyText: 'I have the roadside issue, but I need the road or street and nearest mile marker or address before I can create a dispatch ticket.',
      latencyMs: Math.max(1, Date.now() - started),
      toolsExecuted: [],
    };
  }

  const vehicleMatch = callerText.match(/\b(delivery van|van|pickup truck|truck|car|motorcycle|bus)\b/i);
  const urgent = /\b(injured|injury|fire|in the travel lane|blocking a lane|blocking traffic|collision)\b/i.test(callerText);
  const args: Record<string, unknown> = {
    location,
    issue,
    ...(vehicleMatch?.[1] ? { vehicle: vehicleMatch[1] } : {}),
    severity: urgent ? 'urgent' : 'priority',
  };
  const result = store.executeToolAction(callId, 'dispatchUnit', args);
  store.appendCallMessage(callId, {
    speaker: 'tool',
    text: result.ok === true ? 'dispatchUnit executed in deterministic simulation' : 'dispatchUnit rejected',
    toolName: 'dispatchUnit',
    toolArgs: args,
    toolResult: result,
  });

  const toolsExecuted = [{ name: 'dispatchUnit', args, result }];
  const replyText = result.ok === true
    ? `Simulation dispatch created. Confirmation ${String(result.confirmationCode)}; ${String(result.assignedUnit)} assigned; estimated arrival ${String(result.etaMinutes)} minutes. This is a local demo record, not a real-world dispatch.`
    : 'I could not create the dispatch ticket. Please verify the details and try again.';
  return { replyText, latencyMs: Math.max(1, Date.now() - started), toolsExecuted };
};