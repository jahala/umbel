import { type Json, obj, parseObject, str } from './json.ts';
import { type RefusedTurn, refusedTurn } from './refused-turn.ts';

// Classify a worker's latest needs-input notification.
//
// events/notification is an append-only JSONL file (one line per Notification /
// PermissionRequest hook fire — see adapters/hooks/notify.sh and the opencode plugin).
// The LATEST line is the current state. This pure function maps it to a reason
// the orchestrator can branch on, so `needsInput:true` is no longer ambiguous
// between "blocked on a permission prompt" and "done and idling".

// 'sign-in' comes from the CLI's sign-in screen, or from a turn refused for want of
// one.
export const NEEDS_INPUT_REASONS = ['permission', 'idle', 'question', 'sign-in'] as const;
export type NeedsInputReason = (typeof NEEDS_INPUT_REASONS)[number];

export interface NotificationClassification {
  // null = the latest notification is informational (auth_success, elicitation
  // completion) or absent/malformed — the worker is NOT awaiting input.
  reason: NeedsInputReason | null;
  // The pending tool, from a structured tool_name (claude's and codex's
  // PermissionRequest, opencode) or claude's worker_permission_prompt message.
  // Absent when unknown.
  tool?: string;
  message?: string;
  // The turn is over because the provider refused it, and trying again may work.
  // Nobody is asked for anything, so there is no reason.
  failed?: true;
}

// notification_type values that are informational, not a worker awaiting input.
const NON_BLOCKING: ReadonlySet<string> = new Set([
  'auth_success',
  'elicitation_complete',
  'elicitation_response',
]);

// PURE and total: nothing readable is no reason.
export function classifyNotification(jsonlContent: string): NotificationClassification {
  const latest = parseObject(jsonlContent.trimEnd().split('\n').at(-1) ?? '');
  if (latest === undefined) return { reason: null };

  if (latest.hook_event_name === 'StopFailure') return classifyRefusal(refusedTurn(latest));

  const type = str(latest.notification_type);
  const message = str(latest.message);

  if (type !== undefined && NON_BLOCKING.has(type)) return { reason: null };
  if (type === 'idle_prompt') {
    return { reason: 'idle', message };
  }
  if (type === 'elicitation_dialog') {
    return { reason: 'question', message };
  }

  // Everything else that reached the notification hook is the worker awaiting a
  // decision: permission_prompt, worker_permission_prompt, gemini ToolPermission,
  // codex PermissionRequest (tool_name, no type), opencode permission — or an
  // unrecognized event, which we surface conservatively rather than hide.
  const tool = toolIn(latest, message);
  return { reason: 'permission', tool, message: message ?? wish(tool, obj(latest.tool_input)) };
}

// A worker that needs its account seen to sits at its prompt, so it reads `idle`,
// as it does whenever the text it shows is no question.
function classifyRefusal({ needs, message }: RefusedTurn): NotificationClassification {
  if (needs === 'retry') return { reason: null, failed: true, message };
  return { reason: needs === 'sign-in' ? 'sign-in' : 'idle', message };
}

// What the tool would do, where its input says so in one field.
function wish(tool: string | undefined, input: Json): string | undefined {
  const what = str(input.command) ?? str(input.file_path) ?? str(input.url);
  return tool === undefined || what === undefined ? tool : `${tool}: ${what}`;
}

// Codex's PermissionRequest and opencode name the tool. Claude's subagent prompt
// holds it in its message: "<agentId> needs permission for <tool>".
function toolIn(notification: Json, message: string | undefined): string | undefined {
  return str(notification.tool_name) || message?.match(/needs permission for (\S+)/)?.[1];
}
