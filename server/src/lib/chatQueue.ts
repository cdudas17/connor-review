import { ClaudeCliError } from './claudeExec.js';

export interface ChatJob {
  /** `owner/repo#number` */
  key: string;
  run: (signal: AbortSignal) => Promise<void>;
}

export interface ChatQueue {
  /** 0 means it started now; otherwise its 1-based place in the waiting line. */
  enqueue(job: ChatJob): { position: number; done: Promise<void> };
  /** Aborts the running job for `key` and removes queued jobs for `key`. */
  abort(key: string): boolean;
  /** Aborts the running job and rejects every queued job with ABORTED. */
  abortAll(): void;
  readonly size: number;
  stats(): { running: number; waiting: number; concurrency: number; active: Array<{ key: string; startedAt: number }> };
}

interface Entry {
  job: ChatJob;
  resolve: () => void;
  reject: (err: unknown) => void;
}

const abortedError = () => new ClaudeCliError('ABORTED', 'chat turn aborted', '');

export const MAX_CONCURRENT_CHATS = 2;

/** Runs up to `concurrency` jobs at once, FIFO, but never two jobs for the same
 * key together: both would `--resume` the same Claude session. */
export function createChatQueue(concurrency = MAX_CONCURRENT_CHATS): ChatQueue {
  const waiting: Entry[] = [];
  const running = new Map<Entry, AbortController>();
  const startedAt = new Map<Entry, number>();
  const isRunning = (key: string) => [...running.keys()].some((e) => e.job.key === key);

  function start(entry: Entry): void {
    const controller = new AbortController();
    running.set(entry, controller);
    startedAt.set(entry, Date.now());
    // Wrap in an async fn so a synchronous throw in run() is also contained.
    const finish = (settle: () => void) => {
      running.delete(entry);
      startedAt.delete(entry);
      settle();
      pump();
    };
    (async () => entry.job.run(controller.signal))().then(
      () => finish(entry.resolve),
      (err) => finish(() => entry.reject(err)),
    );
  }

  function pump(): void {
    for (let i = 0; i < waiting.length && running.size < concurrency;) {
      if (isRunning(waiting[i].job.key)) { i++; continue; }
      start(waiting.splice(i, 1)[0]);
    }
  }

  return {
    enqueue(job) {
      let entry!: Entry;
      const done = new Promise<void>((resolve, reject) => {
        entry = { job, resolve, reject };
        waiting.push(entry);
      });
      pump();
      const queuedAt = waiting.indexOf(entry);
      return { position: queuedAt === -1 ? 0 : queuedAt + 1, done };
    },
    abort(key) {
      let hit = false;
      for (let i = waiting.length - 1; i >= 0; i--) {
        if (waiting[i].job.key !== key) continue;
        waiting.splice(i, 1)[0].reject(abortedError());
        hit = true;
      }
      for (const [entry, controller] of running) {
        if (entry.job.key !== key) continue;
        controller.abort();
        hit = true;
      }
      return hit;
    },
    abortAll() {
      for (const entry of waiting.splice(0)) entry.reject(abortedError());
      for (const controller of running.values()) controller.abort();
    },
    get size() {
      return waiting.length + running.size;
    },
    stats() {
      return {
        running: running.size,
        waiting: waiting.length,
        concurrency,
        active: [...running.keys()].map((e) => ({ key: e.job.key, startedAt: startedAt.get(e) ?? Date.now() })),
      };
    },
  };
}

export const chatQueue: ChatQueue = createChatQueue();
