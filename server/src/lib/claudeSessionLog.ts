import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface SessionTurn {
  at: number;
  text: string;
}

const MAX_TURN = 64_000;
const SESSION_ID_RE = /^[0-9a-f-]{36}$/i;

const projectsDir = () => join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');

/** The CLI stores a session at `projects/<encoded cwd>/<id>.jsonl`; searching avoids depending on its cwd encoding. */
async function findSessionFile(sessionId: string): Promise<string | null> {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  const root = projectsDir();
  let dirs: string[];
  try { dirs = await fs.readdir(root); } catch { return null; }
  for (const d of dirs) {
    const file = join(root, d, `${sessionId}.jsonl`);
    try { await fs.access(file); return file; } catch { /* not in this project dir */ }
  }
  return null;
}

/** Prompts the caller sent in this session (string `user` messages; tool results and skill text are arrays). */
export async function readSessionTurns(sessionId: string): Promise<SessionTurn[] | null> {
  const file = await findSessionFile(sessionId);
  if (!file) return null;
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); } catch { return null; }
  const turns: SessionTurn[] = [];
  for (const line of raw.split('\n')) {
    if (!line.includes('"type":"user"')) continue;
    let m: { type?: string; isSidechain?: boolean; timestamp?: string; message?: { content?: unknown } };
    try { m = JSON.parse(line); } catch { continue; }
    if (m.type !== 'user' || m.isSidechain || typeof m.message?.content !== 'string') continue;
    const text = m.message.content;
    turns.push({ at: Date.parse(m.timestamp ?? '') || 0, text: text.length > MAX_TURN ? `${text.slice(0, MAX_TURN)}\n…[${text.length - MAX_TURN} more chars]` : text });
  }
  return turns;
}

/**
 * The session's running cost (the CLI's `cost-state` lines are cumulative) just before the
 * first prompt sent at or after `turnStartedAt`. null when the file or that prompt isn't found.
 */
export async function readSessionCostBefore(sessionId: string, turnStartedAt: number): Promise<number | null> {
  const file = await findSessionFile(sessionId);
  if (!file) return null;
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); } catch { return null; }
  let total = 0;
  for (const line of raw.split('\n')) {
    const cost = line.includes('"type":"cost-state"');
    if (!cost && !line.includes('"type":"user"')) continue;
    let m: { type?: string; isSidechain?: boolean; timestamp?: string; totalCostUSD?: number; message?: { content?: unknown } };
    try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'cost-state' && typeof m.totalCostUSD === 'number') total = m.totalCostUSD;
    else if (m.type === 'user' && !m.isSidechain && typeof m.message?.content === 'string'
      && (Date.parse(m.timestamp ?? '') || 0) >= turnStartedAt) return total;
  }
  return null;
}
