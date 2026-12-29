import { homedir } from 'node:os';
import { join } from 'node:path';

export const configDir = (): string =>
  process.env.AI_USAGE_CONFIG_DIR || join(homedir(), '.config', 'ai-usage');
