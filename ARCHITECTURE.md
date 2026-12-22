# RelayDesk Architecture

RelayDesk pairs a single Express + WebSocket Node.js server (`server.ts` → `server/app.ts`) with a React + Vite studio console and a durable SQLite database (`node:sqlite`, WAL mode) so both Twilio PSTN calls and browser microphone sessions share the same agent definitions, Gemini tool loop, and persistent state.

## System Overview

```text
Caller Phone (PSTN) / Browser Mic
        │
        ▼
Twilio Voice (ConversationRelay)       Browser Client (Bearer + WS Ticket)
  ├─ POST /twilio/voice (HMAC check)     ├─ /api/* (requireAuth + rate limits)
  ├─ WS   /twilio/relay (HMAC upgrade)   ├─ WS /ws/events (Origin + ticket)
  ├─ WS   /twilio/media (HMAC upgrade)   └─ WS /ws/live   (Origin + ticket)
  └─ POST /twilio/status (HMAC check)          │
        │                                      ▼
        └─────────────────────────────► RelayDesk Server (server/app.ts)
                                         ├─ server/auth.ts     (scrypt, sessions, WS tickets)
                                         ├─ server/security.ts (HMAC, origin, E.164, limits)
                                         ├─ server/gemini.ts   (Gemini Live, Helium, 3.8 TTS)
                                         └─ server/store.ts    (SQLite WAL persistence + tools)
                                               │
                                               ▼
                                        data/relaydesk.sqlite
```

## Durable Storage (`server/db.ts`)

Uses Node.js built-in `node:sqlite` (`DatabaseSync`) with `PRAGMA foreign_keys = ON`, `journal_mode = WAL`, and `synchronous = FULL`:
- `agents` — Built-in Track 1/2 agents (seeded idempotently without overwriting edits) and custom agents.
- `calls` & `messages` — Call metadata, masked caller numbers, measured turn latencies, and ordered transcripts (`ON DELETE CASCADE`).
- `tickets`, `reservations`, `lighthouse_logs` — Action records created by Gemini function calling.
- `meta` — Lighthouse station state and one-time `scrypt` operator password hash (when `OPERATOR_PASSWORD` env var is unset).
- `sessions` — SHA-256 hashed bearer tokens with expiration timestamps.

## Security Boundaries

1. **Operator Authentication (`server/auth.ts`)**:
   - `OPERATOR_PASSWORD` takes precedence whenever set.
   - Otherwise, one-time `POST /api/auth/setup` **fails closed (`503`)** unless a high-entropy `OPERATOR_SETUP_TOKEN` (24+ characters) is configured on the server, verifies it using timing-safe SHA-256 digest comparison under strict per-IP (5/15m) and global (20/15m) rate limits, and requires a password of 12+ characters.
   - Initialization executes inside an atomic SQLite `BEGIN IMMEDIATE` transaction storing `operator_password_hash`, `operator_setup_completed`, and `operator_setup_token_used_hash`, permanently closing bootstrap (`409`) and preventing reuse of the consumed token even across restarts.
   - Browser sessions use opaque 32-byte Bearer tokens kept strictly in React memory (no `localStorage`).
   - WebSockets (`/ws/events`, `/ws/live`) require both valid `Origin` checks and single-use 30-second tickets issued via `POST /api/auth/ws-ticket`.
2. **Twilio Fail-Closed Verification (`server/security.ts`)**:
   - `POST /twilio/voice`, `POST /twilio/status`, `WS /twilio/relay`, and `WS /twilio/media` verify `X-Twilio-Signature` using HMAC-SHA1 and `crypto.timingSafeEqual`.
   - When `NODE_ENV=production` or `TWILIO_ENFORCE_SIGNATURE=true`, missing `TWILIO_AUTH_TOKEN` fails closed with HTTP `503`.
   - WebSocket upgrades validate signatures before calling `handleUpgrade`.
3. **Outbound Call Billing & Abuse Protection**:
   - `POST /api/twilio/call` requires operator auth, `ENABLE_OUTBOUND_CALLS=true`, strict E.164 format, `TWILIO_ALLOWED_DESTINATIONS` membership (unless `TWILIO_ALLOW_ANY_DESTINATION=true`), 60-second duplicate cooldown, and per-hour/global-daily caps.
4. **WebSocket Resource Limits**:
   - Strict `maxPayload` per socket (16 KB events, 64 KB relay, 128 KB media, 256 KB live audio), global and per-IP connection caps, concurrent `/ws/live` session cap, and 30-second ping/pong heartbeats.
5. **Interruption Handling**:
   - `WS /twilio/relay` tracks an incrementing `currentTurnToken`; receiving an `interrupt` frame advances the token so in-flight model responses from the superseded turn are suppressed cleanly.

## Production Build & Start

- `npm run build` compiles the Vite client into `dist/` and bundles `server.ts` into `dist-server/server.js` using `esbuild`.
- `npm start` runs `node dist-server/server.js` directly on Node.js `>=22.5.0`.
