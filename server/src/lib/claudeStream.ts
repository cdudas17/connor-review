import { spawn } from 'node:child_process';
import { claudeEnv } from './projectEnv.js';
import { ClaudeCliError, type ClaudeExecOptions } from './claudeExec.js';
import { trackWorker, type WorkerTag } from './workers.js';

export type ClaudeStreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'tool'; name: string; summary: string };

export interface ClaudeStreamOptions {
  /** 'new' creates the session via `--session-id`; 'resume' continues it via
   * `--resume`. The CLI only finds sessions created from the same cwd, so
   * callers must pass the same `cwd` on every turn. */
  session: { mode: 'new' | 'resume'; id: string };
  cwd?: string;
  model?: string;
  allowedTools?: string[];
  permissionMode?: ClaudeExecOptions['permissionMode'];
  /** Passed as `--append-system-prompt`. Goes in argv, so it must be
   * server-authored text, never raw user input. */
  systemPrompt?: string;
  /** Hard timeout in ms; default 300_000 (5 min). */
  timeoutMs?: number;
  /** Spawn claude as the leader of its own process group and signal the whole
   * group on timeout/abort, so tools it started (shells, test runners) die too. */
  processGroup?: boolean;
  /** Delay between SIGTERM and SIGKILL; default 2000ms. */
  killGraceMs?: number;
  signal?: AbortSignal;
  /** How this run appears in the Workers tab. */
  worker?: WorkerTag;
  onEvent: (e: ClaudeStreamEvent) => void;
}

export interface ClaudeStreamResult {
  sessionId: string;
  text: string;
  costUsd: number | null;
}

const STDERR_CAP = 64 * 1024;
const SUMMARY_MAX = 120;
const KILL_GRACE_MS = 2000;

function summarizeTool(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {};
  const raw = name === 'Bash' ? i.command : (i.file_path ?? i.pattern ?? '');
  const s = typeof raw === 'string' ? raw : '';
  return s.length > SUMMARY_MAX ? s.slice(0, SUMMARY_MAX) : s;
}

/** Runs one turn of `claude -p` with `--output-format stream-json`, emitting
 * text deltas and tool-use summaries as they arrive and resolving with the
 * final `result` line. The prompt is written via stdin (NOT argv) so large
 * diffs don't trip argv-length limits.
 *
 * Like claudeExec, no retries: failures are surfaced as ClaudeCliError. On
 * timeout or abort the child gets SIGTERM, then SIGKILL after `killGraceMs`.
 */
export function claudeStream(prompt: string, opts: ClaudeStreamOptions): Promise<ClaudeStreamResult> {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const args = ['-p', opts.session.mode === 'new' ? '--session-id' : '--resume', opts.session.id];
  args.push('--output-format', 'stream-json', '--verbose', '--include-partial-messages');
  if (opts.model) args.push('--model', opts.model);
  if (opts.allowedTools && opts.allowedTools.length > 0) {
    args.push('--allowedTools', opts.allowedTools.join(','));
  }
  if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
  if (opts.systemPrompt) args.push('--append-system-prompt', opts.systemPrompt);

  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new ClaudeCliError('ABORTED', 'claude -p aborted', ''));
      return;
    }
    const env = claudeEnv(opts.cwd);
    const child = spawn('claude', args, opts.processGroup ? { cwd: opts.cwd, env, detached: true } : { cwd: opts.cwd, env });
    const signalChild = (sig: NodeJS.Signals) => {
      if (opts.processGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch { /* group already gone; fall back to the child itself */ }
      }
      child.kill(sig);
    };
    let stderr = '';
    let buf = '';
    let final: Record<string, unknown> | null = null;
    let settled = false;
    let killReason: 'TIMEOUT' | 'ABORTED' | null = null;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    const fail = (err: ClaudeCliError) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.finish(err.code === 'TIMEOUT' ? 'timeout' : err.code === 'ABORTED' ? 'aborted' : 'failed', { error: err.message });
      reject(err);
    };
    const killError = (reason: 'TIMEOUT' | 'ABORTED') =>
      reason === 'TIMEOUT'
        ? new ClaudeCliError('TIMEOUT', `claude -p timed out after ${timeoutMs}ms`, stderr)
        : new ClaudeCliError('ABORTED', 'claude -p aborted', stderr);
    const kill = (reason: 'TIMEOUT' | 'ABORTED') => {
      if (killReason || settled) return;
      killReason = reason;
      signalChild('SIGTERM');
      // If SIGTERM is ignored, SIGKILL and reject without waiting on 'close'.
      killTimer = setTimeout(() => {
        signalChild('SIGKILL');
        fail(killError(reason));
      }, opts.killGraceMs ?? KILL_GRACE_MS);
    };
    const onAbort = () => kill('ABORTED');
    const worker = trackWorker(opts.worker, {
      pid: child.pid,
      cwd: opts.cwd,
      model: opts.model,
      timeoutMs,
      prompt,
      systemPrompt: opts.systemPrompt,
      session: opts.session,
      stop: onAbort,
    });
    const timer = setTimeout(() => kill('TIMEOUT'), timeoutMs);
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const handleLine = (raw: string) => {
      if (!raw.trim()) return;
      let msg: any;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg?.type === 'stream_event') {
        const d = msg.event?.type === 'content_block_delta' ? msg.event.delta : null;
        if (d?.type === 'text_delta' && typeof d.text === 'string') {
          worker.text(d.text);
          opts.onEvent({ type: 'delta', text: d.text });
        }
      } else if (msg?.type === 'assistant') {
        const content = msg.message?.content;
        if (!Array.isArray(content)) return;
        for (const block of content) {
          if (block?.type === 'tool_use' && typeof block.name === 'string') {
            const summary = summarizeTool(block.name, block.input);
            worker.tool(block.name, summary);
            opts.onEvent({ type: 'tool', name: block.name, summary });
          }
        }
      } else if (msg?.type === 'result') {
        final = msg;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    });
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_CAP);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        fail(new ClaudeCliError('CLAUDE_NOT_INSTALLED', 'claude CLI not found (install Claude Code: https://claude.com/claude-code)', stderr));
        return;
      }
      fail(new ClaudeCliError('CLAUDE_FAILED', `claude -p failed: ${stderr.trim() || err.message}`, stderr));
    });

    child.on('close', (code: number | null) => {
      handleLine(buf);
      buf = '';
      if (killReason) {
        fail(killError(killReason));
        return;
      }
      const res = final as Record<string, unknown> | null;
      if (res && res.is_error !== true && code === 0) {
        if (settled) return;
        settled = true;
        cleanup();
        worker.finish('done', {
          costUsd: typeof res.total_cost_usd === 'number' ? res.total_cost_usd : null,
          output: typeof res.result === 'string' ? res.result : '',
        });
        resolve({
          sessionId: typeof res.session_id === 'string' ? res.session_id : opts.session.id,
          text: typeof res.result === 'string' ? res.result : '',
          costUsd: typeof res.total_cost_usd === 'number' ? res.total_cost_usd : null,
        });
        return;
      }
      if (stderr.includes('No conversation found with session ID')) {
        fail(new ClaudeCliError('SESSION_NOT_FOUND', `claude session not found: ${opts.session.id}`, stderr));
        return;
      }
      const detail = stderr.trim() || (typeof res?.result === 'string' ? res.result : '') || (code === 0 ? 'no result received' : `exit ${code}`);
      fail(new ClaudeCliError('CLAUDE_FAILED', `claude -p failed: ${detail}`, stderr));
    });

    child.stdin.on('error', () => { /* child died before reading; close handler reports it */ });
    child.stdin.end(prompt);
  });
}
