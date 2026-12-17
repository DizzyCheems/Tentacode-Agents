import { PERMISSION_MODES } from './runFormat';

/**
 * The permission mode a new conversation starts in.
 *
 * This lives here rather than in component state because two places choose it --
 * the compose box when starting a conversation, and the "continue this
 * conversation" action on a scanned one -- and they must not disagree. It is a
 * preference, not data: it survives a reload, and if storage is unavailable the
 * default below is what a run gets.
 */
const KEY = 'tentacode.run.permissionMode';

/**
 * What a run gets when nothing has been chosen.
 *
 * "Ask every time" rather than one of the permissive modes: a run works in a
 * real project directory, and the safe default is the one where nothing is
 * written without being asked. Whoever wants otherwise can say so once and it is
 * remembered.
 */
export const DEFAULT_PERMISSION_MODE = 'default';

/** The remembered mode, or the default. Never throws. */
export function readPermissionMode() {
  try {
    const stored = localStorage.getItem(KEY);
    // A mode this build no longer offers must not be silently sent to the
    // server, which would reject it and fail the conversation instead.
    if (stored && PERMISSION_MODES.some((m) => m.value === stored)) return stored;
  } catch {
    /* storage is a convenience, not a requirement */
  }
  return DEFAULT_PERMISSION_MODE;
}

/** Remember a mode for the next conversation. Never throws. */
export function writePermissionMode(mode) {
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    /* storage is a convenience, not a requirement */
  }
}
