import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSimulationTurn } from '../server/simulation.ts';

function fakeStore() {
  const calls: Array<{ callId: string; name: string; args: Record<string, unknown> }> = [];
  const messages: Array<Record<string, unknown>> = [];
  return {
    calls,
    messages,
    store: {
      executeToolAction(callId: string, name: string, args: Record<string, unknown>) {
        calls.push({ callId, name, args });
        return { ok: true, confirmationCode: 'HD-TEST', assignedUnit: 'Unit 4', etaMinutes: 18, status: 'dispatched' };
      },
      appendCallMessage(_callId: string, message: Record<string, unknown>) {
        messages.push(message);
      },
    },
  };
}

const dispatchAgent = {
  id: 'harborline-dispatch',
  toolNames: ['dispatchUnit'],
} as never;

test('simulation creates a persisted dispatch action only from a recognized issue and location', async () => {
  const fake = fakeStore();
  const result = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-test',
    history: [],
    callerText: 'My delivery van blew a tire on I-90 East near mile marker 14, blocking the right shoulder.',
    store: fake.store as never,
  });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.name, 'dispatchUnit');
  assert.equal(fake.calls[0]?.args.location, 'I-90 East near mile marker 14');
  assert.equal(fake.calls[0]?.args.issue, 'Tire failure; vehicle obstructing the roadside');
  assert.equal(fake.calls[0]?.args.vehicle, 'delivery van');
  assert.match(result.replyText, /local demo record, not a real-world dispatch/);
  assert.equal(result.toolsExecuted.length, 1);
  assert.equal(fake.messages.length, 1);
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
  assert.match(result.replyText, /need the road or street/);
});

test('simulation combines a breakdown from an earlier turn with a location supplied later', async () => {
  const fake = fakeStore();
  const first = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-multiturn',
    history: [],
    callerText: 'My van has broken down. I need roadside assistance.',
    store: fake.store as never,
  });
  assert.equal(fake.calls.length, 0);
  assert.match(first.replyText, /need the road or street/);

  const second = await runSimulationTurn({
    agent: dispatchAgent,
    callId: 'call-multiturn',
    history: [
      { speaker: 'caller', text: 'My van has broken down. I need roadside assistance.' },
      { speaker: 'agent', text: first.replyText },
    ],
    callerText: 'The engine overheated on I-90 East near mile marker 14.',
    store: fake.store as never,
  });
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0]?.args.location, 'I-90 East near mile marker 14');
  assert.equal(fake.calls[0]?.args.issue, 'Vehicle breakdown');
  assert.equal(fake.calls[0]?.args.vehicle, 'van');
  assert.match(second.replyText, /local demo record, not a real-world dispatch/);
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
