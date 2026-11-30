import { describe, it, expect } from 'vitest';
import { projectEnv } from '../../src/lib/projectEnv.js';

describe('projectEnv', () => {
  it("drops mise's pinned install dirs so the shims pick the checkout's versions, and trusts the checkout", () => {
    const env = projectEnv('/tmp/wt', {
      PATH: '/h/.local/share/mise/installs/ruby/latest/bin:/usr/bin:/h/.local/share/mise/shims',
      MISE_TRUSTED_CONFIG_PATHS: '/h/code',
    });
    expect(env.PATH).toBe('/usr/bin:/h/.local/share/mise/shims');
    expect(env.MISE_TRUSTED_CONFIG_PATHS).toBe('/tmp/wt:/h/code');
  });

  it('leaves the environment alone without mise shims on PATH', () => {
    const base = { PATH: '/h/.local/share/mise/installs/ruby/latest/bin:/usr/bin' };
    expect(projectEnv('/tmp/wt', base)).toBe(base);
  });
});

describe('claudeEnv', () => {
  it("skips a terminal's claude wrapper and its session variables", async () => {
    const { claudeEnv } = await import('../../src/lib/projectEnv.js');
    const env = claudeEnv(undefined, {
      PATH: '/Applications/cmux.app/Contents/Resources/bin:/h/.local/bin:/usr/bin',
      CMUX_SURFACE_ID: 'abc', CMUX_SOCKET: '/tmp/s', HOME: '/h',
    });
    expect(env.PATH).toBe('/h/.local/bin:/usr/bin');
    expect(env).not.toHaveProperty('CMUX_SURFACE_ID');
    expect(env).not.toHaveProperty('CMUX_SOCKET');
    expect(env.HOME).toBe('/h');
  });
});
