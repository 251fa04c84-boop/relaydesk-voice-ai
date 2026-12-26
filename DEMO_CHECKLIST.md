# RelayDesk Judge Demo Checklist

Use this checklist before every demo. The no-key path is a deterministic Harborline text simulation. It does not provide Gemini speech or a real dispatch service.

## 1. Configure operator authentication

The app fails closed when neither `OPERATOR_PASSWORD` nor a valid `OPERATOR_SETUP_TOKEN` is configured. Do not put credentials in source control, screenshots, chat, or shell commands that include the secret itself.

Choose one setup path:

- **Operator password:** Set `OPERATOR_PASSWORD` in the server process environment or a local, untracked `.env` file. Use a password of at least 12 characters. For a local `.env`, restrict file access (for example, `chmod 600 .env`) and keep it out of version control.
- **One-time bootstrap:** Generate a high-entropy token and pass it through the server environment without printing it, for example: `export OPERATOR_SETUP_TOKEN="$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')"`. On the Initialize Operator Account screen, submit that token and a password of at least 12 characters. Remove the token from the environment after initialization. Do not reuse a consumed token.

For a prompt-based password in a local POSIX shell, use `read -rsp 'Operator password: ' OPERATOR_PASSWORD; export OPERATOR_PASSWORD; printf '\n'` so the value is not echoed or included in the command history. Keep the same terminal session open to start the app.

## 2. Start and sign in

1. Confirm dependencies are already installed; this checklist does not require installing them.
2. Start the app with `bun run dev` from the repository root.
3. Open the local app at `http://localhost:3000`.
4. Sign in with the configured operator password. If using one-time bootstrap, complete initialization first, then confirm the authenticated console loads and the Dispatch Board is visible.
5. If sign-in fails, check that the server process received the intended environment variable, restart it after correcting the environment, and retry. Do not expose the password or token in logs or screenshots.

## 3. Confirm deterministic no-key simulation

1. Ensure `GEMINI_API_KEY` is unset or is still the `.env.example` placeholder `MY_GEMINI_API_KEY` before starting the server. The placeholder is treated as no key.
2. In RelayDesk, select **Relay Turn + TTS**. This is the text-turn path; TTS is optional and may not produce audio without Gemini.
3. Start a call session and submit a short text turn. After the response, verify the console shows **Execution: Deterministic simulation**. `/api/health` should report `geminiConfigured: false`.
4. If the console reports Gemini or a custom provider, stop and verify the server environment, then restart. Do not present that run as the no-key deterministic demo.

## 4. Run the Harborline sequence

Use the Harborline Dispatch agent. The deterministic no-key path supports this workflow.

1. Caller: “I’m in a safe place away from traffic.”
2. Caller: “My car has a flat tire.” The simulation should ask for a usable location and should not create a ticket yet.
3. Caller: “I’m on I-90 mile 14.” The prior turns provide the safety confirmation and issue; this turn provides the location.
4. Verify that exactly one card appears on the Dispatch Board, marked **SIMULATED · LOCAL DEMO**, with a confirmation code, synthetic unit, demo ETA, location, and **Dispatched** status. Refresh or revisit the board if needed to confirm the ticket is persisted.
5. As the operator, select **En Route**, then **Resolved**. Verify the selected status updates on the card.

Synthetic units, confirmation codes, and ETAs are demo values. They do not represent a real crew, driver contact, real dispatch status, or real-world arrival estimate.

## Recovery

- **Authentication/setup error:** Confirm a password or valid bootstrap token is present in the server environment. Setup intentionally returns 503 when neither is configured. Restart after environment changes.
- **Gemini appears configured:** Unset `GEMINI_API_KEY` or use the exact placeholder, then restart and check `geminiConfigured: false` and the console execution label.
- **No ticket after the flat tire turn:** This is expected until a usable location is supplied. Send the exact location turn above.
- **Safety rejection:** Do not retry dispatch while the caller may be unsafe. If possible, move away from traffic safely; contact local emergency services for immediate danger. The caller must later explicitly confirm being safe before a ticket can be created.
- **Duplicate dispatch response:** The same call is idempotent. It should replay/identify the existing ticket rather than create another. Verify the existing board card before continuing.
- **Ticket or status update not visible:** Check that the operator remains signed in and the correct Harborline call is selected, then refresh the board. Start a new demo call only if the current call cannot be recovered; do not claim a missing ticket was created.
- **Live microphone or audio unavailable:** Use Relay Turn + TTS and text input. Live microphone requires Gemini, and speech output is optional in the deterministic no-key path.
