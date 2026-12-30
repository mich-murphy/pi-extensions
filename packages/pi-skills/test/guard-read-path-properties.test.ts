import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createReadTool } from "@earendil-works/pi-coding-agent";
import { testAsync } from "@hegeldev/hegel";
import { arrays, booleans, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import type { ToggleValue } from "../resources.ts";
import { workspace, writeFile } from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import { MemoryStore, overrides } from "./support/store.ts";

const chunks = sampledFrom<readonly [string, string]>([
  [" ", " "],
  ["\u00a0", " "],
  ["\u2003", " "],
  ["\u202f", " "],
  ["\u3000", " "],
  ["it's", "it’s"],
  ["café", "cafe\u0301"],
  ["@", "@"],
  ["%20", "%20"],
  ["#", "#"],
  ["a", "a"],
  ["9 AM.d", "9\u202fAM.d"],
]);
const spellings = {
  relative: (cwd: string, path: string) => ({ input: path, disk: join(cwd, path) }),
  dotted: (cwd: string, path: string) => ({ input: `./${path}`, disk: join(cwd, path) }),
  absolute: (cwd: string, path: string) => ({ input: join(cwd, path), disk: join(cwd, path) }),
  url: (cwd: string, path: string) => ({
    input: pathToFileURL(join(cwd, path)).href,
    disk: join(cwd, path),
  }),
  atAbsolute: (cwd: string, path: string) => ({
    input: `@${join(cwd, path)}`,
    disk: join(cwd, `@${join(cwd, path)}`),
  }),
};

async function actualBytes(cwd: string, path: string) {
  try {
    const result = await createReadTool(cwd).execute("native-read", { path });
    expect(result.content).toHaveLength(1);
    const [block] = result.content;
    if (block?.type !== "text" || (block.text !== "as written" && block.text !== "lookalike")) {
      throw new Error(`Unexpected content from Pi read: ${JSON.stringify(result.content)}`);
    }
    return block.text;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return "missing";
    }
    throw error;
  }
}

function fixtureFile(path: string, text: string, present: boolean) {
  if (present) {
    writeFile(path, text);
  }
}

function expectedRefusal(choice: ToggleValue, disk: string) {
  return choice === "disabled"
    ? {
        block: true,
        reason: `/skills blocked access to ${disk}. Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.`,
      }
    : undefined;
}

describe("Path normalization combinations", () => {
  test("honors the choice for the actual Pi read across mixed spellings", async () => {
    await testAsync(
      async (tc) => {
        const pairs = tc.draw(arrays(chunks, { minSize: 1, maxSize: 5 }), "chunks");
        const format = tc.draw(
          sampledFrom(["relative", "dotted", "absolute", "url", "atAbsolute"] as const),
          "format",
        );
        const present = tc.draw(booleans(), "asWrittenExists");
        const lookalikePresent = tc.draw(booleans(), "lookalikeExists");
        const ownChoice = tc.draw(sampledFrom(["enabled", "disabled"] as const), "asWrittenChoice");
        const lookalikeChoice = tc.draw(
          sampledFrom(["enabled", "disabled"] as const),
          "lookalikeChoice",
        );
        using w = workspace();
        using hosts = fakeHosts();
        const typed = spellings[format](
          w.cwd,
          `specimen-${pairs.map(([part]) => part).join("-")}-a\u00a0bz/AGENTS.md`,
        );
        const lookalike = spellings[format](
          w.cwd,
          `specimen-${pairs.map(([, part]) => part).join("-")}-a bz/AGENTS.md`,
        );
        fixtureFile(typed.disk, "as written", present);
        fixtureFile(lookalike.disk, "lookalike", lookalikePresent);
        const host = hosts.create(w.cwd, {
          store: new MemoryStore(
            overrides([
              [typed.disk, ownChoice],
              [lookalike.disk, lookalikeChoice],
            ]),
          ),
        });
        host.start();
        const byBytes = {
          "as written": expectedRefusal(ownChoice, typed.disk),
          lookalike: expectedRefusal(lookalikeChoice, lookalike.disk),
          missing: expectedRefusal(ownChoice, typed.disk),
        };

        const bytes = await actualBytes(w.cwd, typed.input);
        await expect(host.read(typed.input)).resolves.toStrictEqual(byBytes[bytes]);
      },
      { testCases: 20 },
    );
  });
});
