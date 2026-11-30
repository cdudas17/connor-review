import { randomUUID } from 'node:crypto';

export type WorkerStatus = 'running' | 'done' | 'failed' | 'timeout' | 'aborted';

export interface WorkerTag {
  kind: string;
  /** Starts with `owner/repo#N` when there is one; the Workers tab links it. */
  label: string;
  /** The queue job key, so the Workers tab can tell a queue slot that hasn't spawned claude yet. */
  queueKey?: string;
}

export interface WorkerInfo extends WorkerTag {
  id: string;
  process: string;
  status: WorkerStatus;
  pid: number | null;
  cwd: string | null;
  model: string | null;
  startedAt: number;
  endedAt: number | null;
  timeoutMs: number;
  toolCount: number;
  lastTool: { name: string; summary: string; at: number } | null;
  costUsd: number | null;
  error: string | null;
  /** Claude session; on 'resume', `prompt` is only this turn's message and earlier turns live in the session. */
  session: { id: string; mode: 'new' | 'resume' } | null;
}

/** Text deltas are merged into the latest text event, so an event's `text` can grow after it is first read. */
export type WorkerEvent =
  | { seq: number; at: number; type: 'text'; text: string }
  | { seq: number; at: number; type: 'tool'; name: string; summary: string };

export interface WorkerDetail {
  worker: WorkerInfo;
  prompt: string;
  systemPrompt: string | null;
  output: string | null;
  /** Events with `seq >= after`; re-send the last seq you hold to pick up text appended to it. */
  events: WorkerEvent[];
  /** Lowest seq still kept; older events were dropped to cap memory. */
  firstSeq: number;
}

export interface WorkerHandle {
  text(delta: string): void;
  tool(name: string, summary: string): void;
  finish(status: Exclude<WorkerStatus, 'running'>, extra?: { costUsd?: number | null; error?: string; output?: string }): void;
}

interface WorkerRecord {
  info: WorkerInfo;
  prompt: string;
  systemPrompt: string | null;
  output: string | null;
  events: WorkerEvent[];
  nextSeq: number;
  stop: () => void;
}

const MAX_RECENT = 40;
const RECENT_TTL_MS = 6 * 60 * 60_000;
const MAX_EVENTS = 2000;
const MAX_TEXT_EVENT = 16_000;
const MAX_PROMPT = 64_000;
const MAX_OUTPUT = 64_000;

let processName = 'hub';
const live = new Map<string, WorkerRecord>();
const recent: WorkerRecord[] = [];

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n…[${s.length - max} more chars]` : s);

export const workerProcessName = () => processName;

export function setWorkerProcessName(name: string) {
  processName = name;
}

export function trackWorker(
  tag: WorkerTag | undefined,
  init: {
    pid: number | undefined;
    cwd?: string;
    model?: string;
    timeoutMs: number;
    prompt?: string;
    systemPrompt?: string;
    session?: { id: string; mode: 'new' | 'resume' };
    stop: () => void;
  },
): WorkerHandle {
  const info: WorkerInfo = {
    kind: tag?.kind ?? 'Claude',
    label: tag?.label ?? init.cwd ?? '',
    queueKey: tag?.queueKey,
    id: `${processName}-${randomUUID().slice(0, 8)}`,
    process: processName,
    status: 'running',
    pid: init.pid ?? null,
    cwd: init.cwd ?? null,
    model: init.model ?? null,
    startedAt: Date.now(),
    endedAt: null,
    timeoutMs: init.timeoutMs,
    toolCount: 0,
    lastTool: null,
    costUsd: null,
    error: null,
    session: init.session ?? null,
  };
  const rec: WorkerRecord = { info, prompt: clip(init.prompt ?? '', MAX_PROMPT),
    systemPrompt: init.systemPrompt ? clip(init.systemPrompt, MAX_PROMPT) : null,
    output: null, events: [], nextSeq: 0, stop: init.stop };
  live.set(info.id, rec);
  const push = (e: WorkerEvent) => {
    rec.events.push(e);
    if (rec.events.length > MAX_EVENTS) rec.events.splice(0, rec.events.length - MAX_EVENTS);
  };
  return {
    text(delta) {
      const last = rec.events[rec.events.length - 1];
      if (last?.type === 'text' && last.text.length < MAX_TEXT_EVENT) last.text += delta;
      else push({ seq: rec.nextSeq++, at: Date.now(), type: 'text', text: delta });
    },
    tool(name, summary) {
      info.toolCount++;
      info.lastTool = { name, summary, at: Date.now() };
      push({ seq: rec.nextSeq++, at: info.lastTool.at, type: 'tool', name, summary });
    },
    finish(status, extra) {
      if (!live.delete(info.id)) return;
      info.status = status;
      info.endedAt = Date.now();
      info.costUsd = extra?.costUsd ?? null;
      info.error = extra?.error ?? null;
      rec.output = extra?.output != null ? clip(extra.output, MAX_OUTPUT) : null;
      recent.unshift(rec);
      recent.length = Math.min(recent.length, MAX_RECENT);
    },
  };
}

const freshRecent = () => {
  const cutoff = Date.now() - RECENT_TTL_MS;
  return recent.filter((r) => (r.info.endedAt ?? 0) >= cutoff);
};

export function listWorkers(): { running: WorkerInfo[]; recent: WorkerInfo[] } {
  return {
    running: [...live.values()].map((r) => ({ ...r.info })),
    recent: freshRecent().map((r) => ({ ...r.info })),
  };
}

export function getWorkerDetail(id: string, after = 0): WorkerDetail | undefined {
  const rec = live.get(id) ?? freshRecent().find((r) => r.info.id === id);
  if (!rec) return undefined;
  return {
    worker: { ...rec.info },
    prompt: rec.prompt,
    systemPrompt: rec.systemPrompt,
    output: rec.output,
    events: rec.events.filter((e) => e.seq >= after).map((e) => ({ ...e })),
    firstSeq: rec.events[0]?.seq ?? rec.nextSeq,
  };
}

export function stopWorker(id: string): boolean {
  const rec = live.get(id);
  if (!rec) return false;
  rec.stop();
  return true;
}

export function resetWorkersForTests() {
  live.clear();
  recent.length = 0;
}
