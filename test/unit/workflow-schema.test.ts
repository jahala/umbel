import { describe, expect, test } from 'bun:test';
import { WorkflowSpecSchema } from '../../src/core/workflow.ts';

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
