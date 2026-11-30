import { delimiter } from 'node:path';

// mise's `activate` hook writes concrete install dirs (e.g. `.../mise/installs/ruby/latest/bin`)
// into PATH for whatever directory the launching terminal was in. Inherited by a process that
// works in another repo, they pin the wrong tool versions ahead of mise's shims.
const MISE_INSTALL_DIR_RE = /[\\/]mise[\\/]installs[\\/]/;

/** Environment for a process working in `cwd` (a repo checkout): tool versions resolve from
 * that checkout's own version files (`.ruby-version`, `mise.toml`, ...) through mise's shims,
 * and mise trusts the checkout's config even under $TMPDIR. Unchanged when mise isn't used. */
export function projectEnv(cwd: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const parts = (base.PATH ?? '').split(delimiter);
  if (!parts.some((p) => /[\\/]mise[\\/]shims$/.test(p))) return base;
  return {
    ...base,
    PATH: parts.filter((p) => !MISE_INSTALL_DIR_RE.test(p)).join(delimiter),
    MISE_TRUSTED_CONFIG_PATHS: [cwd, base.MISE_TRUSTED_CONFIG_PATHS].filter(Boolean).join(':'),
  };
}

// A terminal app's `claude` wrapper (cmux puts one first on PATH) is meant for interactive
// sessions: it injects its own hooks and session id, and its temp-file setup fails when
// several headless runs start at once ("mkstemp failed … File exists").
const TERMINAL_WRAPPER_DIR_RE = /[\\/]cmux\.app[\\/]/;

/** Environment for headless `claude` runs: the real CLI, not a terminal's wrapper, and the
 * checkout's tool versions when `cwd` is given (see `projectEnv`). */
export function claudeEnv(cwd?: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith('CMUX_')) env[k] = v;
  env.PATH = (base.PATH ?? '').split(delimiter).filter((p) => !TERMINAL_WRAPPER_DIR_RE.test(p)).join(delimiter);
  return cwd ? projectEnv(cwd, env) : env;
}
