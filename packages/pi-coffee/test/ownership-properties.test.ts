import { arrays, tuples, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { CaffeinateProcessError } from "../coffee-lifecycle";
import { runtime } from "./support/runtime";

const actions = [
  "start",
  "compact",
  "idle",
  "busy",
  "settle",
  "tick",
  "off",
  "on",
  "toggle",
  "late exit",
] as const;
type Action = (typeof actions)[number];

function actor() {
  const r = runtime();
  let enabled = true;
  let idle = false;
  let current: number | undefined;
  const stops: Array<number> = [];
  const notices: Array<Array<string>> = [];
  const release = () => {
    if (current === undefined) {
      return;
    }
    stops[current] = 1;
    current = undefined;
  };
  const acquire = () => {
    if (current !== undefined) {
      return;
    }
    current = stops.length;
    stops.push(0);
  };
  const beginWork = (event: "agent_start" | "session_before_compact") => {
    r.event(event);
    if (enabled) {
      acquire();
    }
  };
  const markIdle = (value: boolean) => {
    idle = value;
    r.idle(value);
  };
  const releaseWhenIdle = () => {
    if (idle) {
      release();
    }
  };
  const tickWatches = () => {
    for (const watch of r.activeWatches()) {
      watch.tick();
    }
    releaseWhenIdle();
  };
  const deliverRetiredExits = () => {
    for (const child of r.children) {
      if (child.stops > 0) {
        child.emit({ _tag: "exited", code: 1, signal: null });
      }
    }
  };
  const setPreference = (command: "" | "off" | "on") => {
    void r.command(command);
    enabled = command === "" ? !enabled : command === "on";
    notices.push([
      enabled ? "Coffee is on for this session." : "Coffee is off for this session.",
      "info",
    ]);
    if (!enabled) {
      release();
    } else if (!idle) {
      acquire();
    }
  };
  const transitions: Record<Action, () => void> = {
    start: () => {
      beginWork("agent_start");
    },
    compact: () => {
      beginWork("session_before_compact");
    },
    idle: () => {
      markIdle(true);
    },
    busy: () => {
      markIdle(false);
    },
    settle: () => {
      r.event("agent_settled");
      releaseWhenIdle();
    },
    tick: tickWatches,
    off: () => {
      setPreference("off");
    },
    on: () => {
      setPreference("on");
    },
    toggle: () => {
      setPreference("");
    },
    "late exit": deliverRetiredExits,
  };
  const apply = (action: Action) => {
    transitions[action]();
  };
  const check = () => {
    expect(r.children.map((c) => c.stops)).toStrictEqual(stops);
    expect(r.children.map((c) => c.args)).toStrictEqual(
      stops.map(() => ["-i", "-s", "-w", "9876"]),
    );
    expect(r.watches.map((w) => w.cancellations)).toStrictEqual(stops);
    expect(r.activeWatches().map((w) => r.watches.indexOf(w))).toStrictEqual(
      current === undefined ? [] : [current],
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
  test("interleaved sessions only retire their own current child and watch", () => {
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
          a.r.close();
        }
      }
      expect(actors.flatMap((a) => a.r.activeWatches())).toStrictEqual([]);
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
