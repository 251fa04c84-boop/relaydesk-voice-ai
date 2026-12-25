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
  const isHarborline = agent.id === 'harborline-dispatch';
  return `# RelayDesk — ${agent.name}

**Track:** ${agent.trackLabel}

## What it does
${agent.description}

RelayDesk combines a traceable operator console with configurable voice integrations. The verified no-key Harborline experience is a deterministic, text-based local simulation: it requires explicit caller safety confirmation, blocks dispatch when the caller may be unsafe, records each simulated action, prevents duplicate dispatch records per call, and persists operator status updates. Its dispatch records, assigned units, confirmation codes, and ETAs are synthetic demo values. No real crew is contacted, no real-world dispatch is made, and the recorded status does not describe a real field response.

${isHarborline ? 'For Harborline, the no-key path demonstrates safety-aware dispatch handling and persistent local records without claiming real-world service.' : 'The no-key deterministic simulation currently supports Harborline Dispatch; the other agent workflows require a configured Gemini provider.'} Gemini-powered turns and browser microphone voice, and Twilio ConversationRelay PSTN calls, are implemented integration paths that require provider configuration. They should be presented as live capabilities only after separate end-to-end verification.

## Who it is for
- **Track 1 teams** exploring after-hours dispatch, booking, roadside assistance, or concierge workflows with structured local records.
- **Track 2 creators** building interactive audio fiction, mysteries, and character hotlines where caller choices change live world state.

## How it uses Twilio
- **Twilio ConversationRelay integration** (\`${appUrl}/twilio/voice\`, \`/twilio/relay\`): The webhook returns escaped TwiML and the relay handles ConversationRelay frames. Live PSTN use requires Twilio credentials and public endpoint configuration; it has not been verified with a live call here.
- **Outbound call integration** (\`/api/twilio/call\`): The authenticated route can request a call through the Twilio REST API when credentials, outbound opt-in, and destination controls are configured. It has not been verified against a live Twilio account.
- **Gemini and browser voice integration**: Gemini-powered turns, TTS, and full-duplex browser microphone sessions are implemented for configured Gemini access. The no-key Harborline demo is text-based and does not provide Gemini speech or browser voice.`;
}

export function buildDefaultVideoScript(agent: VoiceAgent): string {
  return `# 3-Minute Demo Video Script — ${agent.name}

Demo shown: RelayDesk’s verified Harborline Dispatch text simulation.

Target runtime: 2:35 (strictly under the 3:00 cap). Demonstrate the verified deterministic Harborline text workflow. Do not imply that this no-key run is a live phone call or real dispatch.

**0:00 – 0:25 | Deterministic Text Demo**
- *Visual:* Open RelayDesk, select **Harborline Dispatch**, choose **Relay Turn + TTS**, and show **Execution: Deterministic simulation**.
- *Action:* Start a call session and enter: “I’m in a safe place away from traffic.” Explain that this verified no-key path uses text turns; it does not provide Gemini speech or a live phone call.

**0:25 – 1:10 | Safety-Gated Dispatch Record**
- *Visual:* Keep the transcript beside the Dispatch Board.
- *Action:* Enter “My car has a flat tire.” Show that the simulation requests a location and creates no record yet. Then enter “I’m on I-90 mile 14.”
- *Voiceover:* Point out the explicit safety requirement and that a caller reporting an unsafe position is blocked until they explicitly confirm they have reached safety.

**1:10 – 1:50 | Traceability and Duplicate Prevention**
- *Visual:* Show the single **SIMULATED · LOCAL DEMO** card, its confirmation code, synthetic unit, demo ETA, location, and dispatched status.
- *Voiceover:* Explain that the record is persisted locally and idempotency prevents a second dispatch record for the same call. The displayed unit, code, ETA, and status are demo data; no crew is contacted.

**1:50 – 2:15 | Persistent Operator Updates**
- *Action:* As the operator, change the card to **En Route**, then **Resolved**. Refresh or revisit the board and show the persisted status.

**2:15 – 2:35 | Configurable Integrations**
- *Visual:* Show the Twilio Setup endpoints and generated TwiML as integration configuration surfaces.
- *Close:* State that Gemini browser voice and Twilio PSTN paths require provider configuration and separate live verification; do not present them as tested in this text demo.`;
}

export function buildDefaultArchitecture(agent: VoiceAgent, appUrl: string): string {
  return `# RelayDesk Architecture Write-Up

## End-to-End Call Flow
1. **Inbound or Outbound PSTN Call (Twilio)**
   - Caller dials a Twilio phone number (or a judge triggers \`POST /api/twilio/call\`).
   - Twilio sends a webhook to \`POST ${appUrl}/twilio/voice?agentId=${agent.id}\`.
   - In production, missing Twilio auth configuration fails closed; when configured, the server verifies \`X-Twilio-Signature\` via HMAC-SHA1 and constant-time comparison. Live PSTN behavior requires provider setup and end-to-end verification.
   - Express responds with XML-escaped TwiML containing \`<Connect><ConversationRelay url="wss://.../twilio/relay" interruptible="true" dtmfDetection="true" /></Connect>\`.

2. **Real-Time WebSocket Relay (\`/twilio/relay\`)**
   - Handles Twilio \`setup\`, \`prompt\`, \`dtmf\`, and \`interrupt\` JSON frames.
   - With Gemini configured, runs a stateless Gemini Interactions API turn (\`gemini-helium\`, \`thinking_level: "minimal"\`, \`store: false\`) with custom tool schemas (${agent.toolNames.join(', ')}). Without a Gemini key, Relay Turn uses the deterministic text simulation for Harborline Dispatch.
   - Tool executions update the server store and broadcast deltas over \`/ws/events\`. Harborline dispatch records, synthetic units, confirmation codes, ETAs, and statuses are local demo data; no real crew or dispatch service is involved.

3. **Full-Duplex Browser Voice Bridge (\`/ws/live\`)**
   - When Gemini access and browser microphone permission are configured, streams 16kHz mono PCM audio from the browser microphone to \`gemini-4-live\` on \`v1beta\`. This integration path requires separate live verification and is not part of the no-key text demo.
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
