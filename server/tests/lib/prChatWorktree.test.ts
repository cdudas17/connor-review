import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensurePrChatWorktree, prChatWorktreePath, removeStalePrChatWorktrees } from '../../src/lib/prChatWorktree.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim();

let root: string;
let author: string;
let clone: string;
const PR = { owner: 'Acme', repo: 'Widgets', number: 900000 + Math.floor(Math.random() * 99999) };

function pushCommit(file: string, text: string): string {
  writeFileSync(join(author, file), text);
  git(author, 'add', '.');
  git(author, 'commit', '-qm', `edit ${file}`);
  git(author, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
  return git(author, 'rev-parse', 'HEAD');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pr-chat-wt-'));
  const remote = join(root, 'remote.git');
  author = join(root, 'author');
  clone = join(root, 'clone');
  git(root, 'init', '-q', '--bare', remote);
  git(root, 'clone', '-q', remote, author);
  writeFileSync(join(author, 'base.txt'), 'base');
  git(author, 'add', '.');
  git(author, 'commit', '-qm', 'base');
  git(author, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  pushCommit('a.txt', 'one');
  git(root, 'clone', '-q', '-b', 'main', remote, clone);
});

afterEach(() => {
  rmSync(prChatWorktreePath(PR), { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('ensurePrChatWorktree', () => {
  it('checks out the PR branch itself, tracking origin, and fast-forwards it when clean', async () => {
    const first = await ensurePrChatWorktree(clone, PR, 'feature');
    expect(first.path).toBe(prChatWorktreePath(PR));
    expect(git(first.path, 'symbolic-ref', '--short', 'HEAD')).toBe('feature');
    expect(git(first.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/feature');
    expect(first.status).toBe('## feature...origin/feature');

    const second = pushCommit('b.txt', 'two');
    expect((await ensurePrChatWorktree(clone, PR, 'feature', 'stale-sha')).head).toBe(second);
    expect((await ensurePrChatWorktree(clone, PR, 'feature', second)).head).toBe(second);
  });

  it('leaves local work alone and reports it in the status line', async () => {
    const { path } = await ensurePrChatWorktree(clone, PR, 'feature');
    writeFileSync(join(path, 'local.txt'), 'mine');
    git(path, 'add', '.');
    git(path, 'commit', '-qm', 'local');
    const pushed = pushCommit('c.txt', 'three');
    const after = await ensurePrChatWorktree(clone, PR, 'feature', pushed);
    expect(after.head).not.toBe(pushed);
    expect(after.status).toMatch(/\[ahead 1, behind 1\]/);
  });

  it('uses the existing checkout when the branch is already checked out elsewhere', async () => {
    git(clone, 'fetch', '-q', 'origin');
    git(clone, 'checkout', '-q', 'feature');
    const result = await ensurePrChatWorktree(clone, PR, 'feature');
    expect(realpathSync(result.path)).toBe(realpathSync(clone));
    expect(existsSync(prChatWorktreePath(PR))).toBe(false);
  });
});

describe('JS dependency install', () => {
  it('installs in a new chat worktree, skips when the lockfile is unchanged, and reports failures', async () => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const log = join(root, 'installs.log');
    writeFileSync(join(bin, 'yarn'), `#!/bin/sh\necho "$PWD" >> ${log}\n[ -f FAIL ] && { echo boom >&2; exit 1; }\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(author, 'yarn.lock'), 'lock v1');
    const head = pushCommit('package.json', '{}');
    const oldPath = process.env.PATH;
    const oldShell = process.env.SHELL;
    process.env.PATH = `${bin}:${oldPath}`;
    process.env.SHELL = '/bin/sh';
    try {
      const first = await ensurePrChatWorktree(clone, PR, 'feature', head);
      expect(first.installError).toBeUndefined();
      await ensurePrChatWorktree(clone, PR, 'feature', head);
      expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);

      writeFileSync(join(first.path, 'FAIL'), '');
      const later = new Date(Date.now() + 5000);
      utimesSync(join(first.path, 'yarn.lock'), later, later);
      expect((await ensurePrChatWorktree(clone, PR, 'feature', head)).installError).toMatch(/yarn install.*boom/s);
    } finally {
      process.env.PATH = oldPath;
      process.env.SHELL = oldShell;
    }
  });
});

describe('removeStalePrChatWorktrees', () => {
  it('removes chat worktree dirs idle for a week and keeps fresh or unrelated ones', () => {
    const dir = join(root, 'tmp');
    mkdirSync(dir);
    for (const name of ['connor-review-chat-old', 'connor-review-chat-new', 'other']) mkdirSync(join(dir, name));
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(join(dir, 'connor-review-chat-old'), old, old);
    utimesSync(join(dir, 'other'), old, old);
    removeStalePrChatWorktrees(dir);
    expect(existsSync(join(dir, 'connor-review-chat-old'))).toBe(false);
    expect(existsSync(join(dir, 'connor-review-chat-new'))).toBe(true);
    expect(existsSync(join(dir, 'other'))).toBe(true);
  });
});
