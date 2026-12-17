import { describe, expect, it } from 'vitest';
import { runPrototype } from '../scripts/prototype.ts';
import { terminal } from './helpers/terminal.ts';

describe('overview prototype', () => {
  it('keeps three framed sections and tool versions visible after resizing to 80×24', async () => {
    const tty = terminal();
    const running = runPrototype(tty.streams);
    const wide = tty.screen();
    tty.output.columns = 80;
    tty.output.emit('resize');
    const compact = tty.screen();
    tty.input.write('q');
    await running;

    for (const [screen, columns] of [[wide, 160], [compact, 80]] as const) {
      const lines = screen.split(/\r?\n/);
      expect(lines.length).toBeLessThanOrEqual(24);
      expect(lines.every((line) => line.length < columns)).toBe(true);
      expect(lines.filter((line) => line.includes('╭'))).toEqual([
        expect.stringContaining('Use now'), expect.stringContaining('Accounts'), expect.stringContaining('Tools'),
      ]);
      expect(lines.filter((line) => line.includes('╰'))).toHaveLength(3);
      const start = lines.findIndex((line) => line.includes('Use now'));
      expect(lines.slice(start + 1, start + 4)).toEqual([
        expect.stringMatching(/★ Claude +Switch to +me@example\.com +22% left · Resets in 22h 18m/),
        expect.stringMatching(/✗ ChatGPT +Week full +pro@example\.com +Back in 1d 0h/),
        expect.stringMatching(/★ Grok +Keep using +me@example\.com +78% left · Resets in 4d 2h/),
      ]);
      expect(screen).toMatch(/claude.*2\.1\.330/);
      expect(screen).toMatch(/codex.*0\.171\.0/);
      expect(screen).toMatch(/grok.*1\.0\.89/);
    }
  });

  it('ignores hidden actions until the terminal is large enough again', async () => {
    const tty = terminal();
    tty.output.columns = 44;
    const running = runPrototype(tty.streams);
    const prompt = tty.screen();
    tty.input.write('\r');
    tty.output.columns = 110;
    tty.output.emit('resize');
    const restored = tty.screen();
    tty.input.write('r');
    const preview = tty.screen();
    tty.input.write('q');
    await running;

    expect(prompt).toContain('Enlarge');
    expect(restored).toMatch(/✓.*team@example\.com/);
    expect(restored).toContain('5h used');
    expect(preview).toContain('would reauthorize claude/me@example.com');
  });

  it('prints one plain frame without taking over redirected output', async () => {
    const tty = terminal();
    tty.output.isTTY = false;
    await runPrototype(tty.streams);
    const frame = tty.readOutput();
    expect(frame).not.toContain('\x1b');
    expect(frame.match(/Use now/g)).toHaveLength(1);
    expect(tty.input.isRaw).toBe(false);
  });

  it('moves the cursor independently of the active profile and simulates switching on Enter', async () => {
    const tty = terminal();
    const running = runPrototype(tty.streams);
    const initial = tty.screen();
    tty.input.write('\r');
    const switched = tty.screen();
    tty.input.write('\x1b[B');
    const moved = tty.screen();
    tty.input.write('q');
    await running;

    expect(initial).toMatch(/❯.*★.*me@example\.com/);
    expect(initial).toMatch(/✓.*team@example\.com/);
    expect(switched).toMatch(/❯.*✓.*me@example\.com/);
    expect(switched).toMatch(/★ Claude +Keep using +me@example\.com/);
    expect(switched).not.toMatch(/✓.*team@example\.com/);
    expect(moved).toMatch(/❯.*team@example\.com/);
    expect(moved).toMatch(/Claude.*✓.*me@example\.com/);
    expect(tty.input.isRaw).toBe(false);
    expect(tty.output.listenerCount('resize')).toBe(0);
  });
});
