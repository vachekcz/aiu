import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline/promises';

const MANUAL_INIT = /^eval\s+("?)\$\(\s*(?:command\s+)?aiu\s+shell\s*\)\1\s*;?\s*(?:#.*)?$/;

interface SetupOptions {
  env: NodeJS.ProcessEnv;
  interactive: boolean;
  confirm: (question: string) => Promise<boolean>;
  print: (message: string) => void;
}

function startupFile(env: NodeJS.ProcessEnv): string | undefined {
  const shell = basename(env.SHELL ?? '');
  const dir = (shell === 'zsh' && env.ZDOTDIR) || env.HOME;
  if (!dir || !isAbsolute(dir) || /[\p{C}\p{Zl}\p{Zp}]/u.test(dir)) return;
  if (shell === 'zsh') return join(dir, '.zshrc');
  if (shell === 'bash') return join(dir, '.bashrc');
}

function enabled(contents: string, init: string): boolean {
  return contents.split('\n').some((line) => line.trim() === init || MANUAL_INIT.test(line.trim()));
}

// Read before asking. Open for writing only after consent and recheck the same file.
async function readStartupFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('Expected a regular shell startup file.');
    return { stat, contents: await file.readFile('utf8') };
  } finally {
    await file.close();
  }
}

export async function offerShellSetup({ env, interactive, confirm, print }: SetupOptions): Promise<boolean> {
  if (!interactive) {
    print('Run pnpm run setup:shell in an interactive terminal.');
    return true;
  }
  const path = startupFile(env);
  if (!path) {
    const supported = ['zsh', 'bash'].includes(basename(env.SHELL ?? ''));
    print(supported
      ? 'Could not determine the startup file. Check HOME and ZDOTDIR.'
      : 'Choose zsh or bash and run eval "$(aiu shell)" in your terminal.');
    return !supported;
  }

  // After uninstall, the function can remain and Bash can cache the old executable path.
  const bash = basename(path) === '.bashrc';
  const check = bash ? '[[ -x "$(type -P aiu)" ]]' : 'whence -p aiu >/dev/null 2>&1';
  const init = `if ${check}; then eval "$(command aiu shell)"; fi`;
  try {
    const before = await readStartupFile(path);
    if (before && enabled(before.contents, init)) {
      print(`aiu is already configured in ${path}.`);
      return true;
    }
    print(`To enable account switching, aiu can append this line to ${path}:\n  ${init}`);
    if (!await confirm('Enable aiu in future terminals? [y/N] ')) return true;

    const flags = constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const file = await open(path, before ? flags : flags | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const current = await file.stat();
      if (before && (current.ino !== before.stat.ino || current.dev !== before.stat.dev
        || current.size !== before.stat.size || current.mtimeMs !== before.stat.mtimeMs)) {
        print('The startup file changed. Run pnpm run setup:shell to try again.');
        return false;
      }
      await file.writeFile((before?.contents ? '\n' : '') + `# aiu account switching\n${init}\n`);
    } finally {
      await file.close();
    }
    print(`Added aiu to ${path}. Once aiu is on PATH, run eval "$(aiu shell)" in this terminal.`);
    if (bash) print('For Bash login shells, make sure your login file sources ~/.bashrc.');
    return true;
  } catch {
    // A read-only or symlinked dotfile must not crash setup or expose its contents.
    print(`Could not configure ${path}. Add eval "$(aiu shell)" manually to enable switching.`);
    return false;
  }
}

export async function confirm(
  question: string,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<boolean> {
  const rl = createInterface({ input, output });
  const cancel = new AbortController();
  rl.once('SIGINT', () => cancel.abort());
  rl.once('close', () => cancel.abort());
  try {
    const answer = await rl.question(question, { signal: cancel.signal });
    return /^(y|yes)$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

// pnpm hides the output of install scripts, so this runs only as an explicit step.
if (import.meta.main) {
  const succeeded = await offerShellSetup({
    env: process.env,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    confirm: (question) => confirm(question),
    print: console.log,
  });
  if (!succeeded) process.exitCode = 1;
}
