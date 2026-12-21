# RelayDesk

**Real-time Twilio Voice AI agent studio and live call desk powered by Twilio ConversationRelay and Google Gemini.**

Built for the **Twilio Voice AI Hackathon**, RelayDesk lets you run both **Track 1 (Voice AI Agent)** utility hotlines and **Track 2 (Voice-First NPC)** interactive characters over real Twilio phone calls or straight from your browser microphone—with live function calling, barge-in interruption, and a real-time operator console.

## Included Voice Agents

| Agent | Track | What It Does | Live Tools |
| --- | --- | --- | --- |
| **Harborline Dispatch** | Track 1 · Voice AI Agent | Hands-free roadside and field dispatcher that triages breakdowns, verifies hazards, assigns crews, and creates dispatch tickets mid-call. | `dispatchUnit`, `updateTicketStatus` |
| **Hotel Vesper Desk** | Track 1 · Voice AI Agent | After-hours boutique hotel concierge that checks room availability, answers policy questions, and books reservations over voice. | `checkAvailability`, `createReservation` |
| **Captain Marek** | Track 2 · Voice-First NPC | Weathered keeper of Lighthouse 14 calling through a North Sea storm. Reacts dynamically to caller choices, logs clues, sounds the foghorn, and tracks weather readings. | `recordLighthouseClue`, `toggleFoghorn`, `updateSeaCondition` |

You can also create and customize your own Track 1 or Track 2 agents from the **Agents** tab, preview Gemini voices, and bind tools.

## Key Features

- **Twilio ConversationRelay Server (`server.ts`)**
  - `POST /twilio/voice` — Returns XML-escaped `<Connect><ConversationRelay .../></Connect>` TwiML tailored to the selected agent.
  - `WS /twilio/relay` — Handles Twilio `setup`, `prompt`, `dtmf`, and `interrupt` frames with live Gemini function calling and streams spoken replies back over the call.
  - `POST /twilio/status` — Updates call completion/failure state on the dashboard.
  - `POST /api/twilio/call` — Triggers a live outbound Twilio phone call (with strict E.164 validation) when Twilio credentials are configured.
  - `WS /twilio/media` — Lifecycle listener for Twilio Media Streams.
- **Full-Duplex Browser Call Desk (`WS /ws/live`)**
  - Talk directly in the browser using `gemini-4-live` (16 kHz PCM mic input, gapless 24 kHz PCM audio playback, live transcription, barge-in interruption, and real tool calls).
  - Includes a **Relay Turn + TTS** mode (`/api/relay/turn` + `/api/tts`) powered by `gemini-helium` and `gemini-3.8` TTS so anyone can test without a microphone or phone.
- **Live Operator Console (`WS /ws/events`)**
  - Broadcasts live call transcripts, measured turn latency, dispatch tickets, hotel reservations, and Station 14 logbook entries to connected browsers in real time.
- **Built-In Hackathon Submission Kit**
  - Ready-to-export Devpost description, timed 3-minute demo video script, architecture write-up, and MIT `LICENSE`.

## Quick Start

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment variables
Copy `.env.example` to `.env` and fill in your server-side keys:

```env
GEMINI_API_KEY="your_gemini_api_key"
APP_URL="https://your-public-https-url"

# Optional — required only for live PSTN phone calls and outbound dialing
TWILIO_ACCOUNT_SID="your_twilio_account_sid"
TWILIO_AUTH_TOKEN="your_twilio_auth_token"
TWILIO_PHONE_NUMBER="+1XXXXXXXXXX"
```

### 3. Run in development
```bash
npm run dev
```

The Express server and Vite middleware start on `http://localhost:3000`.

### 4. Production build
```bash
npm run build
npm run lint
```

## Connecting a Twilio Phone Number

1. Expose your server over HTTPS (via Cloud Run or a tunnel like `ngrok http 3000`).
2. Set `APP_URL` to your public HTTPS URL.
3. In the Twilio Console under **Phone Numbers → Active Numbers → Voice Configuration**:
   - **A call comes in:** `HTTP POST` → `https://<your-app-url>/twilio/voice?agentId=harborline-dispatch`
     *(swap `agentId` to `hotel-vesper` or `lighthouse-marek` to route calls to another line)*
   - **Call status changes:** `HTTP POST` → `https://<your-app-url>/twilio/status`
4. Place a call to your Twilio number and watch the live transcript and tool actions appear in the **Live Console**.

## Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the complete end-to-end call flow, WebSocket protocol breakdown, and security safeguards.

## License

Licensed under the [MIT License](./LICENSE).
