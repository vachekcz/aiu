import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { offerShellSetup } from '../scripts/setup-shell.ts';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aiu-setup-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function setup(env: NodeJS.ProcessEnv = {}) {
  return {
    env: { HOME: home, SHELL: '/bin/zsh', npm_command: 'ci', npm_lifecycle_event: 'postinstall', ...env },
    interactive: true,
    confirm: vi.fn(async (_question: string) => true),
    print: vi.fn(),
  };
}

describe('optional shell setup', () => {
  it.each([
    { CI: 'true' },
    { AIU_SKIP_SHELL_SETUP: '1' },
    { SHELL: '/bin/fish' },
    { npm_command: 'link' },
  ])('skips the prompt and writes nothing for %j', async (env) => {
    const options = setup(env);
    await offerShellSetup(options);
    expect(options.confirm).not.toHaveBeenCalled();
    expect(await readdir(home)).toEqual([]);
  });

  it('never waits for redirected input', async () => {
    const options = setup();
    await offerShellSetup({ ...options, interactive: false });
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

  it.each([['/bin/zsh', '.zshrc'], ['/bin/bash', '.bashrc']])('appends once and loads safely in %s', async (shell, name) => {
    const file = join(home, name);
    const options = setup({ SHELL: shell, npm_command: 'install' });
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
      env: { HOME: home, PATH: home }, encoding: 'utf8', timeout: 3000,
    });
    expect(loadStartup()).toMatchObject({ status: 0, stdout: 'kept absent\n', stderr: '' });
    expect(loadStartup('aiu() { :; }; ')).toMatchObject({ status: 0, stdout: 'kept absent\n', stderr: '' });
    const cache = shell === '/bin/bash' ? 'hash -p "$HOME/aiu" aiu' : 'hash aiu="$HOME/aiu"';
    expect(loadStartup(`${cache}; aiu() { :; }; `)).toMatchObject({ status: 0, stdout: 'kept absent\n', stderr: '' });
    await writeFile(join(home, 'aiu'), '#!/bin/sh\n[ "$1" = shell ] && echo loaded=yes\n', { mode: 0o700 });
    expect(loadStartup()).toMatchObject({ status: 0, stdout: 'kept yes\n', stderr: '' });
  });

  it('honours ZDOTDIR when enabling integration after installation', async () => {
    const dir = join(home, 'custom zsh');
    await mkdir(dir);
    await offerShellSetup(setup({ ZDOTDIR: dir, npm_command: 'run-script', npm_lifecycle_event: 'setup:shell' }));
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
    await offerShellSetup(setup());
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
    await offerShellSetup(options);
    expect(await readFile(file, 'utf8')).toBe('changed');
  });
});
