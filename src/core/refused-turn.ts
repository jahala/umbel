import { type Json, str } from './json.ts';

// What claude's StopFailure hook says of a turn its provider refused. claude fires
// it in place of a stop, once it has given up retrying, with the error's name and
// the words it shows (umbel#207). Checked on 2.1.358.

export interface RefusedTurn {
  // What puts it right: a person who signs in, a person who sees to the account
  // or waits for its limit, or trying again.
  needs: 'sign-in' | 'person' | 'retry';
  message?: string;
}

// PURE.
export function refusedTurn(payload: Json): RefusedTurn {
  const message = str(payload.message);
  return { needs: needOf(str(payload.error), message ?? ''), message };
}

function needOf(error: string | undefined, words: string): RefusedTurn['needs'] {
  switch (error) {
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
    case 'cloud_credential_error':
      return 'sign-in';
    case 'billing_error':
    case 'account_on_hold':
      return 'person';
    case 'rate_limit':
      // The account's own limit reads "You've hit your ...". An API that is being
      // asked too fast answers 429, and claude shows that as an API error.
      return words.startsWith('API Error:') ? 'retry' : 'person';
    default:
      // An empty account at another endpoint has no name of its own.
      return words.startsWith('API Error: 402') ? 'person' : 'retry';
  }
}
