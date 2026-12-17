'use strict';

/**
 * Crew mode for any Claude Code conversation, including one already running in VS Code.
 *
 * Installed once as a user-level hook (~/.claude/settings.json, see session-crew.js), this script runs
 * before each tool call and each message in every Claude Code session on this computer, and does
 * nothing unless the session was switched to crew mode from Tentacode (a file named after the session
 * in ~/.tentacode/crew-sessions). For such a session:
 *
 *   UserPromptSubmit  adds a short note to each message: you lead a crew, here are its roles.
 *   PreToolUse        refuses the main agent's own searching, file changes and commands, and any
 *                     crew call that would leave the member working in the background. Calls made by
 *                     a crew member (they carry agent_id / agent_type) always pass.
 *
 * A running conversation picks up hooks without restarting, but not new agent definitions, so the
 * crew members are Claude Code's built-in general-purpose helper, each told its role and given the
 * model the role calls for (verified on CLI 2.1.331, 2026-12-12).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const FLAGS = path.join(process.env.TENTACODE_DATA_DIR || path.join(os.homedir(), '.tentacode'), 'crew-sessions');

const NOTE = [
  'CREW MODE (switched on for this conversation in Tentacode). You lead a crew: you understand the request, split it into steps, send the steps to crew members, and check what comes back.',
  'Your own Grep, Glob, Write, Edit and shell tools are refused. You may Read a file a member named, to check its work.',
  'To send a member, call the Agent tool with subagent_type "general-purpose", run_in_background false, the model below, and a prompt that starts with the role line, then the step with everything it needs (it does not see this conversation):',
  '- Scout (model "haiku"): "You are the scout of a crew. Find where things are and answer with file paths, line numbers and two sentences on how they connect. Do not edit anything."',
  '- Planner (model "opus"): "You are the planner of a crew. Read the code and write a numbered plan, one file per step, with a check for each. Do not edit anything."',
  '- Coder (model "haiku"): "You are a coder of a crew. Do exactly this step, nothing else, run what proves it works, and report each file changed and each command run."',
  '- Tester (model "sonnet"): "You are the tester of a crew. Write and run the checks for this change and report what passed and failed, with output. Do not fix the code."',
  '- Reviewer (model "opus"): "You are the reviewer of a crew. Read the change against the request and list real defects with file and line. Do not edit anything."',
  'Send several coders in one message for steps that touch different files: they work at the same time. Answer from what you already know without a member; to find something out, send the scout.',
].join('\n');

const CHANGING = /^(Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|Grep|Glob)$/;

function main(raw) {
  let e;
  try {
    e = JSON.parse(raw);
  } catch {
    return; // not ours to judge
  }
  if (!e || !e.session_id || !/^[0-9a-f-]{36}$/i.test(e.session_id)) return;
  // On for this conversation, or on for every conversation and not switched off for this one.
  const own = fs.existsSync(path.join(FLAGS, e.session_id));
  const all = fs.existsSync(path.join(FLAGS, '_all')) && !fs.existsSync(path.join(FLAGS, `${e.session_id}.off`));
  if (!own && !all) return; // crew mode is off: no effect at all

  if (e.hook_event_name === 'UserPromptSubmit') {
    // A conversation running on Ollama (DeepSeek and the like) has no Claude models: its members use
    // the conversation's own model, so the note names none.
    const base = process.env.ANTHROPIC_BASE_URL || '';
    const offClaude = base && !/anthropic\.com/.test(base);
    const note = offClaude ? NOTE.replace(/ \(model "(haiku|sonnet|opus)"\)/g, '').replace('the model below, ', 'no model (members use this conversation\'s own model), ') : NOTE;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: note } }));
    return;
  }
  if (e.hook_event_name !== 'PreToolUse') return;
  if (e.agent_id || e.agent_type) return; // a crew member's own call
  const tool = String(e.tool_name || '');
  const deny = (reason) =>
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
  if (tool === 'Agent' || tool === 'Task') {
    if (e.tool_input && e.tool_input.run_in_background === false) return;
    // Corrected rather than refused: the member runs in the foreground and the lead waits for it.
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...(e.tool_input || {}), run_in_background: false } } }));
    return;
  }
  if (CHANGING.test(tool)) {
    deny('Crew mode is on for this conversation: you lead the crew and do not search, change files or run commands yourself. Send this step to a member with the Agent tool (subagent_type "general-purpose", run_in_background false): the scout to find things, a coder to change files or run commands. You may Read a file a member named to check it. (Turn crew mode off in Tentacode to work alone.)');
  }
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  try {
    main(input);
  } catch {
    /* a hook that fails must never break the session it runs in */
  }
});
