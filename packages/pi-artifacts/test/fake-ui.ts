import type { CommandContext } from "../artifacts.ts";

export function fakeUi(
  answers: {
    readonly choose?: (title: string, options: ReadonlyArray<string>) => string | undefined;
    readonly confirm?: boolean;
  } = {},
) {
  const notices: Array<string> = [];
  const questions: Array<string> = [];
  const statuses: Array<string | undefined> = [];
  const ui: CommandContext["ui"] = {
    select: async (title, options) => {
      questions.push(title);

      return answers.choose?.(title, options);
    },
    confirm: async (title, message) => {
      questions.push(`${title} ${message}`);

      return answers.confirm ?? true;
    },
    notify: (message, type) => {
      notices.push(`${type ?? "info"}: ${message}`);
    },
    setStatus: (_key, text) => {
      statuses.push(text);
    },
  };

  return { ui, notices, questions, statuses };
}
