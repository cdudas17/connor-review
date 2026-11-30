import { toApiError, type WorkJobEvent } from './api.js';

export type ChatContext =
  | { kind: 'lines'; path: string; startLine?: number; endLine: number; side: 'LEFT' | 'RIGHT'; text?: string }
  | { kind: 'thread'; path: string | null; line: number | null; url: string | null; excerpt: string }
  | { kind: 'comment'; url: string | null; author: string | null; path: string | null; line: number | null; text: string }
  | { kind: 'description'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'ci'; excerpt: string };

export interface ChatRequestBody {
  message: string;
  sessionId?: string;
  lastHeadSha?: string;
  context?: ChatContext[];
  transcript?: Array<{ role: 'user' | 'ai'; body: string }>;
  repoPath?: string;
}

export type ChatServerEvent =
  | { event: 'queued'; position: number }
  | { event: 'session'; sessionId: string; headSha: string }
  | { event: 'delta'; text: string }
  | { event: 'tool'; name: string; summary: string }
  | { event: 'done'; text: string; costUsd: number | null }
  | { event: 'error'; code: string; message: string };

/** Parses one SSE frame into `{ event, ...data }`; null for comment-only (ping) or malformed frames. */
export function parseFrame(frame: string): (Record<string, unknown> & { event: string }) | null {
  let name: string | null = null;
  const data: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) name = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
  }
  if (!name || data.length === 0) return null;
  try {
    return { event: name, ...JSON.parse(data.join('\n')) };
  } catch {
    return null;
  }
}

/** Feeds each SSE frame of `res` to `dispatch`. Resolves false when aborted mid-stream. */
async function readFrames(res: Response, signal: AbortSignal | undefined, dispatch: (frame: string) => void): Promise<boolean> {
  if (!res.body) throw new Error('Stream response had no body');
  const reader = res.body.getReader();
  // Cancelling the reader unblocks a pending read() even if the fetch layer doesn't.
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (signal?.aborted) return false;
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      dispatch(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 2);
    }
  }
  signal?.removeEventListener('abort', onAbort);
  if (buffer.trim()) dispatch(buffer);
  return true;
}

export async function streamChat(
  target: { owner: string; repo: string; number: number },
  body: ChatRequestBody,
  onEvent: (e: ChatServerEvent) => void,
  signal?: AbortSignal,
  kind: 'pulls' | 'issues' = 'pulls',
): Promise<void> {
  const { owner, repo, number } = target;
  try {
    const res = await fetch(`/api/${kind}/${owner}/${repo}/${number}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw await toApiError(res);

    let finished = false;
    const completed = await readFrames(res, signal, (frame) => {
      const evt = parseFrame(frame) as ChatServerEvent | null;
      if (!evt) return;
      if (evt.event === 'done' || evt.event === 'error') finished = true;
      onEvent(evt);
    });
    if (!completed) return;
    if (!finished) {
      onEvent({ event: 'error', code: 'STREAM_CLOSED', message: 'Connection to the server closed before the reply finished.' });
    }
  } catch (e) {
    if (signal?.aborted) return;
    throw e;
  }
}

/** Streams one work job: replays its history, then live events, resolving once a
 * terminal state arrives or the server closes the stream. */
/** One stream for all of an issue's jobs: replays unfinished jobs' history, then live events
 * (including jobs started later). Resolves when the server closes it. */
export async function streamIssueWorkJobs(
  issueKey: string,
  onEvent: (jobId: string, e: WorkJobEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const res = await fetch(`/api/work-jobs/stream?issue=${encodeURIComponent(issueKey)}`, { signal });
    if (!res.ok) throw await toApiError(res);
    await readFrames(res, signal, (frame) => {
      const parsed = parseFrame(frame) as { jobId?: string; event?: WorkJobEvent } | null;
      if (parsed?.jobId && parsed.event) onEvent(parsed.jobId, parsed.event);
    });
  } catch (e) {
    if (signal?.aborted) return;
    throw e;
  }
}
