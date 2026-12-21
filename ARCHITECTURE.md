# RelayDesk Architecture

RelayDesk pairs a single Express + WebSocket Node.js server (`server.ts`) with a React + Vite studio console so both real Twilio PSTN phone calls and browser microphone sessions share the same agent definitions, Gemini tool loop, and live state store.

## System Overview

```text
Caller Phone (PSTN) / Browser Mic
        │
        ▼
Twilio Voice (ConversationRelay)       Browser Audio (16kHz / 24kHz PCM)
  ├─ POST /twilio/voice (TwiML)          └─ WS /ws/live
  ├─ WS   /twilio/relay                        │
  ├─ WS   /twilio/media                        ▼
  └─ POST /twilio/status                RelayDesk Server (server.ts)
        │                                ├─ server/agents.ts  (Track 1 & Track 2 personas)
        └───────────────────────────────►├─ server/gemini.ts  (Gemini Live, Helium, 3.8 TTS)
                                         └─ server/store.ts   (Authoritative state + tools)
                                               │
                                               ▼ (WS /ws/events)
                                        Live Operator Console
                                        (Transcripts, Tickets, Reservations, Station Log)
```

## Call Lifecycle

### 1. Inbound & Outbound Twilio Phone Calls (ConversationRelay)
1. A caller dials the configured Twilio number, or a tester triggers `POST /api/twilio/call` with an E.164 phone number.
2. Twilio sends `POST /twilio/voice?agentId=<id>`.
3. When `TWILIO_AUTH_TOKEN` is set, the server validates `X-Twilio-Signature` using HMAC-SHA1 and constant-time comparison (`crypto.timingSafeEqual`).
4. The server responds with XML-escaped TwiML containing `<Connect><ConversationRelay url="wss://<host>/twilio/relay?agentId=<id>" interruptible="true" dtmfDetection="true" /></Connect>`.
5. Twilio opens `WS /twilio/relay` and handles speech-to-text, text-to-speech, and turn-taking.
6. On each `prompt` frame, `server/gemini.ts` invokes `gemini-helium` via `@google/genai` Interactions API (`thinking_level: "minimal"`, `store: false`) with custom tool declarations.
7. Any `function_call` steps execute against `server/store.ts`, persist live records (dispatch tickets, hotel reservations, or lighthouse logbook entries), broadcast deltas to connected dashboards over `WS /ws/events`, and return `function_result` steps to complete the spoken reply.
8. When the caller barges in (`interrupt` frame), the server suppresses in-flight output for the interrupted turn.

### 2. Full-Duplex Browser Voice Bridge (`WS /ws/live`)
- Captures 16 kHz mono PCM microphone audio in the browser (`src/lib/audio.ts`) and streams base64 frames over `WS /ws/live` to `gemini-4-live` (`v1beta`).
- Plays returned 24 kHz PCM chunks through a gapless `AudioContext` scheduler with instant queue clearing on server `interrupted` signals.
- Streams input/output transcripts and executes the same server-side tool functions as Twilio phone calls.

### 3. Relay Turn Simulator (`POST /api/relay/turn` & `POST /api/tts`)
- Mirrors the ConversationRelay turn loop over HTTP for testing without a phone or microphone.
- Optionally synthesizes spoken replies using `gemini-3.8-flash-lite-tts` (Track 1) or `gemini-3.8-flash-tts` (Track 2 NPCs), returning 24 kHz WAV audio.

## Repository Structure

```text
├── server.ts                 # Express HTTP + WebSocket server (Twilio + Gemini Live + Vite)
├── server/
│   ├── agents.ts             # Built-in Track 1 and Track 2 voice agents & voices
│   ├── gemini.ts             # @google/genai clients, tool schemas, TTS, and draft generator
│   └── store.ts              # Server-authoritative state store and WS event broadcaster
├── src/
│   ├── App.tsx               # Shell, WebSocket sync, and view routing
│   ├── components/
│   │   ├── Sidebar.tsx
│   │   ├── LiveConsoleView.tsx
│   │   ├── AgentsView.tsx
│   │   ├── CallLogsView.tsx
│   │   ├── TwilioSetupView.tsx
│   │   └── SubmissionKitView.tsx
│   ├── lib/
│   │   ├── audio.ts          # 16kHz PCM capture, 24kHz gapless playback, WAV preview
│   │   └── submissionTemplates.ts
│   └── types/voice.ts        # Shared TypeScript interfaces
├── .env.example              # Documented environment variable placeholders
├── ARCHITECTURE.md           # This document
├── LICENSE                   # MIT License
└── README.md                 # Project overview & setup guide
```

## Security Safeguards

- **Server-only secrets:** `GEMINI_API_KEY`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_PHONE_NUMBER` are accessed strictly via `process.env` on the server and never sent to the browser.
- **TwiML & input validation:** All dynamic TwiML values are XML-escaped, outbound call destinations must match E.164 format, and API inputs enforce strict type and length checks.
- **Twilio signature verification:** Incoming `/twilio/voice` and `/twilio/status` webhooks verify `X-Twilio-Signature` whenever `TWILIO_AUTH_TOKEN` is configured.
- **Safe rendering:** Call transcripts and tool results render through React text bindings with no raw HTML injection.
