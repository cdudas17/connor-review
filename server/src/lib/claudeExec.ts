import { randomUUID } from 'node:crypto';
import { claudeStream } from './claudeStream.js';
import type { WorkerTag } from './workers.js';

export type ClaudeErrorCode = 'CLAUDE_NOT_INSTALLED' | 'TIMEOUT' | 'CLAUDE_FAILED' | 'SESSION_NOT_FOUND' | 'ABORTED';

export class ClaudeCliError extends Error {
  override readonly name = 'ClaudeCliError';
  constructor(
    readonly code: ClaudeErrorCode,
    message: string,
    readonly stderr: string,
  ) {
    super(message);
  }
}

export interface ClaudeExecOptions {
  /** Hard timeout in ms; default 300_000 (5 min). Claude responses for code
   * review are typically 5-30s but can run a few minutes on very large diffs
   * or when the model needs to think through complex changes — better to let
   * those run than to hard-cut early and force a retry. */
  timeoutMs?: number;
  /** Working directory for `claude -p`. Lets Claude grep the actual repo
   * being reviewed (e.g. `~/workspace/monorepo`) instead of the connor-review
   * server dir. Caller is responsible for validating the path. */
  cwd?: string;
  /** Restrict Claude to a specific set of tools (e.g. ['Read', 'Edit']) via
   * the CLI's `--allowedTools` flag. Used by the conflict-resolution route to
   * make sure Claude can't run arbitrary shell / git commands. Empty/undefined
   * leaves the default allowlist (everything) in place. */
  allowedTools?: string[];
  /** Pass `--permission-mode <mode>` so the CLI applies edits non-interactively.
   * Set to 'acceptEdits' for batch/headless flows where blocking on per-edit
   * prompts would deadlock. */
  permissionMode?: 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';
  /** Pin the model — e.g. 'claude-sonnet-5' for the review-chat surface
   *  that wants a faster/cheaper tier than the caller's default. Passed
   *  through as `--model <name>`; unset lets the CLI use its own default. */
  model?: string;
  /** How this run appears in the Workers tab. */
  worker?: WorkerTag;
}

/** Runs one headless `claude -p` turn and resolves with its final message.
 * Goes through `claudeStream` so the Workers tab can show live activity.
 *
 * No retries — Claude CLI failures are usually terminal (not installed, prompt
 * rejected, model overloaded). Surfacing the error verbatim is more useful
 * than burning a second attempt.
 */
export async function claudeExec(prompt: string, opts: ClaudeExecOptions = {}): Promise<string> {
  const { text } = await claudeStream(prompt, {
    session: { mode: 'new', id: randomUUID() },
    cwd: opts.cwd,
    model: opts.model,
    allowedTools: opts.allowedTools,
    permissionMode: opts.permissionMode,
    timeoutMs: opts.timeoutMs ?? 300_000,
    worker: opts.worker,
    onEvent: () => {},
  });
  return text;
}
