import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, fromRegex, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertyTimeout } from "../../../test-support/hegel-settings.js";
import { setupPaths } from "../onboarding/backend.js";
import { requestManagedRestart } from "../onboarding/managed.js";
import { decodeGateway, parseJson } from "../onboarding/schema.js";
import { nativePropertySettings } from "./native-property-settings.js";
import { connected, extensionHost } from "./onboarding-extension-fixture.js";
import { nativeFixture, nativeUntil } from "./onboarding-fixtures.js";

const nativeEdits = ["same", "scope", "rename", "maximum"] as const;

function nativeInputs(tc: TestCase) {
  const machine = fromRegex("[a-z][a-z0-9-]{0,31}");
  const original = tc.draw(machine);
  const suffix = tc.draw(machine);
  const edit = tc.draw(sampledFrom(nativeEdits));
  const changed = edit === "maximum" ? suffix.padEnd(32, "z") : suffix;
  const leading = original.startsWith("a") ? "b" : "a";
  const different = changed === original ? `${leading}${changed.slice(1)}` : changed;
  const saved = edit === "same" || edit === "scope" ? original : different;
  const otherSession = tc.draw(booleans());
  const activate = tc.draw(integers({ minValue: 1, maxValue: 2 }));
  tc.note(JSON.stringify({ original, saved, edit, otherSession, activate }));

  return { original, saved, edit, otherSession, activate };
}

type NativeWalk = {
  original: string;
  saved: string;
  edit: (typeof nativeEdits)[number];
  sends: Array<{ expected: string; path: string }>;
  results: Array<Array<string>>;
  reopened: string;
  gatewayPath: string;
};

async function activateTimes(
  host: ReturnType<typeof extensionHost>,
  count: number,
): Promise<Array<Array<string>>> {
  if (count === 0) {
    return [];
  }
  const outcome = await host.command("setup", ["Activate saved configuration", "APPLY"]);

  return [outcome, ...(await activateTimes(host, count - 1))];
}

async function nativeSetupWalk(input: ReturnType<typeof nativeInputs>): Promise<NativeWalk> {
  const fixture = await nativeFixture();
  const agent = join(fixture.root, "agent");
  vi.stubEnv("HOME", fixture.root);
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  const paths = setupPaths(agent);
  const sends: NativeWalk["sends"] = [];
  const description = "Generated real gateway fixture";
  const backend = { acquire: async () => fixture.executable };
  const host = extensionHost({
    backend,
    description,
    restart: async (record, locked) => {
      const config = decodeGateway(parseJson(await readFile(record.gatewayPath)));
      sends.push({ expected: config.machineId, path: record.gatewayPath });

      return requestManagedRestart(record, locked);
    },
  });
  const other = extensionHost({ backend, description });

  try {
    await host.command("setup", [`Machine=${input.original}`, "APPLY"]);
    await connected(host);
    if (input.otherSession) {
      await other.event("session_start");
      await connected(other);
    }
    const apply = await host.command("setup", [
      `Machine=${input.saved}`,
      "Label=Reviewed",
      ...(input.edit === "scope" ? ["Scope=reviewed-scope"] : []),
      "APPLY",
    ]);
    const activations = await activateTimes(host, input.activate);
    await Promise.all([host.event("session_shutdown"), other.event("session_shutdown")]);
    await nativeUntil(async () => !existsSync(paths.socket));
    await host.event("session_start");
    const reopened = await connected(host);

    return {
      ...input,
      sends,
      results: [apply, ...activations],
      reopened: reopened.machineId,
      gatewayPath: paths.gateway,
    };
  } finally {
    await Promise.all([host.event("session_shutdown"), other.event("session_shutdown")]);
    await nativeUntil(async () => !existsSync(paths.socket));
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  }
}

function assertNativeBinding(walk: NativeWalk): void {
  const expected =
    walk.edit === "scope" ? [{ expected: walk.original, path: walk.gatewayPath }] : [];
  expect(walk.sends).toStrictEqual(expected);
}

function assertNativeOutcome(walk: NativeWalk): void {
  const [applied, ...activated] = walk.results.map((messages) => messages.join("\n"));
  if (walk.saved === walk.original) {
    expect(applied).toContain(`Settings changed — connected as ${walk.saved}`);
    for (const outcome of activated) {
      expect(outcome).toContain("Saved configuration activated");
    }
  } else {
    for (const result of [applied, ...activated]) {
      expect(result).toContain(
        `Running machine ID: ${walk.original}; saved machine ID: ${walk.saved}`,
      );
      expect(result).toContain("Close all Pi sessions using this socket");
      expect(result).toContain("reopen Pi");
      expect(result).not.toContain("did not confirm the restart");
    }
  }
}

function assertNativeReopen(walk: NativeWalk): void {
  expect(walk.reopened).toBe(walk.saved);
}

const nativeProperties = [
  [
    "native Apply restarts once for a same-name scope change, not for a label change or rename",
    assertNativeBinding,
  ],
  ["native Apply and Activate finish with actionable rename outcomes", assertNativeOutcome],
  ["native close and reopen converges to the generated saved machine", assertNativeReopen],
] as const;

const nativeTraces = new Map<string, NativeWalk>();

async function nativeTrace(input: ReturnType<typeof nativeInputs>): Promise<NativeWalk> {
  const key = JSON.stringify(input);
  const trace = nativeTraces.get(key) ?? (await nativeSetupWalk(input));
  nativeTraces.set(key, trace);

  return trace;
}

describe("native managed setup properties", () => {
  test.each(nativeProperties)(
    "%s",
    { timeout: propertyTimeout(190_000, 18) },
    async (_name, check) => {
      const reached = await reachRun(nativePropertySettings(10), nativeEdits, async (tc, hit) => {
        const input = nativeInputs(tc);
        check(await nativeTrace(input));
        hit(input.edit);
      });
      expect(reached.size).toBe(nativeEdits.length);
    },
  );
});
