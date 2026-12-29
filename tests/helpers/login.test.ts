import { describe, expect, it } from 'vitest';
import { fakeLoginIO } from './login.ts';

describe('fakeLoginIO', () => {
  it('gives the answers in order and records what the login did', async () => {
    const io = fakeLoginIO({ answers: ['work', () => `code for ${io.opened[0]}`] });
    io.print('Sign in');
    await io.openUrl('https://example.com/login');
    expect(await io.prompt('Label: ')).toBe('work');
    expect(await io.prompt('Code: ', { secret: true })).toBe('code for https://example.com/login');
    expect(io).toMatchObject({
      printed: ['Sign in'], opened: ['https://example.com/login'], questions: ['Label: ', 'Code: '], secret: [false, true],
    });
  });

  it('fails on a question without an answer instead of answering it', async () => {
    await expect(fakeLoginIO().prompt('Label: ')).rejects.toThrow('Unexpected question: Label: ');
  });

  it('rejects a prompt with a prepared error', async () => {
    await expect(fakeLoginIO({ answers: [new Error('cancelled')] }).prompt('Label: ')).rejects.toThrow('cancelled');
  });

  it('passes on the signal and what opening the browser does', async () => {
    const controller = new AbortController();
    const io = fakeLoginIO({ signal: controller.signal, openUrl: () => controller.abort() });
    await io.openUrl('https://example.com/login');
    expect(io.signal?.aborted).toBe(true);
  });
});
