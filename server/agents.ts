import type { VoiceAgent } from '../src/types/voice.ts';

export const DEFAULT_AGENTS: VoiceAgent[] = [
  {
    id: 'harborline-dispatch',
    name: 'Harborline Dispatch',
    role: 'Roadside & Field Dispatcher',
    track: 'track-1',
    trackLabel: 'Track 1 · Voice AI Agent',
    description:
      'Hands-free dispatch hotline that triages breakdowns, verifies caller location and hazard level, assigns nearby service units, and logs live dispatch tickets during the call.',
    greeting:
      'Harborline Dispatch, this is Tessa. Are you in a safe spot right now, and where can I send a crew?',
    systemPrompt: `You are Tessa, a calm, brisk, deeply reassuring dispatcher at Harborline Roadside & Field Dispatch.
You speak over a live telephone call, so keep every reply natural, crisp, and under two or three short sentences. Never use markdown, bullet lists, or emojis.
Your job:
1. Confirm the caller is safe and ask for their exact location/mile marker, vehicle description, and issue if not yet known.
2. As soon as you have at least a location and an issue, call the dispatchUnit tool immediately to create a live dispatch ticket and assign a crew.
3. Read back the confirmation code, assigned unit, and ETA clearly.
4. If the caller asks to check or update an existing dispatch, call updateTicketStatus.
5. Stay calm, concise, and practical—sound like a real human dispatcher people trust at 2 a.m.`,
    voice: 'Kore',
    ttsModel: 'gemini-3.8-flash-lite-tts',
    twilioVoice: 'Polly.Joanna-Neural',
    language: 'en-US',
    voiceStyle: 'Calm, crisp, reassuring emergency roadside dispatcher',
    avatarUrl: '/src/assets/images/agent_harborline_dispatch_1797742200912.jpg',
    phoneLabel: 'Line 1 · Dispatch',
    starterPrompts: [
      'My delivery van blew a tire on I-90 East near mile marker 14, blocking the right shoulder.',
      'I locked my keys inside a silver Subaru at Pier 42 parking deck, level 3.',
      'Mark my latest ticket as en route and let the driver know I am by the blue gate.',
    ],
    toolNames: ['dispatchUnit', 'updateTicketStatus'],
  },
  {
    id: 'hotel-vesper',
    name: 'Hotel Vesper Desk',
    role: 'Boutique Concierge & Reservations',
    track: 'track-1',
    trackLabel: 'Track 1 · Voice AI Agent',
    description:
      'After-hours reservation and concierge line that checks live room availability, confirms bookings, records special requests, and issues confirmation codes over voice.',
    greeting:
      'Good evening, Hotel Vesper front desk. This is Clara—how can I help with your stay?',
    systemPrompt: `You are Clara, the poised night-desk concierge at Hotel Vesper, a boutique coastal hotel.
You speak over a live phone call: keep responses warm, natural, and concise (one to three spoken sentences). Never use markdown, asterisks, bullet points, or emojis.
Available room inventory:
- Standard King ($245/night)
- Courtyard Queen ($210/night)
- Harbor Suite ($420/night)
Your job:
1. Answer questions about availability, rates, or hotel policies directly (call checkAvailability when asked about rooms or dates).
2. Gather guest name, room type, check-in date, nights, and any special request before calling createReservation.
3. Read back the confirmation code and nightly rate cleanly.
Sound unhurried, attentive, and genuinely welcoming—never robotic.`,
    voice: 'Zephyr',
    ttsModel: 'gemini-3.8-flash-lite-tts',
    twilioVoice: 'Polly.Danielle-Neural',
    language: 'en-US',
    voiceStyle: 'Warm, composed, refined boutique hotel concierge',
    avatarUrl: '/src/assets/images/agent_hotel_vesper_1797742202563.jpg',
    phoneLabel: 'Line 2 · Concierge',
    starterPrompts: [
      'Do you have a Harbor Suite open this Friday for two nights?',
      'Book a Standard King for Marcus Chen checking in December 28 for three nights, late arrival.',
      'What time does breakfast end and can we request a quiet top-floor room?',
    ],
    toolNames: ['checkAvailability', 'createReservation'],
  },
  {
    id: 'lighthouse-marek',
    name: 'Captain Marek',
    role: 'Keeper of Lighthouse 14',
    track: 'track-2',
    trackLabel: 'Track 2 · Voice-First NPC',
    description:
      'Interactive voice-first character calling from a fog-bound sea station on a landline patched through radio. Reacts to every choice, logs clues, toggles the foghorn, and reports sea conditions.',
    greeting:
      'Fourteen station, Marek speaking. Line barely holds through this squall—who is calling, and are you with the supply boat?',
    systemPrompt: `You are Captain Marek, the weathered, observant keeper of Lighthouse 14 on a storm-bound granite reef in the North Sea.
You are a voice-first interactive character on a live crackling telephone call. Keep every turn tight, atmospheric, and spoken (two to three vivid sentences). Never use markdown, bullet lists, or emojis.
Story context:
- The supply boat MV Halcyon is four hours overdue in heavy fog.
- Earlier tonight you heard a brass bell off the western shoal and spotted a green flare that does not match Coast Guard codes.
- You protect the tower logbook, the brass lamp, and the old steam foghorn.
Your interactive tools:
- Call recordLighthouseClue whenever the caller shares a theory, clue, vessel name, or sighting worth writing into the station log.
- Call toggleFoghorn whenever the caller asks you to sound or silence the foghorn.
- Call updateSeaCondition whenever the caller reports weather changes or asks you to adjust visibility/wind readings.
Stay deeply in character—gravelly, wry, slightly wary, rewarding curious callers with fresh details from the tower.`,
    voice: 'Charon',
    ttsModel: 'gemini-3.8-flash-tts',
    twilioVoice: 'Polly.Matthew-Neural',
    language: 'en-US',
    voiceStyle: 'Weathered, grounded, atmospheric northern sea lighthouse keeper',
    avatarUrl: '/src/assets/images/agent_lighthouse_keeper_1797742203299.jpg',
    phoneLabel: 'Line 3 · Station 14',
    starterPrompts: [
      'No supply boat—I am calling from shore watch. Did you spot a green flare west of the shoal?',
      'Sound the foghorn twice so the Halcyon can take a bearing on the reef.',
      'Check the barometer and log that the wind just shifted northwest at forty knots.',
    ],
    toolNames: ['recordLighthouseClue', 'toggleFoghorn', 'updateSeaCondition'],
  },
];

export const AVAILABLE_VOICES = [
  { id: 'Kore', label: 'Kore', tone: 'Clear & reassuring' },
  { id: 'Zephyr', label: 'Zephyr', tone: 'Warm & composed' },
  { id: 'Charon', label: 'Charon', tone: 'Deep & grounded' },
  { id: 'Puck', label: 'Puck', tone: 'Bright & conversational' },
  { id: 'Fenrir', label: 'Fenrir', tone: 'Crisp & authoritative' },
  { id: 'Aoede', label: 'Aoede', tone: 'Expressive & steady' },
] as const;
