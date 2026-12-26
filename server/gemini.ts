import { GoogleGenAI, Type, type FunctionDeclaration } from '@google/genai';
import type { HackathonDraft, VoiceAgent } from '../src/types/voice.ts';
import type { RelayDeskStore } from './store.ts';

// Verified supported model identifiers against live @google/genai v2.32.0 / v1beta catalog
export const GEMINI_MODELS = {
  relay: 'gemini-helium',
  live: 'gemini-4-live',
  ttsFast: 'gemini-3.8-flash-lite-tts',
  ttsExpressive: 'gemini-3.8-flash-tts',
} as const;

function requireGeminiApiKey(): string {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === 'MY_GEMINI_API_KEY') {
    throw new Error('Gemini API key is not configured. Use Relay Turn simulation or configure a server-side key.');
  }
  return key;
}

let aiClient: GoogleGenAI | undefined;
let audioClient: GoogleGenAI | undefined;
let liveClient: GoogleGenAI | undefined;

export function getGeminiAi(): GoogleGenAI {
  return (aiClient ??= new GoogleGenAI({
    apiKey: requireGeminiApiKey(),
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  }));
}

export function getGeminiAudioAi(): GoogleGenAI {
  return (audioClient ??= new GoogleGenAI({
    apiKey: requireGeminiApiKey(),
    apiVersion: 'v1beta',
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  }));
}

export function getGeminiLiveAi(): GoogleGenAI {
  return (liveClient ??= new GoogleGenAI({
    apiKey: requireGeminiApiKey(),
    apiVersion: 'v1beta',
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  }));
}

export type LiveSessionConnectParams = Parameters<GoogleGenAI['live']['connect']>[0];

export interface RelayTurnMessage {
  speaker: 'caller' | 'agent';
  text: string;
}

export interface AgentToolDef {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const TOOL_CATALOG: Record<string, AgentToolDef> = {
  prepareDispatch: {
    type: 'function',
    name: 'prepareDispatch',
    description: 'Validate safe, complete roadside details and return the exact simulated dispatch read-back. This only stages confirmation and never creates a ticket. Say the returned readBackText exactly, then wait for the caller to clearly authorize. Do not call dispatchUnit until they do.',
    parameters: {
      type: 'object',
      properties: {
        vehicle: { type: 'string', description: 'Exact caller-provided vehicle description.' },
        issue: { type: 'string', description: 'Exact concise caller issue summary.' },
        location: { type: 'string', description: 'Exact caller location, road, address, mile marker, or parking facility.' },
        severity: { type: 'string', description: 'One of routine, priority, or urgent.' },
      },
      required: ['vehicle', 'issue', 'location', 'severity'],
    },
  },
  dispatchUnit: {
    type: 'function',
    name: 'dispatchUnit',
    description: 'Create a simulated local demo dispatch record only after the caller explicitly authorizes the exact prepared read-back. No real crew is contacted or dispatched.',
    parameters: {
      type: 'object',
      properties: {
        location: {
          type: 'string',
          description: 'Street address, highway, mile marker, or landmark.',
        },
        issue: {
          type: 'string',
          description: 'Brief summary of the breakdown, lockout, hazard, or field issue.',
        },
        vehicle: {
          type: 'string',
          description: 'Vehicle make, model, color, or unit ID.',
        },
        severity: {
          type: 'string',
          description: 'One of routine, priority, or urgent.',
        },
        confirmationToken: {
          type: 'string',
          description: 'One-use token returned by prepareDispatch for the exact details the caller just confirmed.',
        },
      },
      required: ['location', 'issue', 'vehicle', 'severity', 'confirmationToken'],
    },
  },
  updateTicketStatus: {
    type: 'function',
    name: 'updateTicketStatus',
    description: 'Update only a simulated local demo record using its exact confirmation code. This does not contact a real driver or crew and does not change any real dispatch status. Allowed demo transitions are dispatched to en_route to resolved.',
    parameters: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: 'Required dispatch confirmation code such as HD-4821.',
        },
        status: {
          type: 'string',
          description: 'Required next status: en_route or resolved.',
        },
      },
      required: ['code', 'status'],
    },
  },
  checkAvailability: {
    type: 'function',
    name: 'checkAvailability',
    description: 'Check live room availability, nightly rates, and hotel policies.',
    parameters: {
      type: 'object',
      properties: {
        roomType: {
          type: 'string',
          description: 'Optional room type requested by the caller.',
        },
      },
    },
  },
  createReservation: {
    type: 'function',
    name: 'createReservation',
    description: 'Book a confirmed room reservation at Hotel Vesper.',
    parameters: {
      type: 'object',
      properties: {
        guestName: {
          type: 'string',
          description: 'Full name of the primary guest.',
        },
        roomType: {
          type: 'string',
          description: 'Standard King, Courtyard Queen, or Harbor Suite.',
        },
        checkInDate: {
          type: 'string',
          description: 'Check-in date described by the caller.',
        },
        nights: {
          type: 'number',
          description: 'Number of nights to reserve.',
        },
        specialRequest: {
          type: 'string',
          description: 'Any arrival time, floor, or amenity request.',
        },
      },
      required: ['guestName', 'roomType', 'checkInDate', 'nights'],
    },
  },
  recordLighthouseClue: {
    type: 'function',
    name: 'recordLighthouseClue',
    description: 'Write a clue, sighting, vessel report, or weather note into the Lighthouse 14 logbook.',
    parameters: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          description: 'One of clue, weather, foghorn, or vessel.',
        },
        title: {
          type: 'string',
          description: 'Short title for the station log entry.',
        },
        detail: {
          type: 'string',
          description: 'Concise factual detail reported during the call.',
        },
      },
      required: ['title', 'detail'],
    },
  },
  toggleFoghorn: {
    type: 'function',
    name: 'toggleFoghorn',
    description: 'Sound or silence the Lighthouse 14 steam foghorn.',
    parameters: {
      type: 'object',
      properties: {
        active: {
          type: 'boolean',
          description: 'True to sound the foghorn, false to silence it.',
        },
        reason: {
          type: 'string',
          description: 'Brief reason for toggling the foghorn.',
        },
      },
      required: ['active'],
    },
  },
  updateSeaCondition: {
    type: 'function',
    name: 'updateSeaCondition',
    description: 'Update recorded visibility, wind speed, and sea summary at Lighthouse 14.',
    parameters: {
      type: 'object',
      properties: {
        visibilityMeters: {
          type: 'number',
          description: 'Estimated visibility in meters.',
        },
        windKnots: {
          type: 'number',
          description: 'Wind speed in knots.',
        },
        summary: {
          type: 'string',
          description: 'Short weather and sea summary.',
        },
      },
    },
  },
};

export function getAgentInteractionTools(agent: VoiceAgent): AgentToolDef[] {
  const toolNames = agent.toolNames.includes('dispatchUnit') && !agent.toolNames.includes('prepareDispatch')
    ? [...agent.toolNames, 'prepareDispatch']
    : agent.toolNames;
  return toolNames
    .map((name) => TOOL_CATALOG[name])
    .filter((def): def is AgentToolDef => Boolean(def));
}

export function getAgentLiveFunctionDeclarations(agent: VoiceAgent): FunctionDeclaration[] {
  const mapType = (val: unknown): Type => {
    switch (val) {
      case 'number':
      case 'integer':
        return Type.NUMBER;
      case 'boolean':
        return Type.BOOLEAN;
      case 'array':
        return Type.ARRAY;
      case 'object':
        return Type.OBJECT;
      default:
        return Type.STRING;
    }
  };

  return getAgentInteractionTools(agent).map((tool) => {
    const rawProps = (tool.parameters.properties ?? {}) as Record<
      string,
      { type?: string; description?: string }
    >;
    const properties: Record<string, { type: Type; description?: string }> = {};
    for (const [key, prop] of Object.entries(rawProps)) {
      properties[key] = {
        type: mapType(prop.type),
        description: prop.description,
      };
    }
    return {
      name: tool.name,
      description: tool.description,
      parameters: {
        type: Type.OBJECT,
        properties,
        required: Array.isArray(tool.parameters.required)
          ? (tool.parameters.required as string[])
          : undefined,
      },
    };
  });
}

function buildConversationInput(
  history: RelayTurnMessage[],
  latestCallerText: string
): Array<Record<string, unknown>> {
  const turns: Array<Record<string, unknown>> = [];
  for (const item of history.slice(-16)) {
    if (!item.text.trim()) continue;
    if (item.speaker === 'caller') {
      turns.push({
        type: 'user_input',
        content: [{ type: 'text', text: item.text }],
      });
    } else {
      turns.push({
        type: 'model_output',
        content: [{ type: 'text', text: item.text }],
      });
    }
  }
  turns.push({
    type: 'user_input',
    content: [{ type: 'text', text: latestCallerText }],
  });
  return turns;
}

export interface AgentTurnRunnerResult {
  replyText: string;
  latencyMs: number;
  toolsExecuted: Array<{ name: string; args: Record<string, unknown>; result: Record<string, unknown> }>;
}

export type AgentTurnRunner = (params: {
  agent: VoiceAgent;
  callId: string;
  history: RelayTurnMessage[];
  callerText: string;
  store: RelayDeskStore;
}) => Promise<AgentTurnRunnerResult>;

export const runAgentTurn: AgentTurnRunner = async (params) => {
  const started = Date.now();
  const tools = getAgentInteractionTools(params.agent);
  const inputSteps = buildConversationInput(params.history, params.callerText);
  const toolsExecuted: Array<{
    name: string;
    args: Record<string, unknown>;
    result: Record<string, unknown>;
  }> = [];

  const commonParams = {
    model: GEMINI_MODELS.relay,
    system_instruction: params.agent.systemPrompt,
    generation_config: {
      thinking_level: 'minimal' as const,
    },
    ...(tools.length > 0 ? { tools } : {}),
    store: false,
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let currentInteraction: any = await getGeminiAi().interactions.create({
    ...commonParams,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    input: inputSteps as any,
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let rollingSteps: any[] = [...inputSteps];

  for (let round = 0; round < 3; round++) {
    const steps = Array.isArray(currentInteraction.steps) ? currentInteraction.steps : [];
    const functionCalls = steps.filter(
      (step: { type?: string }) => step?.type === 'function_call'
    );
    if (functionCalls.length === 0) break;

    const resultSteps = functionCalls.map(
      (call: { id: string; name: string; arguments?: Record<string, unknown> }) => {
        const args = (call.arguments && typeof call.arguments === 'object')
          ? call.arguments
          : {};
        const result = params.store.executeToolAction(params.callId, call.name, args);
        if (result.errorCode === 'TURN_CANCELLED') {
          throw new Error('Turn cancelled before tool execution.');
        }
        toolsExecuted.push({ name: call.name, args, result });
        params.store.appendCallMessage(params.callId, {
          speaker: 'tool',
          text: `${call.name} executed`,
          toolName: call.name,
          toolArgs: args,
          toolResult: result,
        });
        return {
          type: 'function_result' as const,
          call_id: call.id,
          name: call.name,
          result: JSON.stringify(result),
        };
      }
    );

    rollingSteps = [...rollingSteps, ...steps, ...resultSteps];
    currentInteraction = await getGeminiAi().interactions.create({
      ...commonParams,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      input: rollingSteps as any,
    });
  }

  const replyText =
    (typeof currentInteraction.output_text === 'string' && currentInteraction.output_text.trim()) ||
    'I heard you, go ahead and say that one more time.';

  const latencyMs = Math.max(1, Date.now() - started);
  return { replyText, latencyMs, toolsExecuted };
};

export async function synthesizeSpeechWav(params: {
  text: string;
  voice: string;
  style?: string;
  model?: 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts';
}): Promise<{ base64Wav: string; mimeType: string }> {
  const safeText = params.text.trim().slice(0, 600);
  const model = params.model ?? GEMINI_MODELS.ttsFast;

  const interaction = await getGeminiAudioAi().interactions.create({
    model,
    input: [
      {
        type: 'text',
        text: safeText,
        annotations: [
          {
            type: 'speech_metadata',
            style: params.style || 'Natural, conversational telephone voice',
          },
        ],
      },
    ],
    response_format: { type: 'audio' },
    generation_config: {
      speech_config: [
        {
          language: 'en-US',
          voice: params.voice || 'Kore',
        },
      ],
    },
    store: false,
  });

  const data = interaction.output_audio?.data;
  if (!data) {
    throw new Error('Speech synthesis did not return audio bytes.');
  }

  return {
    base64Wav: data,
    mimeType: interaction.output_audio?.mime_type || 'audio/wav',
  };
}

export async function draftHackathonSubmission(params: {
  agent: VoiceAgent;
  kind: HackathonDraft['kind'];
  appUrl: string;
}): Promise<HackathonDraft> {
  const promptByKind: Record<HackathonDraft['kind'], { title: string; prompt: string }> = {
    description: {
      title: 'Devpost Project Description',
      prompt: `Write a sharp, authentic, judge-friendly Devpost project description (plain Markdown, around 260-340 words) for a Twilio Voice AI Hackathon submission built on RelayDesk featuring the voice agent "${params.agent.name}" (${params.agent.trackLabel}).
Include:
- What the agent does (real-time voice phone agent with live function calling: ${params.agent.toolNames.join(', ') || 'conversational turn-taking'})
- Who it is for
- How it uses Twilio (ConversationRelay WebSocket at /twilio/relay, TwiML webhook at /twilio/voice, outbound call trigger, and real-time call monitoring dashboard)
- How it uses Google Gemini (gemini-4-live for full-duplex browser voice testing, gemini-helium for low-latency ConversationRelay turns with tool calls, and gemini-3.8 TTS)
Keep it concrete, grounded, and free of buzzwords or fake metrics. App URL: ${params.appUrl}.`,
    },
    'video-script': {
      title: '3-Minute Demo Video Script',
      prompt: `Write a tight, timed YouTube demo video script strictly under 2 minutes 45 seconds for the Twilio Voice AI Hackathon submission "${params.agent.name}" (${params.agent.trackLabel}) running on RelayDesk.
Follow the official hackathon advice:
- Show a live call working inside the first 10-15 seconds.
- Cut setup, loading screens, and dead air.
- Save the team story for the written description.
Format as clear time-coded beats (e.g., 0:00-0:15, 0:15-0:55, etc.) with spoken dialogue and exact on-screen cues.`,
    },
    architecture: {
      title: 'Technical Architecture Write-Up',
      prompt: `Write a concise, clear technical architecture write-up (plain Markdown, ~300 words) explaining how RelayDesk connects a Twilio phone call (${params.appUrl}/twilio/voice and wss ConversationRelay /twilio/relay) to Google Gemini (gemini-helium Interactions API with function calling, gemini-4-live full-duplex browser audio bridge, and gemini-3.8 TTS) plus the Express + SQLite + WebSocket live state board for "${params.agent.name}".
Cover: call lifecycle, turn-taking & barge-in interruption handling, tool execution path (${params.agent.toolNames.join(', ') || 'none'}), security safeguards (operator auth, fail-closed X-Twilio-Signature HMAC verification on HTTP and WS handshake, outbound call allowlist & rate limits, E.164 validation), and local/Cloud Run deployment.`,
    },
  };

  const selected = promptByKind[params.kind];
  const interaction = await getGeminiAi().interactions.create({
    model: GEMINI_MODELS.relay,
    input: selected.prompt,
    system_instruction:
      'You are an experienced technical writer helping a hackathon builder submit a crisp, clear, honest engineering project. Write directly without filler intros.',
    store: false,
  });

  const content = interaction.output_text?.trim();
  if (!content) {
    throw new Error('Could not generate submission copy.');
  }

  return {
    kind: params.kind,
    title: selected.title,
    content,
    generatedAt: new Date().toISOString(),
  };
}
