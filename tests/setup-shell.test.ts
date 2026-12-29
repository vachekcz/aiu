import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confirm, offerShellSetup } from '../scripts/setup-shell.ts';
import { SHELL_COMMAND_TIMEOUT_MS, SHELL_TEST_TIMEOUT_MS } from './helpers/shell.ts';
import { tempDir } from './helpers/tempDir.ts';

let home: string;

beforeEach(async () => {
  home = await tempDir();
});

function setup(env: NodeJS.ProcessEnv = {}) {
  return {
    env: { HOME: home, SHELL: '/bin/zsh', ...env },
    interactive: true,
    confirm: vi.fn(async (_question: string) => true),
    print: vi.fn(),
  };
}

describe('setup confirmation', () => {
  it.each([
    ['\n', false],
    ['n\n', false],
    ['yess\n', false],
    ['y\n', true],
    [' YES \n', true],
  ])('answers %j with %s', async (typed, expected) => {
    const input = new PassThrough();
    const answer = confirm('Enable? ', input, new PassThrough());
    input.write(typed);
    expect(await answer).toBe(expected);
  });

  it('declines when the input closes without an answer', async () => {
    const input = new PassThrough();
    const answer = confirm('Enable? ', input, new PassThrough());
    input.end();
    expect(await answer).toBe(false);
  });
});

describe('optional shell setup', () => {
  it('tells an unsupported shell how to enable switching and writes nothing', async () => {
    const options = setup({ SHELL: '/bin/fish' });
    await offerShellSetup(options);
    expect(options.print).toHaveBeenCalledWith(expect.stringContaining('eval "$(aiu shell)"'));
    expect(options.confirm).not.toHaveBeenCalled();
    expect(await readdir(home)).toEqual([]);
  });

  it('does not blame the shell when the startup directory is unusable', async () => {
    const options = setup({ ZDOTDIR: 'relative' });
    expect(await offerShellSetup(options)).toBe(false);
    expect(options.print).toHaveBeenCalledWith(expect.stringContaining('ZDOTDIR'));
    expect(options.confirm).not.toHaveBeenCalled();
  });

  it('never waits for redirected input', async () => {
    const options = setup();
    await offerShellSetup({ ...options, interactive: false });
    expect(options.print).toHaveBeenCalledWith(expect.stringContaining('interactive terminal'));
    expect(options.confirm).not.toHaveBeenCalled();
    expect(await readdir(home)).toEqual([]);
  });

  it('leaves a missing startup file absent when declined', async () => {
    const options = setup();
    options.confirm.mockResolvedValue(false);
    await offerShellSetup(options);
    expect(options.print).toHaveBeenCalledWith(expect.stringContaining(join(home, '.zshrc')));
    expect(options.confirm).toHaveBeenCalledWith(expect.stringContaining('[y/N]'));
    expect(await readdir(home)).toEqual([]);
  });

  it.each([['/bin/zsh', '.zshrc'], ['/bin/bash', '.bashrc']])('appends once and loads safely in %s', { timeout: SHELL_TEST_TIMEOUT_MS }, async (shell, name) => {
    const file = join(home, name);
    const options = setup({ SHELL: shell });
    await writeFile(file, 'existing=kept', { mode: 0o600 });
    await offerShellSetup(options);
    const first = await readFile(file, 'utf8');
    expect(first.startsWith('existing=kept\n')).toBe(true);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await offerShellSetup(options);
    expect(options.confirm).toHaveBeenCalledOnce();
    expect(await readFile(file, 'utf8')).toBe(first);

    // Restrict PATH to this fixture so the shell cannot use the installed aiu.
    const loadStartup = (prefix = '') => spawnSync(shell, ['-c', prefix + '. "$1"; echo "$existing ${loaded:-absent}"', shell, file], {
      env: { HOME: home, PATH: home }, encoding: 'utf8', timeout: SHELL_COMMAND_TIMEOUT_MS,
    });
    expect(loadStartup()).toMatchObject({ status: 0, stdout: 'kept absent\n', stderr: '' });
    expect(loadStartup('aiu() { :; }; ')).toMatchObject({ status: 0, stdout: 'kept absent\n', stderr: '' });
    const cache = shell === '/bin/bash' ? 'hash -p "$HOME/aiu" aiu' : 'hash aiu="$HOME/aiu"';
    expect(loadStartup(`${cache}; aiu() { :; }; `)).toMatchObject({ status: 0, stdout: 'kept absent\n', stderr: '' });
    await writeFile(join(home, 'aiu'), '#!/bin/sh\n[ "$1" = shell ] && echo loaded=yes\n', { mode: 0o700 });
    expect(loadStartup()).toMatchObject({ status: 0, stdout: 'kept yes\n', stderr: '' });
  });

  it('honours ZDOTDIR', async () => {
    const dir = join(home, 'custom zsh');
    await mkdir(dir);
    await offerShellSetup(setup({ ZDOTDIR: dir }));
    expect(await readFile(join(dir, '.zshrc'), 'utf8')).toContain('aiu shell');
    expect(await readdir(home)).toEqual(['custom zsh']);
  });

  it.each([
    'eval "$(aiu shell)"\n',
    '  eval "$(command aiu shell)"; # load profile switching\n',
  ])('recognises the original manual setup %j', async (original) => {
    const file = join(home, '.zshrc');
    await writeFile(file, original);
    const options = setup();
    await offerShellSetup(options);
    expect(options.confirm).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it.each([
    `alias aiu-init='eval "$(aiu shell)"'`,
    'export EDITOR=vim # eval "$(aiu shell)"',
  ])('still offers setup when the command is only mentioned in %j', async (line) => {
    const file = join(home, '.zshrc');
    await writeFile(file, line);
    const options = setup();
    await offerShellSetup(options);
    expect(options.confirm).toHaveBeenCalledOnce();
    expect(await readFile(file, 'utf8')).toContain(line + '\n# aiu account switching\n');
  });

  it('never writes through a symlinked startup file', async () => {
    const target = join(home, 'dotfiles');
    await writeFile(target, 'untouched');
    await symlink(target, join(home, '.zshrc'));
    expect(await offerShellSetup(setup())).toBe(false);
    expect(await readFile(target, 'utf8')).toBe('untouched');
  });

  it('preserves edits made while waiting for confirmation', async () => {
    const file = join(home, '.zshrc');
    await writeFile(file, '# eval "$(aiu shell)"\n');
    const options = setup();
    options.confirm.mockImplementation(async () => {
      await writeFile(file, 'changed');
      return true;
    });
    expect(await offerShellSetup(options)).toBe(false);
    expect(await readFile(file, 'utf8')).toBe('changed');
  });
});
