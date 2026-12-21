import type { VoiceAgent } from '../types/voice.ts';

export const MIT_LICENSE_TEXT = `MIT License

Copyright (c) 2026 RelayDesk Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

export function buildDefaultDescription(agent: VoiceAgent, appUrl: string): string {
  return `# RelayDesk — ${agent.name}

**Track:** ${agent.trackLabel}

## What it does
${agent.description}

Instead of leaving callers trapped in hold music or rigid DTMF menus, RelayDesk answers the phone with a responsive, interruptible voice AI agent that listens naturally, executes real actions mid-call (${agent.toolNames.join(', ')}), and updates a live operator console in real time.

## Who it is for
- **Track 1 teams** running after-hours dispatch, booking, roadside assistance, or concierge hotlines that need structured tickets and reservations created during a phone call.
- **Track 2 creators** building interactive audio fiction, mysteries, and character hotlines where caller choices change live world state.

## How it uses Twilio
- **Twilio ConversationRelay TwiML Webhook** (\`${appUrl}/twilio/voice\`): Returns escaped TwiML pointing inbound and outbound calls straight to our WebSocket relay with \`interruptible="true"\` and DTMF detection.
- **ConversationRelay WebSocket Server** (\`/twilio/relay\`): Processes \`setup\`, \`prompt\`, \`dtmf\`, and \`interrupt\` frames, executes Gemini function calls against server state, and streams natural spoken replies back over the phone call.
- **Outbound Call Trigger** (\`/api/twilio/call\`): Lets judges trigger a live outbound phone call via the Twilio REST API once server-side credentials are configured.
- **Live Browser Call Desk**: Uses \`gemini-4-live\` full-duplex WebSocket audio alongside \`gemini-helium\` ConversationRelay turns and \`gemini-3.8\` TTS so anyone can test immediately in the browser.`;
}

export function buildDefaultVideoScript(agent: VoiceAgent): string {
  return `# 3-Minute Demo Video Script — ${agent.name}

Target runtime: 2:35 (strictly under the 3:00 cap).

**0:00 – 0:15 | Live Call Cold Open**
- *Visual:* Open directly on RelayDesk Live Console with ${agent.name} connected. No intro slide or loading screen.
- *Action:* Press **Start Live Call**. Speak immediately: "${agent.starterPrompts[0] ?? 'Hello, I need help right away.'}"
- *Audio:* Let ${agent.name} answer naturally with voice and create a live action record on the right panel.

**0:15 – 0:55 | Mid-Call Tool Execution & Interruption**
- *Visual:* Keep the transcript and Live Action Board side by side.
- *Action:* Interrupt ${agent.name} mid-sentence with a follow-up detail ("${agent.starterPrompts[1] ?? 'Actually, update that request now.'}").
- *Voiceover:* Explain that ConversationRelay and Gemini Live handle natural barge-in while executing real tools (${agent.toolNames.join(', ')}).

**0:55 – 1:40 | Twilio Phone Integration**
- *Visual:* Switch to **Twilio Setup**.
- *Show:* Point at the live \`/twilio/voice\` TwiML webhook, the \`wss://.../twilio/relay\` WebSocket endpoint, the generated \`<ConversationRelay>\` XML, and the E.164 outbound call trigger.
- *Voiceover:* "Every inbound Twilio call hits our Express webhook and streams straight into the same Gemini tool loop you just saw."

**1:40 – 2:15 | Track 1 & Track 2 Flexibility**
- *Visual:* Open **Agents** and switch between Harborline Dispatch, Hotel Vesper Desk, and Captain Marek.
- *Action:* Click **Preview Voice** on one alternate persona and show the live persona editor.

**2:15 – 2:35 | Wrap & Call Logs**
- *Visual:* Open **Call Logs** showing the recorded call, duration, tool actions, and measured turn latency.
- *Close:* Read the test access details clearly and end cleanly.`;
}

export function buildDefaultArchitecture(agent: VoiceAgent, appUrl: string): string {
  return `# RelayDesk Architecture Write-Up

## End-to-End Call Flow
1. **Inbound or Outbound PSTN Call (Twilio)**
   - Caller dials a Twilio phone number (or a judge triggers \`POST /api/twilio/call\`).
   - Twilio sends a webhook to \`POST ${appUrl}/twilio/voice?agentId=${agent.id}\`.
   - When \`TWILIO_AUTH_TOKEN\` is configured, the server verifies \`X-Twilio-Signature\` via HMAC-SHA1 and constant-time comparison.
   - Express responds with XML-escaped TwiML containing \`<Connect><ConversationRelay url="wss://.../twilio/relay" interruptible="true" dtmfDetection="true" /></Connect>\`.

2. **Real-Time WebSocket Relay (\`/twilio/relay\`)**
   - Handles Twilio \`setup\`, \`prompt\`, \`dtmf\`, and \`interrupt\` JSON frames.
   - Runs a stateless Gemini Interactions API turn (\`gemini-helium\`, \`thinking_level: "minimal"\`, \`store: false\`) with custom tool schemas (${agent.toolNames.join(', ')}).
   - Tool executions update the authoritative server store and broadcast live deltas over \`/ws/events\` so connected browser consoles reflect every ticket, reservation, or lighthouse log entry instantly.

3. **Full-Duplex Browser Voice Bridge (\`/ws/live\`)**
   - Streams 16kHz mono PCM audio from the browser microphone to \`gemini-4-live\` on \`v1beta\`.
   - Receives 24kHz PCM audio output played back via a gapless \`AudioContext\` scheduler, alongside live input/output audio transcription and real tool call execution.

4. **Security & Secrets Boundary**
   - \`GEMINI_API_KEY\`, \`TWILIO_ACCOUNT_SID\`, \`TWILIO_AUTH_TOKEN\`, and \`TWILIO_PHONE_NUMBER\` reside strictly in server-side environment variables.
   - TwiML strings are XML-escaped, outbound phone inputs are validated against strict E.164 format, and the browser never accesses API credentials.`;
}

export function formatTwimlSnippet(agent: VoiceAgent, relayWsUrl: string): string {
  const esc = (v: string) =>
    v
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&apos;');

  const fullWs = `${relayWsUrl}?agentId=${encodeURIComponent(agent.id)}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay
      url="${esc(fullWs)}"
      voice="${esc(agent.twilioVoice)}"
      language="${esc(agent.language)}"
      welcomeGreeting="${esc(agent.greeting)}"
      interruptible="true"
      dtmfDetection="true"
    />
  </Connect>
</Response>`;
}
