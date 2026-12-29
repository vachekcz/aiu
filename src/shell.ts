import { writeSync } from 'node:fs';
import type { ProviderId } from './types.ts';

export const HOME_VARIABLE = {
  claude: 'CLAUDE_CONFIG_DIR',
  chatgpt: 'CODEX_HOME',
  grok: 'GROK_HOME',
} as const;

// Only the parent shell can change its environment. Preserve stdout on fd 4 while capturing
// verified directories from fd 3 as data, never as commands to evaluate.
export const SHELL_INIT = `_aiu_claude_base=\${_aiu_claude_base-\${CLAUDE_CONFIG_DIR-}}
_aiu_codex_base=\${_aiu_codex_base-\${CODEX_HOME-}}
_aiu_grok_base=\${_aiu_grok_base-\${GROK_HOME-}}
function aiu {
  if [[ \${1-} != switch && ( $# -ne 0 || ! -t 0 || ! -t 1 ) ]]; then
    AIU_BASE_GROK_HOME="$_aiu_grok_base" command aiu "$@"
    return $?
  fi
  local changes line result=0
  {
    changes=$(AIU_SWITCH_SHELL=1 AIU_BASE_CLAUDE_CONFIG_DIR="$_aiu_claude_base" \\
      AIU_BASE_CODEX_HOME="$_aiu_codex_base" AIU_BASE_GROK_HOME="$_aiu_grok_base" \\
      command aiu "$@" 3>&1 1>&4 4>&-) || result=$?
  } 4>&1
  while IFS= read -r line; do
    case "$line" in
      CLAUDE_CONFIG_DIR=) unset CLAUDE_CONFIG_DIR ;;
      CODEX_HOME=) unset CODEX_HOME ;;
      GROK_HOME=) unset GROK_HOME ;;
      CLAUDE_CONFIG_DIR=*|CODEX_HOME=*|GROK_HOME=*) export "$line" ;;
    esac
  done <<< "$changes"
  return "$result"
}`;

function validateProfilePath(home: string): void {
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(home)) throw new Error('Invalid CLI profile path');
}

export const quoteShell = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

export function quoteProfilePath(home: string): string {
  validateProfilePath(home);
  return quoteShell(home);
}

export function applyHome(provider: ProviderId, home: string | undefined, out: (text: string) => void): boolean {
  const name = HOME_VARIABLE[provider];
  if (process.env.AIU_SWITCH_SHELL === '1') {
    if (home) validateProfilePath(home);
    writeSync(3, `${name}=${home ?? ''}\n`);
    return true;
  }
  const action = home ? `export ${name}=${quoteProfilePath(home)}` : `unset ${name}`;
  out(`To apply in this terminal, run:\n  ${action}\nFor one-step switching next time, run: eval "$(aiu shell)"`);
  return false;
}
