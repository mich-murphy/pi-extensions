import { readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { installFakeClaude } from "./fake-claude-cli";
import { resultMessage, textDelta } from "./fixtures";
import { isNetworkJailAvailable, sandboxedOutput } from "./offline-sdk-launcher";

const inherited = {
  ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
  ANTHROPIC_API_KEY: "dummy-api-key",
  ANTHROPIC_AUTH_TOKEN: "dummy-auth-token",
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_USE_VERTEX: "1",
  CLAUDE_CODE_USE_FOUNDRY: "1",
};
const names = Object.keys(inherited);
const event = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("environment"),
    present: z.record(z.string(), z.boolean()),
    marker: z.boolean(),
  }),
  z.strictObject({ type: z.enum(["user", "exit"]) }),
]);
const expectedEnvironment = {
  type: "environment",
  present: Object.fromEntries(names.map((name) => [name, false])),
  marker: true,
};

async function observeSpawn(phase: "usage" | "generate") {
  const fake = installFakeClaude({
    version: "2.1.317",
    usage: { subscription_type: "max", rate_limits_available: false, rate_limits: null },
    turn: [textDelta("spawn-fixture-ok"), resultMessage()],
    observeEnvironment: names,
  });
  try {
    await sandboxedOutput(
      process.execPath,
      [
        resolve("node_modules/jiti/lib/jiti-cli.mjs"),
        resolve(import.meta.dirname, "subscription-spawn-fixture.ts"),
      ],
      {
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        PI_CLAUDE_PATH: fake.path,
        PI_SPAWN_FIXTURE_PHASE: phase,
        PI_SPAWN_FIXTURE_MARKER: "synthetic-marker",
        ...inherited,
      },
      8000,
    );
    const events = readFileSync(join(fake.directory, "observed.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => event.parse(JSON.parse(line)));
    return {
      events,
      control: fake.controlRequests().map(({ subtype }) => subtype),
      args: fake.spawnedWith(),
    };
  } finally {
    rmSync(fake.directory, { recursive: true, force: true });
  }
}

describe.skipIf(!isNetworkJailAvailable())(
  "SDK child isolation (requires macOS sandbox-exec or Linux bwrap)",
  () => {
    test.for(["generate", "usage"] as const)(
      "%s does not pass inherited alternate endpoints or credentials",
      { timeout: 9500 },
      async (phase) => {
        const { events, args } = await observeSpawn(phase);
        expect(args).toHaveLength(1);
        expect(events[0]).toStrictEqual(expectedEnvironment);
      },
    );

    test(
      "usage sends only idle control requests and closes the nonpersistent child",
      { timeout: 9500 },
      async () => {
        const { events, control, args } = await observeSpawn("usage");
        expect(control).toStrictEqual(["initialize", "get_usage"]);
        expect(args).toStrictEqual([expect.arrayContaining(["--no-session-persistence"])]);
        expect(events.slice(1)).toStrictEqual([{ type: "exit" }]);
      },
    );
  },
);
