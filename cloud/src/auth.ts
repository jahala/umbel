// The pairing token every route checks before a Durable Object is touched. It is
// 32 random bytes made at deploy time, stored as the Worker secret
// PAIRING_TOKEN and in the Mac's Keychain (umbel-cloud / <host>).

const BEARER = /^Bearer (.+)$/;

// Compares two strings without revealing where they first differ. The lengths
// are compared first, the usual accepted leak: it says nothing of the bytes.
export function sameToken(given: string, expected: string): boolean {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

// True when the request carries the configured token. With no token
// configured, every request is refused.
export function isAuthorized(request: Request, expected: string | undefined): boolean {
  if (expected === undefined || expected === '') return false;
  const match = BEARER.exec(request.headers.get('authorization') ?? '');
  return match?.[1] !== undefined && sameToken(match[1], expected);
}
