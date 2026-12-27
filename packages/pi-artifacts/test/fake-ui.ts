import type { ToolContext } from "../artifacts.ts";

export function fakeUi(
  answers: {
    readonly choose?: (title: string, options: ReadonlyArray<string>) => string | undefined;
    readonly confirm?: (title: string) => boolean;
  } = {},
) {
  const notices: Array<string> = [];
  const questions: Array<string> = [];
  const ui: ToolContext["ui"] = {
    select: async (title, options) => answers.choose?.(title, options),
    confirm: async (title, message) => {
      questions.push(`${title}\n${message}`);

      return answers.confirm?.(title) ?? true;
    },
    notify: (message, type) => {
      notices.push(`${type ?? "info"}: ${message}`);
    },
  };

  return { ui, notices, questions };
}
