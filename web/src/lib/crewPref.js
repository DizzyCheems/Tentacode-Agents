/**
 * What a new conversation starts with: which crew (or one agent on its own), and which model leads.
 * Preferences, remembered. With the Claude crew by default, so the agents a job needs are on the map
 * from its first moment and the lead dispatches the work instead of doing it.
 */
const CREW_KEY = 'tentacode.run.crew';
const MODEL_KEY = 'tentacode.run.model';

/** The crews a chat can start with; the server knows the same ids (server/src/chat-crew.js). */
export const CREW_CHOICES = [
  { value: 'deepseek', label: 'Worker coders', detail: 'The lead writes the tests and worker coders write the code: DeepSeek V4.1 flash (your key) or Gemini through Google AI Pro, whichever the Crews page says. If they cannot be reached, Claude coders step in.' },
  { value: 'claude', label: 'Claude crew', detail: 'Every member is a Claude model; the coders are Claude coders (Haiku unless the Crews page says otherwise).' },
  { value: 'gemini', label: 'Gemini key coders', detail: 'The worker crew with a Gemini model through a Gemini API key first, then DeepSeek V4.1 flash.' },
  { value: 'none', label: 'One agent', detail: 'No crew: one agent does everything itself.' },
];

/** The model of the conversation's own agent: the lead of a crew, the head of the plan. */
export const MODEL_CHOICES = [
  { value: '', label: 'Default model' },
  { value: 'claude-fable-5-2', label: 'Fable 5.2' },
  { value: 'opus', label: 'Opus 5.5' },
  { value: 'sonnet', label: 'Sonnet 5.5' },
  { value: 'haiku', label: 'Haiku 5.5' },
  // Runs on the owner's Ollama subscription; the whole crew then runs on it too.
  { value: 'ollama:deepseek-v4.1-flash:cloud', label: 'DeepSeek V4.1 flash (Ollama)' },
];

const read = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage is a convenience, not a requirement */
  }
};

/** Set once the choice has been moved from Haiku coders to DeepSeek coders (the owner asked for that on 2026-12-15). */
const MOVED_KEY = 'tentacode.run.crew.deepseek';

export function readCrewChoice() {
  let stored = read(CREW_KEY);
  if (stored === '0') return 'none'; // from when this was an on/off switch
  // Once: a choice of the Claude crew becomes DeepSeek coders. Chosen again afterwards, it stays.
  if (!read(MOVED_KEY)) {
    write(MOVED_KEY, '1');
    if (stored === 'claude') {
      stored = 'deepseek';
      write(CREW_KEY, stored);
    }
  }
  return CREW_CHOICES.some((c) => c.value === stored) ? stored : 'deepseek';
}
export const writeCrewChoice = (value) => write(CREW_KEY, value);
/** What to send the server: a template id, or false for one agent. */
export const crewParam = (choice) => (choice === 'none' ? false : choice);

export function readModelChoice() {
  const stored = read(MODEL_KEY) || '';
  return MODEL_CHOICES.some((m) => m.value === stored) ? stored : '';
}
export const writeModelChoice = (value) => write(MODEL_KEY, value);
