import type { RelayDeskStore } from './store.ts';
import type { AgentTurnRunner, AgentTurnRunnerResult, RelayTurnMessage } from './gemini.ts';

function extractDispatchLocation(text: string): string | null {
  const parking = text.match(/\b((?:Pier\s+\d+\s+)?(?:parking deck|parking garage|parking lot)(?:(?:,\s*|\s+on\s+|\s+)(?:level|floor)\s*\d{1,3})?)\b/i);
  if (parking?.[1]) return parking[1].trim().slice(0, 180);
  const highway = text.match(/\b((?:I|US|SR|State Route|Highway|Route)[-\s]?\d{1,4}(?:\s+(?:East|West|North|South))?(?:\s+(?:near\s+)?mile(?:\s+marker)?\s+\d{1,4}|\s+(?:at\s+)?exit\s+\d{1,4})?)\b/i);
  if (highway?.[1]) return highway[1].trim().slice(0, 180);
  const address = text.match(/\b(\d{1,6}\s+[A-Za-z0-9 .'-]{2,55}\b(?:Street|St|Road|Rd|Avenue|Ave|Boulevard|Blvd|Drive|Dr|Lane|Ln|Highway|Hwy))\b/i);
  if (address?.[1]) return address[1].trim().slice(0, 180);
  return null;
}

function inferIssue(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\b(locked my keys inside|keys? locked (?:inside|in)|locked keys in (?:the )?(?:car|vehicle)|vehicle lockout|locked out of (?:my )?(?:car|vehicle))\b/.test(lower)) return 'Vehicle lockout';
  if (/\b(need(?: a)? tow|need towing|tow(?:ing)? (?:service|truck)|vehicle needs towing|tow my (?:car|vehicle)|transport my vehicle)\b/.test(lower)) return 'Towing required';
  if (/\b(bl(e|o)w(?:n)?\s+(?:a\s+)?tire|flat tire|tire failure|puncture)\b/.test(lower)) {
    return /\b(block(?:ing)?|stuck)\b.{0,30}\b(shoulder|lane|road|traffic)\b/.test(lower) ||
      /\b(shoulder|lane)\b.{0,30}\b(block(?:ed|ing)?)\b/.test(lower)
      ? 'Tire failure; vehicle obstructing the roadside'
      : 'Tire failure';
  }
  if (/\b(fuel delivery|out of fuel|ran out of (?:gas|fuel)|out of gas|empty (?:fuel )?tank|need(?:s)? fuel)\b/.test(lower)) return 'Fuel delivery';
  if (/\b(engine (?:failure|trouble)|overheat(?:ed|ing)?|broke down|broken down|breakdown)\b/.test(lower)) return 'Vehicle breakdown';
  if (/\b(battery|dead battery|won't start|will not start)\b/.test(lower)) return 'Vehicle will not start';
  return null;
}

function callerContext(history: RelayTurnMessage[], callerText: string): string {
  return [...history.filter((message) => message.speaker === 'caller').map((message) => message.text), callerText]
    .join(' ')
    .slice(-4000);
}

function extractVehicle(text: string): string | null {
  const specific = text.match(/\b((?:(?:silver|black|white|red|blue|gray|grey)\s+)?(?:Subaru|Toyota|Honda|Ford|Chevrolet|Chevy|Nissan|Hyundai|Kia|Mazda|Volkswagen|VW|BMW|Mercedes|Audi|Jeep)(?:\s+(?:Outback|Forester|Crosstrek|Impreza|Legacy|Ascent|Camry|Corolla|Prius|RAV4|Tacoma|Highlander|Civic|Accord|CR-V|Pilot|Escape|Explorer|F-150|Mustang|Ranger|Malibu|Equinox|Silverado|Altima|Sentra|Rogue|Elantra|Tucson|Sportage|Sorento|CX-5|CX-30|Jetta|Tiguan|Passat|Wrangler|Cherokee|Grand Cherokee|Model 3|Model Y))?)\b/i);
  const generic = text.match(/\b(delivery van|van|pickup truck|truck|car|motorcycle|bus)\b/i);
  return specific?.[1] ?? generic?.[1] ?? null;
}

function isAffirmative(text: string): boolean {
  return /^(?:yes|yes,? please|yes,? that(?:'s| is) correct|that's correct|that is correct|correct|go ahead|please do|i authorize(?: it)?|i confirm(?: the details)?)[.!?]*$/i
    .test(text.trim().replace(/[’]/g, "'"));
}

function isNegative(text: string): boolean {
  return /^(?:no|no thanks|no,? (?:please )?(?:do not|don't) create it|no,? don't|do not|not yet|cancel|stop|that's wrong|incorrect)[.!?]*$/i
    .test(text.trim().replace(/[’]/g, "'"));
}

function dispatchFailure(result: Record<string, unknown>): string {
  if (result.errorCode === 'CALLER_UNSAFE') {
    return 'I cannot create even a simulated dispatch record while you may be in an unsafe position. If you can do so safely, move away from traffic. Contact local emergency services if you are in immediate danger. Once you are safe, tell me explicitly; no record was created.';
  }
  if (result.errorCode === 'SAFETY_CONFIRMATION_REQUIRED') {
    return 'Before I can prepare a simulated demo request, please explicitly confirm that you are in a safe place. If you are near traffic, move away only if you can do so safely; contact local emergency services if you are in immediate danger. No record was created.';
  }
  if (result.errorCode === 'DISPATCH_CONFIRMATION_REQUIRED') {
    return 'I still need a fresh exact read-back followed by your explicit authorization. No dispatch record was created.';
  }
  return 'I could not prepare the dispatch request. Please verify the details and try again.';
}

export const runSimulationTurn: AgentTurnRunner = async ({ agent, callId, history, callerText, store }) => {
  const started = Date.now();
  const finish = (replyText: string, toolsExecuted: AgentTurnRunnerResult['toolsExecuted'] = []) => ({
    replyText,
    latencyMs: Math.max(1, Date.now() - started),
    toolsExecuted,
  });
  if (!agent.toolNames.includes('dispatchUnit')) {
    return finish('This deterministic demo currently supports the Harborline dispatch workflow. Select Harborline Dispatch to create a test dispatch ticket.');
  }

  const priorDispatch = history.find((message) =>
    message.speaker === 'agent' && /Simulation dispatch created\. Confirmation ([A-Z0-9-]+)/.test(message.text)
  );
  if (priorDispatch) {
    const confirmation = priorDispatch.text.match(/Simulation dispatch created\. Confirmation ([A-Z0-9-]+)/)?.[1];
    return finish(`A demo dispatch is already recorded for this call${confirmation ? ` (confirmation ${confirmation})` : ''}. I won't create a duplicate ticket.`);
  }

  const call = store.getCallSession(callId);
  const pending = [...(call?.messages ?? [])].reverse().find((message) =>
    message.speaker === 'tool' && message.toolName === 'prepareDispatch' && message.toolResult?.ok === true
  );

  if (pending?.toolArgs && pending.toolResult) {
    const staged = {
      vehicle: String(pending.toolArgs.vehicle ?? ''),
      issue: String(pending.toolArgs.issue ?? ''),
      location: String(pending.toolArgs.location ?? ''),
      severity: String(pending.toolArgs.severity ?? 'priority'),
    };
    const readBack = typeof pending.toolResult.readBackText === 'string'
      ? pending.toolResult.readBackText
      : `Please confirm this simulated dispatch request: vehicle ${staged.vehicle}; issue ${staged.issue}; location ${staged.location}. Should I create this simulated dispatch request? Please say yes or no.`;
    const proposedVehicle = extractVehicle(callerText);
    const proposedIssue = inferIssue(callerText);
    const proposedLocation = extractDispatchLocation(callerText);
    const corrected = Boolean(
      (proposedVehicle && proposedVehicle.toLowerCase() !== staged.vehicle.toLowerCase()) ||
      (proposedIssue && proposedIssue.toLowerCase() !== staged.issue.toLowerCase()) ||
      (proposedLocation && proposedLocation.toLowerCase() !== staged.location.toLowerCase())
    );
    if (corrected) {
      const correctionText = callerText.replace(/^.*?\b(?:actually|correction|i meant|instead)\b[:,]?\s*/i, '');
      const correctedDetails = {
        vehicle: extractVehicle(correctionText) ?? staged.vehicle,
        issue: inferIssue(correctionText) ?? staged.issue,
        location: extractDispatchLocation(correctionText) ?? staged.location,
        severity: /\b(injured|injury|fire|in the travel lane|blocking a lane|blocking traffic|collision)\b/i.test(correctionText)
          ? 'urgent' : staged.severity,
      };
      const result = store.executeToolAction(callId, 'prepareDispatch', correctedDetails);
      if (result.errorCode === 'TURN_CANCELLED') throw new Error('Turn cancelled before tool execution.');
      store.appendCallMessage(callId, {
        speaker: 'tool', text: result.ok === true ? 'prepareDispatch staged corrected details' : 'prepareDispatch rejected',
        toolName: 'prepareDispatch', toolArgs: correctedDetails, toolResult: result,
      });
      return result.ok === true && typeof result.readBackText === 'string'
        ? finish(`${result.readBackText} This is a local demo only; no real crew is contacted.`, [{ name: 'prepareDispatch', args: correctedDetails, result }])
        : finish(dispatchFailure(result), [{ name: 'prepareDispatch', args: correctedDetails, result }]);
    }
    if (!isAffirmative(callerText)) {
      const reply = isNegative(callerText)
        ? `Understood. I will not create a request. ${readBack}`
        : `${readBack} I need a clear yes or no before I can create the simulated request.`;
      return finish(`${reply} This is a local demo only; no real crew is contacted.`);
    }

    const args = { ...staged, confirmationToken: pending.toolResult.confirmationToken };
    const result = store.executeToolAction(callId, 'dispatchUnit', args);
    if (result.errorCode === 'TURN_CANCELLED') throw new Error('Turn cancelled before tool execution.');
    store.appendCallMessage(callId, {
      speaker: 'tool', text: result.ok === true ? 'dispatchUnit executed in deterministic simulation' : 'dispatchUnit rejected',
      toolName: 'dispatchUnit', toolArgs: args, toolResult: result,
    });
    const reply = result.ok === true
      ? `Simulation dispatch created. Confirmation ${String(result.confirmationCode)}; ${String(result.assignedUnit)} assigned; estimated arrival ${String(result.etaMinutes)} minutes. This is a local demo record, not a real-world dispatch.`
      : dispatchFailure(result);
    return finish(reply, [{ name: 'dispatchUnit', args, result }]);
  }

  const context = callerContext(history, callerText);
  // Prefer facts stated in the latest caller turn so corrections override older details.
  // Fall back to the accumulated caller context when the latest turn adds only one detail.
  const issue = inferIssue(callerText) ?? inferIssue(context);
  if (!issue) return finish('I can create a simulated dispatch request for a roadside issue. What happened to the vehicle?');
  const location = extractDispatchLocation(callerText) ?? extractDispatchLocation(context);
  if (!location) {
    return finish('I have the roadside issue, but I need a usable location, such as a road, street address, mile marker, or parking facility and level, before I can prepare the request.');
  }
  const vehicle = extractVehicle(callerText) ?? extractVehicle(context);
  if (!vehicle) return finish('What vehicle should I include in the request? Please give me its type or make and model.');

  const urgent = /\b(injured|injury|fire|in the travel lane|blocking a lane|blocking traffic|collision)\b/i.test(context);
  const args = { vehicle, issue, location, severity: urgent ? 'urgent' : 'priority' };
  const result = store.executeToolAction(callId, 'prepareDispatch', args);
  if (result.errorCode === 'TURN_CANCELLED') throw new Error('Turn cancelled before tool execution.');
  store.appendCallMessage(callId, {
    speaker: 'tool', text: result.ok === true ? 'prepareDispatch staged details' : 'prepareDispatch rejected',
    toolName: 'prepareDispatch', toolArgs: args, toolResult: result,
  });
  return result.ok === true && typeof result.readBackText === 'string'
    ? finish(`${result.readBackText} This is a local demo only; no real crew is contacted.`, [{ name: 'prepareDispatch', args, result }])
    : finish(dispatchFailure(result), [{ name: 'prepareDispatch', args, result }]);
};
