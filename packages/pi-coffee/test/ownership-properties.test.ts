import { arrays, tuples, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { CaffeinateProcessError } from "../coffee-lifecycle";
import { runtime } from "./support/runtime";

const actions = [
  "start",
  "compact",
  "agent_end",
  "settle",
  "shutdown",
  "off",
  "on",
  "toggle",
  "exit",
  "late exit",
] as const;
type Action = (typeof actions)[number];
const lostWarning = [
  "Coffee: caffeinate stopped unexpectedly (exit code 1). Sleep is allowed until the next agent run.",
  "warning",
];

function actor() {
  const r = runtime({ delayedExit: true });
  const children: Array<{ live: boolean; stops: number }> = [];
  const notices: Array<Array<string>> = [];
  let enabled = true;
  let active = false;
  let lost = false;
  let closed = false;
  const exitNotice = { _tag: "exited", code: 1, signal: null } as const;
  const setPreference = (command: "" | "off" | "on") => {
    void r.command(command);
    enabled = command === "" ? !enabled : command === "on";
    notices.push([
      enabled ? "Coffee is on for this session." : "Coffee is off for this session.",
      "info",
    ]);
  };
  const transitions: Record<Action, () => void> = {
    start: () => {
      r.event("agent_start");
      active = !closed;
      lost = false;
    },
    compact: () => {
      r.event("session_before_compact");
    },
    agent_end: () => {
      r.event("agent_end");
    },
    settle: () => {
      r.event("agent_settled");
      active = false;
    },
    shutdown: () => {
      r.close();
      active = false;
      closed = true;
    },
    off: () => {
      setPreference("off");
    },
    on: () => {
      setPreference("on");
    },
    toggle: () => {
      setPreference("");
    },
    exit: () => {
      const index = children.findIndex((child) => child.live);
      const owned = children[index];
      if (owned === undefined) {
        return;
      }
      owned.live = false;
      if (owned.stops === 0) {
        lost = true;
        notices.push(lostWarning);
      }
      r.children[index]?.emit(exitNotice);
    },
    "late exit": () => {
      for (const [index, child] of children.entries()) {
        if (!child.live) {
          r.children[index]?.emit(exitNotice);
        }
      }
    },
  };
  const apply = (action: Action) => {
    transitions[action]();
    const owned = children.find((child) => child.live);
    if (active && enabled && !lost) {
      if (owned === undefined) {
        children.push({ live: true, stops: 0 });
      }
    } else if (owned !== undefined) {
      owned.stops = 1;
    }
  };
  const check = () => {
    expect(r.children.map(({ live, stops }) => ({ live, stops }))).toStrictEqual(children);
    expect(r.children.map((c) => c.args)).toStrictEqual(
      children.map(() => ["-i", "-s", "-w", "9876"]),
    );
    expect(r.notices).toStrictEqual(notices);
  };
  r.register();
  return { r, apply, check };
}

const approved = [
  "EAGAIN",
  "EACCES",
  "EPERM",
  "E2BIG",
  "ESRCH",
  "ENOMEM",
  "EMFILE",
  "ENFILE",
] as const;
function assertDiagnostic(
  operation: "start" | "stop",
  code: string,
  cause: Error,
  message: string,
) {
  const error = new CaffeinateProcessError(operation, code, cause);
  expect([error._tag, error.name, error.operation, error.code, error.message]).toStrictEqual([
    "CaffeinateProcessError",
    "CaffeinateProcessError",
    operation,
    code,
    message,
  ]);
  expect(error.cause).toBe(cause);
}

describe("Coffee ownership and safe diagnostics across inputs", () => {
  test("interleaved sessions own at most one live child each and hand it off only to active work", () => {
    assertHegel(propertySettings(48), (tc) => {
      const steps = tc.draw(
        arrays(tuples(sampledFrom([0, 1] as const), sampledFrom(actions)), {
          minSize: 5,
          maxSize: 35,
        }),
      );
      const actors = [actor(), actor()] as const;
      try {
        for (const [index, action] of steps) {
          actors[index].apply(action);
          for (const a of actors) {
            a.check();
          }
        }
      } finally {
        for (const a of actors) {
          a.apply("shutdown");
          a.apply("exit");
        }
      }
      for (const a of actors) {
        a.check();
      }
      expect(actors.flatMap((a) => a.r.children).filter((child) => child.live)).toStrictEqual([]);
    });
  });

  test.each(approved)("approved code %s appears in both diagnostics", (code) => {
    const cause = new Error("private\u001b[2J\npath");
    assertDiagnostic(
      "start",
      code,
      cause,
      `Could not start caffeinate (${code}). Sleep is allowed until the next agent run.`,
    );
    assertDiagnostic(
      "stop",
      code,
      cause,
      `Could not stop caffeinate (${code}). It may keep the Mac awake until Pi exits.`,
    );
  });

  test("only exact start ENOENT reports the executable missing", () => {
    const cause = new Error("private location");
    assertDiagnostic(
      "start",
      "ENOENT",
      cause,
      "/usr/bin/caffeinate was not found, so sleep prevention is unavailable.",
    );
    assertDiagnostic(
      "stop",
      "ENOENT",
      cause,
      "Could not stop caffeinate (system error). It may keep the Mac awake until Pi exits.",
    );
  });

  test.each(["", "ENOENT\n", "secret\u001b[2J"])(
    "unsafe code %j is retained only in the structured error",
    (code) => {
      const cause = new Error("private\u001b[2J\npath");
      assertDiagnostic(
        "start",
        code,
        cause,
        "Could not start caffeinate (system error). Sleep is allowed until the next agent run.",
      );
      assertDiagnostic(
        "stop",
        code,
        cause,
        "Could not stop caffeinate (system error). It may keep the Mac awake until Pi exits.",
      );
    },
  );

  test("arbitrary private cause and terminal text never changes either user diagnostic", () => {
    assertHegel(propertySettings(48), (tc) => {
      const payload = tc.draw(text({ maxSize: 40 }));
      const code = `\u001b[2J${payload}\n`;
      const cause = new Error(`private: ${payload}\n\u001b[2J`);
      assertDiagnostic(
        "start",
        code,
        cause,
        "Could not start caffeinate (system error). Sleep is allowed until the next agent run.",
      );
      assertDiagnostic(
        "stop",
        code,
        cause,
        "Could not stop caffeinate (system error). It may keep the Mac awake until Pi exits.",
      );
    });
  });
});
