import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { streamChat, type ChatContext, type ChatRequestBody, type ChatServerEvent } from '../lib/chatStream.js';

interface PRTarget { owner: string; repo: string; number: number; }

export interface ChatTurn {
  id: string;
  role: 'user' | 'ai';
  body: string;
  ts: number;
  context?: ChatContext[];
  /** undefined = settled. Never persisted. */
  status?: 'queued' | 'streaming' | 'error';
  error?: string;
  tools?: Array<{ name: string; summary: string }>;
  /** Came from the pre-chat-panel stores. */
  migrated?: boolean;
}

export interface PRChat {
  turns: ChatTurn[];
  sessionId?: string;
  headSha?: string;
  savedAt: number;
  lastReadAt: number;
}

export type ChatBadge = { kind: 'loading' | 'error' | 'unread' | 'success' } | null;

type Store = Record<string, PRChat>;

const STORAGE_KEY = 'connor-review.prChat.v1';
export const ISSUE_CHAT_STORAGE_KEY = 'connor-review.issueChat.v1';
const LEGACY_CHAT_KEY = 'connor-review.aiChat.v1';
const LEGACY_THREAD_KEY = 'connor-review.claudeThread.v1';
const LEGACY_LOCAL_THREAD_KEY = 'connor-review.claudeLocalThread.v1';
const LEGACY_SUMMARY_KEY = 'connor-review.claudeSummary.v1';

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;
const PERSIST_THROTTLE_MS = 1000;
const INTERRUPTED = 'Interrupted — retry';
const STOPPED = 'Stopped';

function prKey(p: PRTarget): string { return `${p.owner}/${p.repo}#${p.number}`; }

function isInFlight(t: ChatTurn): boolean { return t.status === 'queued' || t.status === 'streaming'; }

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return (JSON.parse(raw) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

function sweep(store: Store, now: number): Store {
  const cutoff = now - MAX_AGE_MS;
  const fresh = Object.entries(store).filter(([, v]) => !(v.savedAt != null && v.savedAt < cutoff));
  if (fresh.length <= MAX_ENTRIES) return Object.fromEntries(fresh);
  fresh.sort((a, b) => (a[1].savedAt ?? 0) - (b[1].savedAt ?? 0));
  return Object.fromEntries(fresh.slice(fresh.length - MAX_ENTRIES));
}

/** Strips `status`; a turn still in flight is stored as interrupted so a reload
 * shows the partial body with a retry affordance instead of a stuck spinner. */
function toStored(t: ChatTurn): ChatTurn {
  const { status, ...rest } = t;
  if (status === 'queued' || status === 'streaming') return { ...rest, error: INTERRUPTED };
  return rest;
}

function persist(store: Store, key: string = STORAGE_KEY) {
  try {
    const stable: Store = {};
    for (const [k, v] of Object.entries(store)) stable[k] = { ...v, turns: v.turns.map(toStored) };
    localStorage.setItem(key, JSON.stringify(stable));
  } catch { /* quota — ignore */ }
}

function loadStore(key: string = STORAGE_KEY): Store {
  const raw = loadJson<Store>(key, {});
  const out: Store = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!v || !Array.isArray(v.turns)) continue;
    out[k] = { ...v, lastReadAt: v.lastReadAt ?? 0, turns: v.turns.map(toStored) };
  }
  return sweep(out, Date.now());
}

// ---- Legacy migration -------------------------------------------------------

interface LegacyTurn { role: 'user' | 'ai' | 'claude'; body: string; ts: number; error?: string; loading?: boolean }
interface LegacyChat { turns: LegacyTurn[]; savedAt?: number }
interface LegacyCard { loading?: boolean; body?: string; error?: string; savedAt?: number }
interface LegacyAnchor { path: string; line: number; startLine?: number; side: 'LEFT' | 'RIGHT' }

function splitKey(key: string): [string, string] | null {
  const i = key.indexOf('::');
  return i === -1 ? null : [key.slice(0, i), key.slice(i + 2)];
}

/** Parses `${path}|${start}-${line}|${side}`; path may itself contain `|`. */
function parseAnchor(s: string): { path: string; startLine: number; endLine: number; side: 'LEFT' | 'RIGHT' } | null {
  const sideAt = s.lastIndexOf('|');
  if (sideAt === -1) return null;
  const side = s.slice(sideAt + 1);
  const rest = s.slice(0, sideAt);
  const rangeAt = rest.lastIndexOf('|');
  if (rangeAt === -1 || (side !== 'LEFT' && side !== 'RIGHT')) return null;
  const m = /^(\d+)-(\d+)$/.exec(rest.slice(rangeAt + 1));
  if (!m) return null;
  return { path: rest.slice(0, rangeAt), startLine: Number(m[1]), endLine: Number(m[2]), side };
}

function legacyTurns(chat: LegacyChat, context?: ChatContext[]): ChatTurn[] {
  const out: ChatTurn[] = [];
  for (const t of chat.turns ?? []) {
    if (t.loading || t.error || !t.body) continue;
    const role = t.role === 'user' ? 'user' : 'ai';
    out.push({
      id: crypto.randomUUID(), role, body: t.body, ts: t.ts, migrated: true,
      ...(role === 'user' && context ? { context } : {}),
    });
  }
  return out;
}

/** Folds the four pre-chat-panel stores into `prChat.v1`. PRs that already have a
 * `prChat.v1` entry are left alone, so repeated runs never duplicate turns.
 * `removeLegacy` deletes the old keys once they've been folded in. */
export function migrateLegacyChatStorage(opts: { removeLegacy: boolean }): void {
  const current = loadJson<Store>(STORAGE_KEY, {});
  const collected = new Map<string, { turns: ChatTurn[]; savedAt: number }>();
  const add = (key: string, turns: ChatTurn[], savedAt: number | undefined) => {
    if (key in current || turns.length === 0) return;
    const entry = collected.get(key) ?? { turns: [], savedAt: 0 };
    entry.turns.push(...turns);
    entry.savedAt = Math.max(entry.savedAt, savedAt ?? 0, ...turns.map((t) => t.ts));
    collected.set(key, entry);
  };

  const chats = loadJson<Record<string, LegacyChat>>(LEGACY_CHAT_KEY, {});
  for (const [key, chat] of Object.entries(chats)) add(key, legacyTurns(chat), chat.savedAt);

  // The old hook only read the summary store when aiChat.v1 was empty.
  const summaries = loadJson<Record<string, LegacyCard>>(LEGACY_SUMMARY_KEY, {});
  for (const [key, card] of Object.entries(summaries)) {
    if (key in chats || card.loading || card.error || !card.body) continue;
    const ts = card.savedAt ?? Date.now();
    add(key, [{ id: crypto.randomUUID(), role: 'ai', body: card.body, ts, migrated: true }], ts);
  }

  const locals = loadJson<Record<string, LegacyChat & { anchor?: LegacyAnchor }>>(LEGACY_LOCAL_THREAD_KEY, {});
  for (const [storeKey, chat] of Object.entries(locals)) {
    const parts = splitKey(storeKey);
    const anchor = parts && parseAnchor(parts[1]);
    if (!parts || !anchor) continue;
    const context: ChatContext[] = [{ kind: 'lines', ...anchor }];
    add(parts[0], legacyTurns(chat, context), chat.savedAt);
  }

  const threads = loadJson<Record<string, LegacyCard>>(LEGACY_THREAD_KEY, {});
  for (const [storeKey, card] of Object.entries(threads)) {
    const parts = splitKey(storeKey);
    if (!parts || card.loading || card.error || !card.body) continue;
    const ts = card.savedAt ?? Date.now();
    // The old store kept only the reply, not the thread's path/line.
    const context: ChatContext[] = [{ kind: 'thread', path: null, line: null, url: null, excerpt: '' }];
    add(parts[0], [{ id: crypto.randomUUID(), role: 'ai', body: card.body, ts, context, migrated: true }], ts);
  }

  if (collected.size > 0) {
    const next: Store = { ...current };
    for (const [key, { turns, savedAt }] of collected) {
      turns.sort((a, b) => a.ts - b.ts);
      next[key] = { turns, savedAt, lastReadAt: savedAt };
    }
    persist(next);
  }

  if (opts.removeLegacy) {
    for (const k of [LEGACY_CHAT_KEY, LEGACY_THREAD_KEY, LEGACY_LOCAL_THREAD_KEY, LEGACY_SUMMARY_KEY]) {
      try { localStorage.removeItem(k); } catch { /* ignore */ }
    }
  }
}

// ---- Hook -------------------------------------------------------------------

interface Options {
  repoPathFor: (repo: string) => string | undefined;
  isViewing: (t: PRTarget) => boolean;
  onReplyWhileAway?: (t: PRTarget) => void;
  /** Defaults to the PR chat store; legacy migration only runs for the default. */
  storageKey?: string;
  /** Which server route family the chat talks to. */
  kind?: 'pulls' | 'issues';
}

/** Per-PR conversational chat with Claude. One session per PR; replies stream
 * in over SSE and keep landing after the drawer moves to another PR. */
export function usePRChat(opts: Options) {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const storageKey = opts.storageKey ?? STORAGE_KEY;
  const kind = opts.kind ?? 'pulls';
  const [chats, setChats] = useState<Store>(() => {
    if (storageKey === STORAGE_KEY) migrateLegacyChatStorage({ removeLegacy: true });
    return loadStore(storageKey);
  });
  // Mirrors `chats` synchronously so actions read the latest store without
  // waiting for React to run state updaters.
  const chatsRef = useRef<Store>(chats);
  const controllersRef = useRef(new Map<string, AbortController>());

  // Structural changes are written immediately; streaming body/tool updates at
  // most once per PERSIST_THROTTLE_MS so a partial answer survives a reload.
  const lastPersistRef = useRef(0);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const writeNow = useCallback(() => {
    if (persistTimerRef.current) { clearTimeout(persistTimerRef.current); persistTimerRef.current = null; }
    persist(chatsRef.current, storageKey);
    lastPersistRef.current = Date.now();
  }, [storageKey]);
  const schedulePersist = useCallback((throttled: boolean) => {
    const elapsed = Date.now() - lastPersistRef.current;
    if (!throttled || elapsed >= PERSIST_THROTTLE_MS) { writeNow(); return; }
    if (!persistTimerRef.current) persistTimerRef.current = setTimeout(writeNow, PERSIST_THROTTLE_MS - elapsed);
  }, [writeNow]);

  const commit = useCallback((fn: (s: Store) => Store, throttled = false) => {
    const next = fn(chatsRef.current);
    if (next === chatsRef.current) return;
    chatsRef.current = next;
    setChats(next);
    schedulePersist(throttled);
  }, [schedulePersist]);

  const updateChat = useCallback((key: string, fn: (c: PRChat) => PRChat, throttled = false) => {
    commit((s) => (s[key] ? { ...s, [key]: fn(s[key]) } : s), throttled);
  }, [commit]);

  const updateTurn = useCallback((key: string, turnId: string, fn: (t: ChatTurn) => ChatTurn, throttled = false) => {
    updateChat(key, (c) => ({ ...c, turns: c.turns.map((t) => (t.id === turnId ? fn(t) : t)) }), throttled);
  }, [updateChat]);

  // Persist the swept/migrated store once on mount.
  useEffect(() => { writeNow(); }, [writeNow]);

  useEffect(() => {
    const controllers = controllersRef.current;
    return () => {
      writeNow();
      for (const c of controllers.values()) c.abort();
      controllers.clear();
    };
  }, [writeNow]);

  const ask = useCallback((t: PRTarget, message: string, context?: ChatContext[]) => {
    const trimmed = message.trim();
    if (!trimmed) return;
    const key = prKey(t);
    const cur = chatsRef.current[key];
    if (controllersRef.current.has(key) || cur?.turns.some(isInFlight)) return;

    const body: ChatRequestBody = { message: trimmed };
    if (context && context.length > 0) body.context = context;
    if (cur?.sessionId) {
      body.sessionId = cur.sessionId;
      if (cur.headSha) body.lastHeadSha = cur.headSha;
    }
    // Sent even with a sessionId: if the CLI session has vanished, the server
    // replays this into a fresh one (it ignores it on a successful resume).
    // `cur` predates this turn, so the new user/ai pair isn't included.
    const transcript = (cur?.turns ?? [])
      .filter((turn) => !turn.status && !turn.error)
      .map((turn) => ({ role: turn.role, body: turn.body }));
    if (transcript.length > 0) body.transcript = transcript;
    const repoPath = optsRef.current.repoPathFor(t.repo);
    if (repoPath) body.repoPath = repoPath;

    const now = Date.now();
    const aiId = crypto.randomUUID();
    const userTurn: ChatTurn = { id: crypto.randomUUID(), role: 'user', body: trimmed, ts: now, ...(body.context ? { context: body.context } : {}) };
    const aiTurn: ChatTurn = { id: aiId, role: 'ai', body: '', ts: now, status: 'streaming' };
    commit((s) => ({
      ...s,
      [key]: {
        turns: [...(s[key]?.turns ?? []), userTurn, aiTurn],
        sessionId: s[key]?.sessionId,
        headSha: s[key]?.headSha,
        savedAt: now,
        lastReadAt: s[key]?.lastReadAt ?? 0,
      },
    }));

    const controller = new AbortController();
    controllersRef.current.set(key, controller);
    const live = () => controllersRef.current.get(key) === controller;
    const finish = () => { if (live()) controllersRef.current.delete(key); };
    const fail = (msg: string) => {
      updateTurn(key, aiId, (turn) => ({ ...turn, status: 'error', error: msg, ts: Date.now() }));
      updateChat(key, (c) => ({ ...c, savedAt: Date.now() }));
    };

    const onEvent = (e: ChatServerEvent) => {
      if (!live()) return;
      switch (e.event) {
        case 'queued':
          updateTurn(key, aiId, (turn) => ({ ...turn, status: 'queued' }));
          break;
        case 'session':
          updateChat(key, (c) => ({ ...c, sessionId: e.sessionId, headSha: e.headSha }));
          updateTurn(key, aiId, (turn) => ({ ...turn, status: 'streaming' }));
          break;
        case 'delta':
          updateTurn(key, aiId, (turn) => ({ ...turn, status: 'streaming', body: turn.body + e.text }), true);
          break;
        case 'tool':
          updateTurn(key, aiId, (turn) => ({ ...turn, status: 'streaming', tools: [...(turn.tools ?? []), { name: e.name, summary: e.summary }] }), true);
          break;
        case 'done': {
          finish();
          const doneAt = Date.now();
          const viewing = optsRef.current.isViewing(t);
          updateTurn(key, aiId, (turn) => {
            const { status: _status, ...settled } = turn;
            return { ...settled, body: e.text || turn.body, ts: doneAt };
          });
          updateChat(key, (c) => ({ ...c, savedAt: doneAt, lastReadAt: viewing ? doneAt : c.lastReadAt }));
          if (!viewing) optsRef.current.onReplyWhileAway?.(t);
          break;
        }
        case 'error':
          finish();
          fail(e.message);
          break;
      }
    };

    streamChat(t, body, onEvent, controller.signal, kind)
      .then(finish)
      .catch((err: unknown) => {
        if (!live()) return;
        finish();
        fail(err instanceof Error ? err.message : String(err));
      });
  }, [commit, kind, updateChat, updateTurn]);

  /** Aborts the in-flight turn, if any. Returns whether one was running. */
  const abort = useCallback((key: string): boolean => {
    const controller = controllersRef.current.get(key);
    if (!controller) return false;
    controllersRef.current.delete(key);
    controller.abort();
    return true;
  }, []);

  const stop = useCallback((t: PRTarget) => {
    const key = prKey(t);
    if (!abort(key)) return;
    updateChat(key, (c) => ({
      ...c,
      savedAt: Date.now(),
      turns: c.turns.map((turn) => (isInFlight(turn) ? { ...turn, status: 'error', error: STOPPED } : turn)),
    }));
    api.cancelChat(t.owner, t.repo, t.number, kind).catch(() => {});
  }, [abort, kind, updateChat]);

  const clear = useCallback((t: PRTarget) => {
    const key = prKey(t);
    abort(key);
    commit((s) => {
      if (!(key in s)) return s;
      const next = { ...s };
      delete next[key];
      return next;
    });
    // Always cancel: a turn from before a reload may still be running server-side.
    api.cancelChat(t.owner, t.repo, t.number, kind).catch(() => {});
  }, [abort, commit, kind]);

  const retry = useCallback((t: PRTarget) => {
    const key = prKey(t);
    const cur = chatsRef.current[key];
    if (!cur || controllersRef.current.has(key)) return;
    const last = cur.turns[cur.turns.length - 1];
    if (!last || last.role !== 'ai' || !(last.error || last.status === 'error')) return;
    let userIdx = -1;
    for (let i = cur.turns.length - 2; i >= 0; i--) {
      if (cur.turns[i].role === 'user') { userIdx = i; break; }
    }
    if (userIdx === -1) return;
    const user = cur.turns[userIdx];
    updateChat(key, (c) => ({ ...c, turns: c.turns.slice(0, userIdx) }));
    ask(t, user.body, user.context);
  }, [ask, updateChat]);

  /** No-op when nothing is unread, so callers can fire it from effects freely. */
  const markRead = useCallback((t: PRTarget) => {
    const key = prKey(t);
    const cur = chatsRef.current[key];
    const lastAi = cur && [...cur.turns].reverse().find((turn) => turn.role === 'ai');
    if (!cur || !lastAi || cur.lastReadAt >= lastAi.ts) return;
    updateChat(key, (c) => ({ ...c, lastReadAt: Date.now() }));
  }, [updateChat]);

  const chatFor = useCallback((t: PRTarget): PRChat | null => chats[prKey(t)] ?? null, [chats]);

  const badgeFor = useCallback((t: PRTarget): ChatBadge => {
    const chat = chats[prKey(t)];
    if (!chat || chat.turns.length === 0) return null;
    if (chat.turns.some(isInFlight)) return { kind: 'loading' };
    const lastAi = [...chat.turns].reverse().find((turn) => turn.role === 'ai');
    if (lastAi?.error) return { kind: 'error' };
    if (lastAi && lastAi.ts > chat.lastReadAt) return { kind: 'unread' };
    return { kind: 'success' };
  }, [chats]);

  return { chatFor, ask, retry, stop, clear, clearAllForPR: clear, markRead, badgeFor };
}
