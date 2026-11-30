import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { prRefKey, type PrRef } from './trackerMarkdown.js';

/** A locally edited issue body that hasn't been pushed to GitHub yet. */
export interface IssueDraft {
  body: string;
  /** The GitHub body the draft started from; push refuses if GitHub no longer matches it. */
  baseBody: string;
  baseUpdatedAt: string | null;
  savedAt: string;
}

interface DraftMeta {
  baseBody: string;
  baseUpdatedAt: string | null;
  savedAt: string;
}

/** Outside the repo so drafts (company issue text) are never committed. */
export function draftsDir(): string {
  return process.env.CONNOR_REVIEW_DRAFTS_DIR || join(homedir(), '.connor-review', 'issues');
}

// Callers pass route params already validated by parsePullParams, so these
// segments can't contain path separators or `..`.
function paths(ref: PrRef): { body: string; meta: string } {
  const base = join(draftsDir(), ref.owner.toLowerCase(), ref.repo.toLowerCase(), String(ref.number));
  return { body: `${base}.md`, meta: `${base}.base.json` };
}

function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}

export function getDraft(ref: PrRef): IssueDraft | null {
  const p = paths(ref);
  if (!existsSync(p.body) || !existsSync(p.meta)) return null;
  const meta = JSON.parse(readFileSync(p.meta, 'utf8')) as DraftMeta;
  return { body: readFileSync(p.body, 'utf8'), ...meta };
}

/** Saves `body`; `base` is required when no draft exists yet and ignored otherwise. */
export function saveDraft(ref: PrRef, body: string, base?: { body: string; updatedAt: string | null }): IssueDraft {
  const p = paths(ref);
  const existing = getDraft(ref);
  if (!existing && !base) throw new Error('saveDraft needs a base for a new draft');
  const meta: DraftMeta = {
    baseBody: existing ? existing.baseBody : base!.body,
    baseUpdatedAt: existing ? existing.baseUpdatedAt : base!.updatedAt,
    savedAt: new Date().toISOString(),
  };
  // Body first: a crash between the two writes leaves no meta, so the draft reads as absent rather than half-based.
  writeAtomic(p.body, body);
  writeAtomic(p.meta, JSON.stringify(meta, null, 2));
  return { body, ...meta };
}

export function deleteDraft(ref: PrRef): void {
  const p = paths(ref);
  rmSync(p.meta, { force: true });
  rmSync(p.body, { force: true });
}

// Writes to one issue's body (GitHub or draft) run one at a time so none overwrites another.
const issueLocks = new Map<string, Promise<void>>();

export function withIssueLock<T>(issue: PrRef, fn: () => Promise<T>): Promise<T> {
  const key = prRefKey(issue).toLowerCase();
  const run = (issueLocks.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.then(() => {}, () => {});
  issueLocks.set(key, tail);
  void tail.then(() => { if (issueLocks.get(key) === tail) issueLocks.delete(key); });
  return run;
}
