import { describe, expect, test } from "vitest";
import { signalFingerprint } from "../fingerprint.ts";
import { createAttribution } from "../owner.ts";
import { deriveGroups } from "../queue.ts";
import { signal } from "./events.ts";

const HOME = "/home/u";

describe("Pi core label", () => {
  test("labels a Pi session directory name read as an option", () => {
    const owners = createAttribution(
      {
        getAllTools: () => [
          { name: "bash", sourceInfo: { path: "builtin:bash", source: "builtin" } },
        ],
      },
      {
        packagesDir: "/repo/packages",
        ownPackages: ["pi-claude"],
        agentDir: `${HOME}/.pi/agent`,
        home: HOME,
      },
    );
    const tool = "bash";
    const error = "ls: unrecognized option '--home-u-dev-x--'";
    const found = {
      ...owners.forSignal(tool, error),
      pathExisted: true,
      fingerprint: signalFingerprint(tool, error),
      tool,
      error,
    };

    expect(
      deriveGroups([
        signal({ n: 1, session: "a", ...found }),
        signal({ n: 2, session: "b", ...found }),
        signal({ n: 3, session: "c", ...found }),
      ]),
    ).toMatchObject([{ owner: "unattributed", piCore: true }]);
  });
});
