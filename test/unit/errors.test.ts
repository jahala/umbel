import { describe, expect, test } from 'bun:test';
import { ProviderNotSignedInError, TurnFailedError } from '../../src/core/errors.ts';

describe('TurnFailedError', () => {
  test('says which worker, what happened, and what it was asking', () => {
    const asked = new TurnFailedError('w', 'input', 'Allow Bash(ls)?');
    expect(asked.name).toBe('TurnFailedError');
    expect(asked.sessionName).toBe('w');
    expect(asked.message).toContain('w');
    expect(asked.message).toContain('Allow Bash(ls)?');
    expect(new TurnFailedError('w', 'timeout').message).not.toContain('undefined');
  });
});

describe('ProviderNotSignedInError', () => {
  test('names the screen line and the cause it shows', () => {
    const err = new ProviderNotSignedInError(
      'gemini',
      'How would you like to authenticate for this project?',
      'Failed to sign in. Message: quota exceeded',
    );
    expect(err.providerName).toBe('gemini');
    expect(err.line).toBe('How would you like to authenticate for this project?');
    expect(err.screenCause).toBe('Failed to sign in. Message: quota exceeded');
    expect(err.message).toContain('Failed to sign in. Message: quota exceeded');
    expect(err.message).toContain('once in a terminal');
    expect(err.message).toContain('gemini could not sign in here');
    expect(err.message).not.toContain('is not signed in');
  });

  test('keeps the sign-in remedy when the screen shows no cause', () => {
    const err = new ProviderNotSignedInError('claude', 'Select login method:');
    expect(err.message).toContain('run claude once in a terminal and sign in');
    expect(err.message).toContain('claude is not signed in here');
    expect(err.message).not.toContain('The screen shows:');
  });
});
