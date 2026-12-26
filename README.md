# RelayDesk

**Voice AI agent studio and operator console built with React, Express, SQLite, Gemini integration paths, and Twilio ConversationRelay support.**

Built for the **Twilio Voice AI Hackathon**, RelayDesk contains Track 1 utility-agent and Track 2 voice-first NPC workflows, operator authentication, fail-closed Twilio webhook signature verification, outbound-call guardrails, and interruption handling. The repository includes browser-audio and Twilio ConversationRelay integration paths, but a live PSTN call and live Gemini voice session have not yet been independently verified. The no-key Harborline demo is a deterministic text simulation; it does not contact a roadside crew.

## Included Voice Agents

| Agent | Track | What It Does | Live Tools |
| --- | --- | --- | --- |
| **Harborline Dispatch** | Track 1 · Voice AI Agent | Hands-free roadside dispatch demo that triages breakdowns, verifies caller safety, and creates simulated local tickets with synthetic demo units. Operators can update the demo ticket status. | `dispatchUnit`, `updateTicketStatus` |
| **Hotel Vesper Desk** | Track 1 · Voice AI Agent | Configured hotel concierge workflow with local room-inventory and reservation actions; external hotel inventory or a real booking provider is not connected. | `checkAvailability`, `createReservation` |
| **Captain Marek** | Track 2 · Voice-First NPC | Interactive lighthouse character whose clue log, foghorn state, and sea-condition values are maintained in the app's local state; no physical lighthouse or external weather service is controlled. | `recordLighthouseClue`, `toggleFoghorn`, `updateSeaCondition` |

## Requirements

- **Node.js `>=22.5.0`** (uses built-in `node:sqlite` and `node:test`)
- **Bun** (matching the committed `bun.lock`) or npm

## Quick Start

### 1. Install dependencies
```bash
bun install --frozen-lockfile
```

### 2. Configure environment variables
Copy `.env.example` to `.env` and configure your server-side secrets:

```env
GEMINI_API_KEY="your_gemini_api_key"
APP_URL="https://your-public-https-url"
OPERATOR_PASSWORD="your-strong-operator-password"
# Alternative one-time bootstrap secret (24+ random chars; remove after setup):
OPERATOR_SETUP_TOKEN=""

# Durable SQLite path (defaults to ./data/relaydesk.sqlite)
DATA_DIR="./data"

# Optional — required only for live PSTN phone calls
TWILIO_ACCOUNT_SID="your_twilio_account_sid"
TWILIO_AUTH_TOKEN="your_twilio_auth_token"
TWILIO_PHONE_NUMBER="+1XXXXXXXXXX"

# Security defaults
TWILIO_ENFORCE_SIGNATURE="true"
ENABLE_OUTBOUND_CALLS="false"
TWILIO_ALLOWED_DESTINATIONS=""
```

### Secure Initialization & Recovery

- **Preferred (production):** Set `OPERATOR_PASSWORD` (12+ characters) in your server environment. First-run bootstrap is permanently bypassed and `/api/auth/setup` returns `409`.
- **One-time bootstrap (when `OPERATOR_PASSWORD` is absent):** Generate a high-entropy secret (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`), set it as `OPERATOR_SETUP_TOKEN` (24+ characters), submit it once with your chosen password (12+ characters) on the **Initialize Operator Account** screen, and then remove `OPERATOR_SETUP_TOKEN` from your environment.
- **Fail-closed default:** When neither `OPERATOR_PASSWORD` nor a valid `OPERATOR_SETUP_TOKEN` is set, `/api/auth/setup` returns `503` so no unauthenticated visitor can claim the operator account.
- **Recovery (lost operator password):**
  1. **Immediate override:** Set a new `OPERATOR_PASSWORD` in your server environment and restart. Any previously stored hash is overridden immediately.
  2. **Re-run one-time bootstrap:** Stop the server, delete the `operator_password_hash` and `operator_setup_completed` rows from the `meta` table (and clear `sessions`) in `data/relaydesk.sqlite`, set a **brand-new** `OPERATOR_SETUP_TOKEN` (the previous token's SHA-256 hash remains blocked), start the server, and complete initialization once.

### 3. Development, testing, and production
```bash
# Start full-stack dev server (Express + WebSockets + Vite) on port 3000
npm run dev

# Type check
npm run lint

# Run automated security, signature, interruption, and restart persistence tests
npm test

# Build client + compiled server bundle and start on Node 22+
npm run build
NODE_ENV=production npm start
```

## Security Model

- **Operator Auth**: Bearer tokens held in browser memory (never `localStorage`), SHA-256 hashed in SQLite `sessions`, protecting `/api/state`, `/api/config`, agent CRUD, call sessions, action mutations, relay turns, TTS previews, draft generation, and `/api/twilio/call`.
- **WebSocket Protection**: `/ws/events` and `/ws/live` enforce allowed `Origin` checks and single-use 30-second tickets minted via `POST /api/auth/ws-ticket`, plus payload size and concurrent connection caps.
- **Twilio Webhook & Relay Signatures**: `POST /twilio/voice`, `POST /twilio/status`, `WS /twilio/relay`, and `WS /twilio/media` validate `X-Twilio-Signature` (HMAC-SHA1 + timing-safe comparison). In production (`NODE_ENV=production`), missing `TWILIO_AUTH_TOKEN` fails closed (`503`). This currently covers the legacy Account Auth Token signing mode only; Twilio shared-key/HMAC-SHA256 signing and JSON-body signature validation are not implemented. Do not enable those modes until SDK-backed validation and provider tests are added.
- **Outbound Call Guardrails**: `POST /api/twilio/call` requires operator sign-in, explicit `ENABLE_OUTBOUND_CALLS=true`, strict E.164 format, a `TWILIO_ALLOWED_DESTINATIONS` allowlist unless `TWILIO_ALLOW_ANY_DESTINATION=true` is explicitly enabled, a 60-second same-number cooldown, and hourly/daily rate caps.
- **Privacy**: Unauthenticated `/api/health` exposes only minimal readiness booleans (no phone numbers, transcripts, or secrets). Outbound/logged phone numbers are masked.

## Differentiation & Impact

### Product thesis

RelayDesk is a **consent-bound roadside dispatch workflow**, not simply a voice chatbot that collects a caller's details. Its defining design choice is that the server treats caller safety, exact detail read-back, fresh affirmative authorization, and duplicate prevention as execution preconditions—not merely instructions in an AI prompt.

### What is enforced in the application

- **Safety gate:** dispatch preparation and execution are blocked unless the caller's latest recorded safety state is explicitly safe; an unsafe or ambiguous state fails closed.
- **Exact, fresh authorization:** the caller must hear the staged vehicle, issue, and location read back and then explicitly authorize that exact request. A correction, refusal, or intervening agent response invalidates the earlier read-back.
- **Server-side final check:** the dispatch path re-reads the call and revalidates safety and authorization inside the database transaction immediately before writing the ticket.
- **Duplicate protection:** a per-call idempotency record prevents a repeated confirmation from creating a second ticket.
- **Honest execution state:** the current no-key path creates only a local simulated ticket with synthetic units and ETAs. It does not contact a real crew or prove real-world arrival.

These controls are implemented in `server/store.ts` and `server/simulation.ts`, with regression coverage in `tests/simulation.test.ts` and `tests/security-and-persistence.test.ts`.

### Competitive position

Roadside voice assistants and dispatch hotlines are an established hackathon direction; other projects also describe caller approval, job tracking, or simulated dispatch. RelayDesk therefore does **not** claim that roadside voice assistance or read-back confirmation is unique. The defensible distinction to demonstrate is the depth of the execution boundary: safety is rechecked at commit time, authorization is tied to the exact staged details, intervening conversation invalidates stale consent, and duplicate execution is guarded by persistent idempotency.

A README-level feature comparison is not proof that another project lacks these controls. Any competitor comparison should be based on publicly inspectable code and repeatable tests, not assumptions about private implementation or unverified live demos.

### Impact hypothesis and measurement plan

**Intended users:** roadside-assistance callers who need a clear, low-friction way to report a vehicle problem, and dispatch operators who need a reliable, auditable request record.

**Expected value to validate:** fewer incomplete or incorrect requests, fewer accidental duplicate records, and clearer handoff from caller conversation to operator workflow. These are hypotheses, not measured outcomes or customer testimonials.

For a controlled evaluation, run the same scripted scenarios against the workflow and record:

| Measure | How to calculate | Evidence required |
| --- | --- | --- |
| Unsafe execution prevention | Unsafe/uncertain scenarios that create zero tickets ÷ all unsafe/uncertain scenarios | Scenario transcript and database state |
| Authorization enforcement | Missing, ambiguous, stale, or mismatched confirmations that create zero tickets ÷ all invalid-confirmation scenarios | Test result and database state |
| Detail fidelity | Correct vehicle, issue, and location fields ÷ all completed test requests | Expected-vs-recorded field comparison |
| Duplicate prevention | Extra tickets created after repeated confirmation | Ticket and idempotency rows |
| Workflow completion | Valid scenarios reaching exactly one persisted ticket ÷ valid scenarios attempted | Test run and persisted ticket |
| Caller effort | Number of caller turns and time to a valid ticket | Timestamped, consented test sessions |

Publish actual sample size, scenario set, failures, and test environment with any results. Do not present automated simulation results as evidence of reduced real-world response time, improved safety outcomes, customer adoption, or real dispatch performance. Those require consented user studies and a verified live service integration.

## Verified Status

- Automated security, auth, signature, outbound restriction, interruption, and SQLite restart tests run via `npm test`.
- The Gemini SDK/model configuration is present; this does not constitute a verified live voice session.
- Live Twilio PSTN inbound/outbound call verification requires working Twilio credentials, an eligible account/number, a public HTTPS endpoint, and an explicitly approved test call; it has not been completed.
- Hotel inventory/reservations and Lighthouse actions are application-local demo workflows, not connected third-party services.

## Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the complete end-to-end call flow, SQLite schema, WebSocket security design, and repository layout.

## License

Licensed under the [MIT License](./LICENSE).
