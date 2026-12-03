import { describe, expect, it } from 'vitest';
import { isAuthorized, sameToken } from './auth.ts';

const withAuth = (value?: string): Request =>
  new Request('https://cloud.test/version', {
    headers: value === undefined ? {} : { authorization: value },
  });

describe('the pairing token check', () => {
  it('accepts the configured token as a bearer token', () => {
    expect(isAuthorized(withAuth('Bearer tok'), 'tok')).toBe(true);
  });

  it('refuses a missing, wrong, prefixed or bare token', () => {
    expect(isAuthorized(withAuth(), 'tok')).toBe(false);
    expect(isAuthorized(withAuth('Bearer to'), 'tok')).toBe(false);
    expect(isAuthorized(withAuth('Bearer tokk'), 'tok')).toBe(false);
    expect(isAuthorized(withAuth('tok'), 'tok')).toBe(false);
  });

  it('refuses everything when no token is configured', () => {
    expect(isAuthorized(withAuth('Bearer '), '')).toBe(false);
    expect(isAuthorized(withAuth('Bearer x'), undefined)).toBe(false);
  });

  it('compares equal-length tokens byte by byte', () => {
    expect(sameToken('abc', 'abc')).toBe(true);
    expect(sameToken('abc', 'abd')).toBe(false);
  });
});
