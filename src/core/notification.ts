import { type Json, parseObject, str } from './json.ts';

// Classify a worker's latest needs-input notification.
//
// events/notification is an append-only JSONL file (one line per Notification /
// PermissionRequest hook fire — see NOTIFY_HOOK_SCRIPT and the opencode plugin).
// The LATEST line is the current state. This pure function maps it to a reason
// the orchestrator can branch on, so `needsInput:true` is no longer ambiguous
// between "blocked on a permission prompt" and "done and idling".

// 'sign-in' comes from the pane, not a hook: the CLI is on its sign-in screen.
export type NeedsInputReason = 'permission' | 'idle' | 'question' | 'sign-in';

export interface NotificationClassification {
  // null = the latest notification is informational (auth_success, elicitation
  // completion) or absent/malformed — the worker is NOT awaiting input.
  reason: NeedsInputReason | null;
  // Best-effort: the pending tool. Reliable from a structured tool_name (Codex
  // PermissionRequest, OpenCode); parsed from Claude's worker_permission_prompt
  // message. NOT available for Claude's MAIN permission_prompt — its hook message
  // is the fixed "Claude needs your permission" with no tool field (verified
  // against claude 2.1.167). Absent when unknown.
  tool?: string;
  message?: string;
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
  return {
    reason: 'permission',
    tool: toolIn(latest, message),
    message,
  };
}

// Codex's PermissionRequest and opencode name the tool. Claude's subagent prompt
// holds it in its message: "<agentId> needs permission for <tool>".
function toolIn(notification: Json, message: string | undefined): string | undefined {
  return str(notification.tool_name) || message?.match(/needs permission for (\S+)/)?.[1];
}
