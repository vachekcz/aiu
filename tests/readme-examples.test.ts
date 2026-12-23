import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXAMPLES, EXAMPLES_DIR, renderExample, toSvg } from '../scripts/readme-examples.ts';

describe('README examples', () => {
  it('draws the frame independently of the font and highlights only the selected cells, including spaces', () => {
    const svg = toSvg('╭────╮\n│\x1b[48;2;29;59;67m\x1b[1mOK\x1b[22;39m  \x1b[0m│\n╰────╯');
    expect(svg).not.toMatch(/[╭─╮│╰╯]/);
    expect(svg).toContain('<path ');
    expect(svg).toContain('<rect x="23.8" y="32" width="31.2" height="19" fill="#1d3b43"/>');
  });

  it.each(EXAMPLES.map((example) => [example.file, example] as const))('docs/examples/%s matches the current output (run pnpm run docs:examples)', async (file, example) => {
    expect(await renderExample(example)).toBe(readFileSync(join(EXAMPLES_DIR, file), 'utf8'));
  });
});
