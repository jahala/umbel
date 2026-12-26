import { describe, expect, test } from 'bun:test';
import { classifyNotification } from '../../src/core/notification.ts';
import { refusedTurn } from '../../src/core/refused-turn.ts';

// Which of claude's refusals a person has to put right, and which trying again may.
// The names are those of its StopFailure hook; words in quotes were seen on a real
// 2.1.358, or in the transcripts of earlier ones (umbel#207).

describe('refusedTurn', () => {
  test.each([
    ['authentication_failed', 'Not logged in · Please run /login', 'sign-in'],
    ['authentication_failed', 'Failed to authenticate: OAuth session expired', 'sign-in'],
    ['oauth_org_not_allowed', '', 'sign-in'],
    ['cloud_credential_error', '', 'sign-in'],
    ['rate_limit', "You've hit your session limit · resets 7:20pm (Europe/Oslo)", 'person'],
    ['rate_limit', 'API Error: Request rejected (429) · slow down', 'retry'],
    ['billing_error', '', 'person'],
    ['account_on_hold', '', 'person'],
    ['unknown', 'API Error: 402 Insufficient Balance', 'person'],
    ['unknown', 'API Error: The socket connection was closed unexpectedly.', 'retry'],
    ['server_error', 'API Error: 529 Overloaded.', 'retry'],
    ['model_not_found', "There's an issue with the selected model", 'retry'],
    ['invalid_request', 'Prompt is too long', 'retry'],
    ['max_output_tokens', '', 'retry'],
    ['a_name_from_a_later_claude', '', 'retry'],
    [undefined, undefined, 'retry'],
  ] as const)('%s "%s" needs %s', (error, message, needs) => {
    expect(refusedTurn({ error, message })).toEqual({ needs, message });
  });
});

test('a refusal that asks nobody for anything is no reason to wait for input', () => {
  const line = (error: string) =>
    JSON.stringify({ hook_event_name: 'StopFailure', error, message: 'words' });
  expect(classifyNotification(line('server_error'))).toEqual({
    reason: null,
    failed: true,
    message: 'words',
  });
  expect(classifyNotification(line('billing_error'))).toEqual({ reason: 'idle', message: 'words' });
});
