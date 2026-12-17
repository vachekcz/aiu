import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { applyHome, quoteProfilePath, SHELL_INIT } from '../src/shell.ts';

describe('shell integration', () => {
  it.each(['/bin/zsh', '/bin/bash'])('applies only the approved variables in %s without evaluating paths', async (shell) => {
    const dir = await mkdtemp(join(tmpdir(), 'aiu-shell-'));
    const path = "/profile with spaces/'$(echo injected)";
    try {
      await writeFile(join(dir, 'aiu'), `#!/bin/sh
case "$2" in
  change)
    printf '%s\\n' "CLAUDE_CONFIG_DIR=$PROFILE_PATH" 'CODEX_HOME=' 'HOME=/wrong' >&3
    echo 'GROK_HOME=/wrong'
    ;;
  cancel) exit 0 ;;
  fail) exit 1 ;;
  restore) echo "CLAUDE_CONFIG_DIR=$AIU_BASE_CLAUDE_CONFIG_DIR" >&3 ;;
  *) echo "plain $1" ;;
esac
`, { mode: 0o700 });
      const output = execFileSync(shell, ['-c', `
        ${SHELL_INIT}
        aiu switch change
        aiu switch cancel
        aiu switch fail
        echo "$? $CLAUDE_CONFIG_DIR \${CODEX_HOME-unset} $GROK_HOME $HOME"
        aiu switch restore
        echo "$CLAUDE_CONFIG_DIR"
        aiu accounts
      `], {
        env: { PATH: dir, HOME: dir, PROFILE_PATH: path, CLAUDE_CONFIG_DIR: '/before', CODEX_HOME: '/old', GROK_HOME: '/grok' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(output).toBe(`GROK_HOME=/wrong\n1 ${path} unset /grok ${dir}\n/before\nplain accounts\n`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['/bin/zsh', '/bin/bash'])('switches on bare aiu only with terminal input and output in %s', async (shell) => {
    const dir = await mkdtemp(join(tmpdir(), 'aiu-shell-'));
    try {
      await writeFile(join(dir, 'aiu'), `#!/bin/sh
if [ "$AIU_SWITCH_SHELL" = 1 ]; then
  [ -t 0 ] && [ -t 1 ] || exit 2
  echo "CODEX_HOME=$AIU_BASE_CODEX_HOME/work" >&3
  echo picked
else
  echo "printed \${1-default}"
fi
`, { mode: 0o700 });
      // macOS script supplies a real pseudo-terminal. Stderr must not stand in for stdout.
      const output = execFileSync('/usr/bin/script', ['-q', '/dev/null', shell, '-c', `
        ${SHELL_INIT}
        aiu 2>/dev/null
        echo "$CODEX_HOME"
        aiu --print
        aiu -p
        aiu --json
        aiu | /bin/cat
        aiu </dev/null
        echo "$CODEX_HOME"
      `], {
        env: { PATH: dir, HOME: dir, CODEX_HOME: '/base' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 3000,
      });
      expect(output.replaceAll('\r', '')).toContain(
        'picked\n/base/work\nprinted --print\nprinted -p\nprinted --json\nprinted default\nprinted default\n/base/work\n',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(['/bin/zsh', '/bin/bash'])('scopes a Grok login to its quoted profile in %s', (shell) => {
    const home = "/team's folder/$(echo injected)";
    const output = execFileSync(shell, ['-c', `
      function grok { echo "$GROK_HOME"; }
      GROK_HOME=${quoteProfilePath(home)} grok login
      echo "$GROK_HOME"
    `], { encoding: 'utf8', env: { GROK_HOME: '/current' } });
    expect(output).toBe(`${home}\n/current\n`);
    expect(() => quoteProfilePath('/bad\npath')).toThrow('Invalid CLI profile path');
  });

  it('prints a safely quoted fallback for a plain process and rejects embedded newlines', () => {
    const out = vi.fn();
    vi.stubEnv('AIU_SWITCH_SHELL', undefined);
    try {
      expect(applyHome('claude', "/team's home", out)).toBe(false);
      expect(out).toHaveBeenCalledWith(expect.stringContaining("export CLAUDE_CONFIG_DIR='/team'\\''s home'"));
      expect(applyHome('chatgpt', undefined, out)).toBe(false);
      expect(out).toHaveBeenCalledWith(expect.stringContaining('unset CODEX_HOME'));
      expect(() => applyHome('grok', '/home\nCODEX_HOME=other', out)).toThrow('Invalid CLI profile path');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
