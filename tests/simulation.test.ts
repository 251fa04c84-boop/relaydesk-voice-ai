import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSimulationTurn } from '../server/simulation.ts';

function fakeStore(result: Record<string, unknown> = {
  ok: true, confirmationCode: 'HD-TEST', assignedUnit: 'Unit 4', etaMinutes: 18, status: 'dispatched',
}) {
  const calls: Array<{ callId: string; name: string; args: Record<string, unknown> }> = [];
  const messages: Array<Record<string, unknown> & { callId: string }> = [];
  return {
    calls,
    messages,
    store: {
      executeToolAction(callId: string, name: string, args: Record<string, unknown>) {
        calls.push({ callId, name, args });
        if (name === 'prepareDispatch' && result.ok !== false) {
          const readBackText = `Please confirm this simulated dispatch request: vehicle ${String(args.vehicle)}; issue ${String(args.issue)}; location ${String(args.location)}. Should I create this simulated dispatch request? Please say yes or no.`;
          return { ...result, ...args, ok: true, readBackText, confirmationToken: `token-${calls.length}`, simulation: true };
        }
        return result;
      },
      appendCallMessage(callId: string, message: Record<string, unknown>) {
        messages.push({ ...message, callId });
      },
      getCallSession(callId: string) {
        return { messages: messages.filter((message) => message.callId === callId) };
      },
    },
  };
}

test('simulation gives safe next steps when caller safety is unconfirmed', async () => {
  const fake = fakeStore({ ok: false, errorCode: 'SAFETY_CONFIRMATION_REQUIRED', error: 'blocked' });
  const result = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-unconfirmed-safety',
    history: [],
    callerText: "I'm in a safe place away from traffic. My car has a flat tire on I-90 mile 14.",
    store: fake.store as never,
  });

  assert.equal(fake.calls.length, 1);
  assert.match(result.replyText, /explicitly confirm that you are in a safe place/i);
  assert.match(result.replyText, /no record was created/i);
  assert.doesNotMatch(result.replyText, /try again/);
});

test('simulation gives safe next steps when caller reports an unsafe position', async () => {
  const fake = fakeStore({ ok: false, errorCode: 'CALLER_UNSAFE', error: 'blocked' });
  const result = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-unsafe-safety',
    history: [],
    callerText: "I'm in a safe place away from traffic. My car has a flat tire on I-90 mile 14.",
    store: fake.store as never,
  });

  assert.equal(fake.calls.length, 1);
  assert.match(result.replyText, /cannot create even a simulated dispatch record/i);
  assert.match(result.replyText, /move away from traffic/i);
  assert.match(result.replyText, /local emergency services/i);
  assert.match(result.replyText, /Once you are safe, tell me explicitly/);
  assert.match(result.replyText, /no record was created/i);
  assert.doesNotMatch(result.replyText, /try again/);
});

const dispatchAgent = {
  id: 'harborline-dispatch',
  toolNames: ['dispatchUnit'],
} as never;

test('simulation stages a read-back and creates no dispatch before caller authorization', async () => {
  const fake = fakeStore();
  const result = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-test',
    history: [],
    callerText: 'My delivery van blew a tire on I-90 East near mile marker 14, blocking the right shoulder.',
    store: fake.store as never,
  });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.name, 'prepareDispatch');
  assert.equal(fake.calls[0]?.args.location, 'I-90 East near mile marker 14');
  assert.equal(fake.calls[0]?.args.issue, 'Tire failure; vehicle obstructing the roadside');
  assert.equal(fake.calls[0]?.args.vehicle, 'delivery van');
  assert.match(result.replyText, /Please confirm this simulated dispatch request/);
  assert.match(result.replyText, /delivery van/);
  assert.match(result.replyText, /Tire failure; vehicle obstructing the roadside/);
  assert.match(result.replyText, /I-90 East near mile marker 14/);
  assert.match(result.replyText, /no real crew is contacted/i);
  assert.equal(result.toolsExecuted.length, 1);
  assert.equal(fake.messages.length, 1);
  assert.equal(fake.calls.filter((call) => call.name === 'dispatchUnit').length, 0);
});

test('simulation asks for a location instead of creating an incomplete dispatch', async () => {
  const fake = fakeStore();
  const result = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-test',
    history: [],
    callerText: 'My van blew a tire and is stuck on the shoulder.',
    store: fake.store as never,
  });
  assert.equal(fake.calls.length, 0);
  assert.match(result.replyText, /need a usable location/);
});

test('simulation combines details across turns and stages the exact read-back', async () => {
  const fake = fakeStore();
  const first = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-multiturn',
    history: [],
    callerText: "I'm in a safe place away from traffic. My van has broken down. I need roadside assistance.",
    store: fake.store as never,
  });
  assert.equal(fake.calls.length, 0);
  assert.match(first.replyText, /need a usable location/);

  const second = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-multiturn',
    history: [
      { speaker: 'caller', text: "I'm in a safe place away from traffic. My van has broken down. I need roadside assistance." },
      { speaker: 'agent', text: first.replyText },
    ],
    callerText: 'The engine overheated on I-90 East near mile marker 14.',
    store: fake.store as never,
  });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.name, 'prepareDispatch');
  assert.equal(fake.calls[0]?.args.location, 'I-90 East near mile marker 14');
  assert.equal(fake.calls[0]?.args.issue, 'Vehicle breakdown');
  assert.equal(fake.calls[0]?.args.vehicle, 'van');
  assert.match(second.replyText, /Please confirm this simulated dispatch request/);
});

test('simulation does not create a second dispatch after a successful dispatch in the same call', async () => {
  const fake = fakeStore();
  const result = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-duplicate',
    history: [{ speaker: 'agent', text: 'Simulation dispatch created. Confirmation HD-TEST; Unit 4 assigned.' }],
    callerText: 'The engine overheated on I-90 East near mile marker 14.',
    store: fake.store as never,
  });
  assert.equal(fake.calls.length, 0);
  assert.match(result.replyText, /won't create a duplicate ticket/);
});

test('simulation refuses dispatch actions when the selected agent lacks that tool', async () => {
  const fake = fakeStore();
  const result = await runSimulationTurn({
    agent: { id: 'hotel-vesper', toolNames: ['createReservation'] } as never,
    callId: 'call-test',
    history: [],
    callerText: 'My van blew a tire on I-90.',
    store: fake.store as never,
  });
  assert.equal(fake.calls.length, 0);
  assert.match(result.replyText, /currently supports the Harborline dispatch workflow/);
});

test('simulation recognizes vehicle lockout and extracts parking location and vehicle description', async () => {
  const fake = fakeStore();
  const result = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-lockout',
    history: [],
    callerText: 'I locked my keys inside a silver Subaru Outback at Pier 42 parking deck, level 3.',
    store: fake.store as never,
  });

  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.name, 'prepareDispatch');
  assert.equal(fake.calls[0]?.args.issue, 'Vehicle lockout');
  assert.equal(fake.calls[0]?.args.location, 'Pier 42 parking deck, level 3');
  assert.equal(fake.calls[0]?.args.vehicle, 'silver Subaru Outback');
  assert.match(result.replyText, /Please confirm this simulated dispatch request/);
});

test('simulation recognizes an explicit towing request', async () => {
  const fake = fakeStore();
  const result = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-towing',
    history: [],
    callerText: "I need a tow for my red Ford Escape on I-80 exit 12.",
    store: fake.store as never,
  });

  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.name, 'prepareDispatch');
  assert.equal(fake.calls[0]?.args.issue, 'Towing required');
  assert.equal(fake.calls[0]?.args.location, 'I-80 exit 12');
  assert.equal(fake.calls[0]?.args.vehicle, 'red Ford Escape');
  assert.match(result.replyText, /Please confirm this simulated dispatch request/);
});

test('simulation recognizes fuel delivery requests and extracts location and vehicle', async () => {
  const fake = fakeStore();
  const result = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-fuel-delivery',
    history: [],
    callerText: "I ran out of gas in my blue Honda Civic on I-95 mile 22.",
    store: fake.store as never,
  });

  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.name, 'prepareDispatch');
  assert.equal(fake.calls[0]?.args.issue, 'Fuel delivery');
  assert.equal(fake.calls[0]?.args.location, 'I-95 mile 22');
  assert.equal(fake.calls[0]?.args.vehicle, 'blue Honda Civic');
  assert.match(result.replyText, /Please confirm this simulated dispatch request/);
  assert.match(result.replyText, /no real crew is contacted/i);
});

test('simulation preserves highway mile references without the words near mile marker', async () => {
  const fake = fakeStore();
  await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-mile-short',
    history: [],
    callerText: 'My car broke down on I-90 Mile 14.',
    store: fake.store as never,
  });

  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.name, 'prepareDispatch');
  assert.equal(fake.calls[0]?.args.location, 'I-90 Mile 14');
});

test('simulation preserves highway exit references', async () => {
  const fake = fakeStore();
  await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-exit',
    history: [],
    callerText: 'My car broke down on I-90 at exit 22.',
    store: fake.store as never,
  });

  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.name, 'prepareDispatch');
  assert.equal(fake.calls[0]?.args.location, 'I-90 at exit 22');
});

test('simulation extracts parking facility locations when level is introduced by on', async () => {
  const fake = fakeStore();
  await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-parking-level',
    history: [],
    callerText: "I'm locked out of my car in the parking garage on level 2.",
    store: fake.store as never,
  });

  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.name, 'prepareDispatch');
  assert.equal(fake.calls[0]?.args.location, 'parking garage on level 2');
  assert.equal(fake.calls[0]?.args.issue, 'Vehicle lockout');
});

test('simulation lets the latest caller turn correct a previously stated location', async () => {
  const fake = fakeStore();
  const first = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-location-correction', history: [],
    callerText: "My car has a flat tire.", store: fake.store as never,
  });
  assert.match(first.replyText, /need a usable location|What vehicle/i);

  const second = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-location-correction',
    history: [
      { speaker: 'caller', text: "My car has a flat tire." },
      { speaker: 'agent', text: first.replyText },
    ],
    callerText: "Correction: the location is I-95 mile 22, and it's a black Toyota Camry.",
    store: fake.store as never,
  });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.name, 'prepareDispatch');
  assert.equal(fake.calls[0]?.args.location, 'I-95 mile 22');
  assert.equal(fake.calls[0]?.args.vehicle, 'black Toyota Camry');
});

test('simulation requires explicit affirmative authorization after read-back', async () => {
  const fake = fakeStore();
  const initial = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-authorization', history: [],
    callerText: "I'm in a safe place away from traffic. My blue Honda Civic has a flat tire on I-90 mile 14.",
    store: fake.store as never,
  });
  fake.store.appendCallMessage('call-authorization', { speaker: 'agent', text: initial.replyText });

  const denied = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-authorization', history: [],
    callerText: 'No, do not create it.', store: fake.store as never,
  });
  assert.match(denied.replyText, /will not create a request/i);
  assert.equal(fake.calls.filter((call) => call.name === 'dispatchUnit').length, 0);

  fake.store.appendCallMessage('call-authorization', { speaker: 'agent', text: denied.replyText });
  const authorized = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-authorization', history: [],
    callerText: 'Yes, please.', store: fake.store as never,
  });
  assert.match(authorized.replyText, /Simulation dispatch created/);
  assert.equal(fake.calls.filter((call) => call.name === 'dispatchUnit').length, 1);
  assert.equal(fake.calls.at(-1)?.args.confirmationToken, 'token-1');
});

test('simulation does not dispatch on ambiguous confirmation', async () => {
  const fake = fakeStore();
  const initial = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-ambiguous', history: [],
    callerText: "I'm in a safe place away from traffic. My car has a flat tire on I-90 mile 14.",
    store: fake.store as never,
  });
  fake.store.appendCallMessage('call-ambiguous', { speaker: 'agent', text: initial.replyText });
  const ambiguous = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-ambiguous', history: [],
    callerText: 'Maybe.', store: fake.store as never,
  });
  assert.match(ambiguous.replyText, /clear yes or no/i);
  assert.equal(fake.calls.filter((call) => call.name === 'dispatchUnit').length, 0);
});

test('simulation replaces corrected details and requires a fresh read-back before dispatch', async () => {
  const fake = fakeStore();
  const initial = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-correction', history: [],
    callerText: "I'm in a safe place away from traffic. My car has a flat tire on I-90 mile 14.",
    store: fake.store as never,
  });
  fake.store.appendCallMessage('call-correction', { speaker: 'agent', text: initial.replyText });
  const corrected = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-correction', history: [],
    callerText: "Actually, it's a black Toyota Camry.", store: fake.store as never,
  });
  assert.match(corrected.replyText, /black Toyota Camry/);
  assert.equal(fake.calls.filter((call) => call.name === 'dispatchUnit').length, 0);

  fake.store.appendCallMessage('call-correction', { speaker: 'agent', text: corrected.replyText });
  const confirmed = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-correction', history: [],
    callerText: 'Yes, that is correct.', store: fake.store as never,
  });
  assert.match(confirmed.replyText, /Simulation dispatch created/);
  assert.equal(fake.calls.filter((call) => call.name === 'dispatchUnit').length, 1);
  assert.equal(fake.calls.at(-1)?.args.vehicle, 'black Toyota Camry');
});

test('simulation does not repeat a dispatch after duplicate caller confirmation', async () => {
  const fake = fakeStore();
  const initial = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-duplicate-confirm', history: [],
    callerText: "I'm in a safe place away from traffic. My car has a flat tire on I-90 mile 14.",
    store: fake.store as never,
  });
  fake.store.appendCallMessage('call-duplicate-confirm', { speaker: 'agent', text: initial.replyText });
  const confirmed = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-duplicate-confirm', history: [],
    callerText: 'Yes.', store: fake.store as never,
  });
  fake.store.appendCallMessage('call-duplicate-confirm', { speaker: 'agent', text: confirmed.replyText });
  const repeated = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-duplicate-confirm',
    history: [{ speaker: 'agent', text: confirmed.replyText }],
    callerText: 'Yes.', store: fake.store as never,
  });
  assert.match(repeated.replyText, /won't create a duplicate ticket/i);
  assert.equal(fake.calls.filter((call) => call.name === 'dispatchUnit').length, 1);
});

test('simulation stops a confirmation action cancelled by RD-07 before recording a tool result', async () => {
  const fake = fakeStore();
  const initial = await runSimulationTurn({
    agent: dispatchAgent, callId: 'call-cancel-confirm', history: [],
    callerText: "I'm in a safe place away from traffic. My car has a flat tire on I-90 mile 14.",
    store: fake.store as never,
  });
  fake.store.appendCallMessage('call-cancel-confirm', { speaker: 'agent', text: initial.replyText });
  const originalExecute = fake.store.executeToolAction;
  fake.store.executeToolAction = (callId, name, args) => name === 'dispatchUnit'
    ? { ok: false, errorCode: 'TURN_CANCELLED' }
    : originalExecute(callId, name, args);
  await assert.rejects(() => runSimulationTurn({
    agent: dispatchAgent, callId: 'call-cancel-confirm', history: [],
    callerText: 'Yes.', store: fake.store as never,
  }), /cancelled before tool execution/i);
  assert.equal(fake.messages.filter((message) => message.toolName === 'dispatchUnit').length, 0);
});
