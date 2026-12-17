import { PassThrough } from 'node:stream';
import type { ReadStream, WriteStream } from 'node:tty';
import { stripVTControlCharacters } from 'node:util';

/** Drive the real picker without touching the user's terminal. */
export function terminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(raw: boolean) {
      this.isRaw = raw;
      return this;
    },
  });
  const output = Object.assign(new PassThrough(), { isTTY: true, rows: 24, columns: 160 });
  // Node 26 can return one write at a time from read(). A frame spans several writes.
  const readOutput = (): string => output.read(output.readableLength)?.toString() ?? '';
  return {
    streams: { input: input as unknown as ReadStream, output: output as unknown as WriteStream },
    input,
    output,
    readOutput,
    screen: () => stripVTControlCharacters(readOutput()),
  };
}
