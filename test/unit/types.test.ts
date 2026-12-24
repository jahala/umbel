import { describe, expect, test } from 'bun:test';
import { SessionNameSchema, SessionSchema, WorkflowSpecSchema } from '../../src/core/types.ts';

describe('SessionNameSchema', () => {
  test('parses valid session name', () => {
    const result = SessionNameSchema.safeParse('my-session');
    expect(result.success).toBe(true);
  });

  test('rejects leading dash', () => {
    const result = SessionNameSchema.safeParse('-bad');
    expect(result.success).toBe(false);
  });

  test('rejects uppercase', () => {
    const result = SessionNameSchema.safeParse('MySession');
    expect(result.success).toBe(false);
  });

  test('rejects name over 63 chars', () => {
    const result = SessionNameSchema.safeParse('a'.repeat(64));
    expect(result.success).toBe(false);
  });

  test('accepts 63-char name', () => {
    const result = SessionNameSchema.safeParse(`a${'b'.repeat(62)}`);
    expect(result.success).toBe(true);
  });
});

describe('SessionSchema', () => {
  const validSession = {
    name: 'my-session',
    cwd: '/home/user/project',
    anonymous: false,
    createdAt: 1700000000,
  };

  test('parses valid session', () => {
    const result = SessionSchema.safeParse(validSession);
    expect(result.success).toBe(true);
  });

  test('parses session with optional model', () => {
    const result = SessionSchema.safeParse({ ...validSession, model: 'sonnet' });
    expect(result.success).toBe(true);
  });

  test('accepts any string model (provider-agnostic)', () => {
    // model is now z.string() — each provider validates its own model names.
    const result = SessionSchema.safeParse({ ...validSession, model: 'gpt-4' });
    expect(result.success).toBe(true);
  });

  test('rejects missing cwd', () => {
    const { cwd: _cwd, ...rest } = validSession;
    const result = SessionSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  test('rejects missing anonymous', () => {
    const { anonymous: _anonymous, ...rest } = validSession;
    const result = SessionSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  test('rejects missing createdAt', () => {
    const { createdAt: _createdAt, ...rest } = validSession;
    const result = SessionSchema.safeParse(rest);
    expect(result.success).toBe(false);
  });

  test('rejects negative createdAt', () => {
    const result = SessionSchema.safeParse({ ...validSession, createdAt: -1 });
    expect(result.success).toBe(false);
  });
});

describe('WorkflowSpecSchema', () => {
  const validWorker = { cwd: '/tmp/work' };
  const validStep = {
    run: 'reviewer',
    prompt: 'Review the code',
  };

  test('parses minimal valid workflow', () => {
    const result = WorkflowSpecSchema.safeParse({
      workers: { reviewer: validWorker },
      steps: [validStep],
    });
    expect(result.success).toBe(true);
  });

  test('rejects empty steps array', () => {
    const result = WorkflowSpecSchema.safeParse({
      workers: { reviewer: validWorker },
      steps: [],
    });
    expect(result.success).toBe(false);
  });

  test('rejects missing workers', () => {
    const result = WorkflowSpecSchema.safeParse({ steps: [validStep] });
    expect(result.success).toBe(false);
  });

  test('parses step with needs', () => {
    const result = WorkflowSpecSchema.safeParse({
      workers: { reviewer: validWorker, fixer: validWorker },
      steps: [
        { ...validStep, run: 'reviewer' },
        { run: 'fixer', prompt: 'Fix it', needs: ['reviewer'] },
      ],
    });
    expect(result.success).toBe(true);
  });

  test('parses step with outputs', () => {
    const result = WorkflowSpecSchema.safeParse({
      workers: { reviewer: validWorker },
      steps: [
        {
          ...validStep,
          outputs: { review: 'file:./review.md' },
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  test('parses step with assistant_last_message output', () => {
    const result = WorkflowSpecSchema.safeParse({
      workers: { reviewer: validWorker },
      steps: [
        {
          ...validStep,
          outputs: { summary: 'assistant_last_message' },
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  test('rejects output not starting with file: and not assistant_last_message', () => {
    const result = WorkflowSpecSchema.safeParse({
      workers: { reviewer: validWorker },
      steps: [
        {
          ...validStep,
          outputs: { bad: 'stdout' },
        },
      ],
    });
    expect(result.success).toBe(false);
  });

  test('parses step with wait condition', () => {
    const result = WorkflowSpecSchema.safeParse({
      workers: { reviewer: validWorker },
      steps: [
        {
          ...validStep,
          wait: 'stop',
        },
      ],
    });
    expect(result.success).toBe(true);
  });

  test('parses worker with model', () => {
    const result = WorkflowSpecSchema.safeParse({
      workers: { reviewer: { ...validWorker, model: 'opus' } },
      steps: [validStep],
    });
    expect(result.success).toBe(true);
  });
});
