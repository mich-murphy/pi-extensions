import { describe, expect, test } from "vitest";
import type { ChecksRegistration } from "../checks";
import checks from "../index";

describe("extension factory", () => {
  test("registers the handlers and /checks", () => {
    const events: Array<string> = [];
    const commands: Array<string> = [];
    const pi: ChecksRegistration = {
      on: (name: string) => {
        events.push(name);
      },
      registerCommand: (name) => {
        commands.push(name);
      },
      exec: async () => {
        throw new Error("exec must not run");
      },
    };

    checks(pi);

    expect(events).toStrictEqual(["session_start", "tool_result", "input", "agent_before_settle"]);
    expect(commands).toStrictEqual(["checks"]);
  });
});
