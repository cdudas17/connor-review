import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/lib/claudeStream.js', () => ({ claudeStream: vi.fn() }));

import { claudeStream } from '../../src/lib/claudeStream.js';
import { claudeExec, ClaudeCliError } from '../../src/lib/claudeExec.js';

const mockedStream = claudeStream as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  mockedStream.mockReset();
});

describe('claudeExec', () => {
  it('runs a new streamed session with the given options and returns the final text', async () => {
    mockedStream.mockResolvedValue({ sessionId: 's', text: 'hello from claude', costUsd: 0.02 });
    const out = await claudeExec('what do you think of this diff?', {
      cwd: '/work/acme',
      model: 'claude-sonnet-5',
      allowedTools: ['Read', 'Edit'],
      permissionMode: 'acceptEdits',
      timeoutMs: 900_000,
      worker: { kind: 'Rebase', label: 'acme/app#1' },
    });
    expect(out).toBe('hello from claude');
    const [prompt, opts] = mockedStream.mock.calls[0];
    expect(prompt).toBe('what do you think of this diff?');
    expect(opts).toMatchObject({
      session: { mode: 'new' },
      cwd: '/work/acme',
      model: 'claude-sonnet-5',
      allowedTools: ['Read', 'Edit'],
      permissionMode: 'acceptEdits',
      timeoutMs: 900_000,
      worker: { kind: 'Rebase', label: 'acme/app#1' },
    });
  });

  it('defaults the timeout to 5 minutes', async () => {
    mockedStream.mockResolvedValue({ sessionId: 's', text: '', costUsd: null });
    await claudeExec('hi');
    expect(mockedStream.mock.calls[0][1].timeoutMs).toBe(300_000);
  });

  it('passes ClaudeCliError through unchanged', async () => {
    mockedStream.mockRejectedValue(new ClaudeCliError('TIMEOUT', 'claude -p timed out after 50ms', ''));
    await expect(claudeExec('hi', { timeoutMs: 50 })).rejects.toMatchObject({ name: 'ClaudeCliError', code: 'TIMEOUT' });
  });
});
