import type { LoginIO } from '../../src/types.ts';

/** What is typed at a prompt. An Error cancels it; a function answers from what happened before. */
export type Answer = string | Error | (() => string);

export interface FakeLoginIO extends LoginIO {
  /** Answers still to be given. Tests may replace them before the login starts. */
  answers: Answer[];
  printed: string[];
  questions: string[];
  /** Whether each question hid its answer. */
  secret: boolean[];
  opened: string[];
  copied: string[];
}

/**
 * The terminal and browser of a login. It records everything and throws on a question the test did not
 * prepare an answer for, so an extra prompt fails the test instead of being answered quietly.
 */
export function fakeLoginIO(
  { answers = [], openUrl, signal }: { answers?: Answer[]; openUrl?: (url: string) => void; signal?: AbortSignal } = {},
): FakeLoginIO {
  const io: FakeLoginIO = {
    ...(signal ? { signal } : {}),
    answers,
    printed: [],
    questions: [],
    secret: [],
    opened: [],
    copied: [],
    print: (message) => void io.printed.push(message),
    prompt: async (question, options) => {
      io.questions.push(question);
      io.secret.push(options?.secret ?? false);
      const answer = io.answers.shift();
      if (answer === undefined) throw new Error(`Unexpected question: ${question}`);
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer() : answer;
    },
    openUrl: async (url) => {
      io.opened.push(url);
      openUrl?.(url);
    },
    copy: async (text) => {
      io.copied.push(text);
      return true;
    },
  };
  return io;
}
