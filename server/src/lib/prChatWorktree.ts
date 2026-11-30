import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import { gitExec } from './gitExec.js';

const PREFIX = 'connor-review-chat-';
const STALE_MS = 7 * 24 * 60 * 60 * 1000;

type PrRef = { owner: string; repo: string; number: number };

/** Deterministic per PR so `claude --resume` (which keys sessions by cwd) still finds the
 * session after a server restart. */
export function prChatWorktreePath(pr: PrRef, dir: string = tmpdir()): string {
  const safe = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  return resolvePath(dir, `${PREFIX}${safe(pr.owner)}-${safe(pr.repo)}-${pr.number}`);
}

export interface PrCheckout {
  /** Where the chat runs: our worktree, or wherever the branch is already checked out. */
  path: string;
  head: string;
  /** `git status -sb` header, e.g. `## feature...origin/feature [ahead 1]`. */
  status: string;
  /** Set when the JS dependency install failed, for the agent to know and retry. */
  installError?: string;
}

const run = (cwd: string, ...args: string[]) => gitExec(args, { cwd }).then((s) => s.trim());

/**
 * Returns a checkout of the PR's head branch, on the branch itself and tracking origin, like a
 * developer's own checkout. Creates a worktree of `repoCwd` on first use; if the branch is
 * already checked out somewhere else (git allows one checkout per branch), that checkout is
 * used instead. A clean checkout fast-forwards to the PR head; one with local work is left
 * as is. Callers must not run two of these for the same PR at once (the chat queue keys by PR).
 */
export async function ensurePrChatWorktree(
  repoCwd: string,
  pr: PrRef,
  headRefName: string,
  headSha?: string,
): Promise<PrCheckout> {
  let path = prChatWorktreePath(pr);
  const onBranch = async (p: string) => (await run(p, 'symbolic-ref', '--short', '-q', 'HEAD').catch(() => '')) === headRefName;

  if (!(headSha && existsSync(path) && await onBranch(path) && await run(path, 'rev-parse', 'HEAD').catch(() => '') === headSha)) {
    await gitExec(['fetch', 'origin', `+refs/heads/${headRefName}:refs/remotes/origin/${headRefName}`], { cwd: repoCwd });
    // Drops records of worktree dirs that were deleted, so they don't count as "checked out".
    await run(repoCwd, 'worktree', 'prune');
    const elsewhere = await checkedOutAt(repoCwd, headRefName);
    if (elsewhere && !samePath(elsewhere, path)) {
      path = elsewhere;
    } else if (!existsSync(path)) {
      await createWorktree(repoCwd, path, headRefName);
    } else if (!(await onBranch(path)) && await isClean(path)) {
      await run(path, 'checkout', headRefName);
    }
    if (await onBranch(path) && await isClean(path)) {
      // Fails (and is skipped) when the local branch has diverged; the status line shows it.
      await run(path, 'merge', '--ff-only', '@{upstream}').catch(() => undefined);
    }
  }
  touch(path);
  // Only in our own worktree: a checkout found elsewhere is the user's, set up however they like.
  const installError = samePath(path, prChatWorktreePath(pr)) ? await installJsDeps(path) : undefined;
  return {
    path,
    head: await run(path, 'rev-parse', 'HEAD'),
    status: (await run(path, 'status', '-sb')).split('\n')[0],
    ...(installError ? { installError } : {}),
  };
}

const LOCKFILES: Array<[string, string]> = [['pnpm-lock.yaml', 'pnpm install'], ['yarn.lock', 'yarn install'], ['package-lock.json', 'npm install --no-audit --no-fund']];
const INSTALL_MARKER = 'node_modules/.connor-review-installed';
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Worktrees don't share untracked node_modules, so tools such as `rails graphql:prepare` that
 * shell out to yarn fail in a fresh one. Installs when there is no install yet or the lockfile
 * changed since the last one. Returns an error message instead of throwing. */
async function installJsDeps(path: string): Promise<string | undefined> {
  const found = LOCKFILES.find(([lock]) => existsSync(resolvePath(path, lock)));
  if (!found) return undefined;
  const [lock, cmd] = found;
  const marker = resolvePath(path, INSTALL_MARKER);
  if (existsSync(marker) && statSync(marker).mtimeMs >= statSync(resolvePath(path, lock)).mtimeMs) return undefined;
  try {
    await loginShell(path, cmd, INSTALL_TIMEOUT_MS);
    mkdirSync(resolvePath(path, 'node_modules'), { recursive: true });
    writeFileSync(marker, '');
    return undefined;
  } catch (e) {
    return `\`${cmd}\` failed in this checkout: ${(e as Error).message.slice(-1500)}`;
  }
}

// A login + interactive shell so the user's tool managers (mise, nvm, volta) put the right
// yarn/node on PATH, the same way Fix CI runs its installs. Stdin is closed so nothing can prompt.
function loginShell(cwd: string, cmd: string, timeoutMs: number): Promise<void> {
  const env = {
    ...process.env,
    CI: '1',
    FORCE_COLOR: '0',
    MISE_TRUSTED_CONFIG_PATHS: [cwd, process.env.MISE_TRUSTED_CONFIG_PATHS].filter(Boolean).join(':'),
  };
  return new Promise((resolve, reject) => {
    const child = execFile(process.env.SHELL ?? '/bin/zsh', ['-ilc', cmd], { cwd, env, timeout: timeoutMs, maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${String(stderr).trim() || String(stdout).trim() || err.message}`));
      else resolve();
    });
    child.stdin?.end();
  });
}

async function createWorktree(repoCwd: string, path: string, branch: string): Promise<void> {
  const exists = await run(repoCwd, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`).then(() => true, () => false);
  if (exists) await run(repoCwd, 'worktree', 'add', path, branch);
  else await run(repoCwd, 'worktree', 'add', '--track', '-b', branch, path, `origin/${branch}`);
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolvePath(p); } };
  return real(a) === real(b);
}

async function isClean(path: string): Promise<boolean> {
  return (await run(path, 'status', '--porcelain')) === '';
}

/** The worktree that has `branch` checked out, if any. */
async function checkedOutAt(repoCwd: string, branch: string): Promise<string | null> {
  const out = await run(repoCwd, 'worktree', 'list', '--porcelain');
  let current: string | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}` && current) return resolvePath(current);
  }
  return null;
}

// Edits deep in the tree don't bump the dir's mtime, which the stale cleanup goes by.
function touch(path: string): void {
  const now = new Date();
  utimesSync(path, now, now);
}

/** Startup cleanup: removes chat worktree dirs untouched for a week. */
export function removeStalePrChatWorktrees(dir: string = tmpdir(), now = Date.now()): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(PREFIX)) continue;
    const full = resolvePath(dir, name);
    try {
      if (now - statSync(full).mtimeMs > STALE_MS) rmSync(full, { recursive: true, force: true });
    } catch (e) {
      console.warn(`[pr-chat] could not remove stale worktree ${name}:`, (e as Error).message);
    }
  }
}
