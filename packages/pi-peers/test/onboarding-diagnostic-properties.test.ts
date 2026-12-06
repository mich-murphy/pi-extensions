import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { executableDigest, setupPaths } from "../onboarding/backend.js";
import { doctorReport } from "../onboarding/doctor.js";
import { digest } from "../onboarding/files.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";

const savedStates = ["outside setup", "changed program", "retired link"] as const;
const liveStates = ["unavailable", "up", "down"] as const;
const cases = 100;

type Program = {
  readonly path: string;
  readonly sha: string;
};

function drawDiagnostic(tc: TestCase) {
  const saved = tc.draw(sampledFrom(savedStates));
  const live = tc.draw(sampledFrom(liveStates));
  const serial = tc.draw(integers({ minValue: 1, maxValue: 65_535 }));
  const machineId = `peer-${String(serial)}`;
  tc.note(`saved: ${saved}; live: ${live}; saved peer: ${machineId}`);
  return { saved, live, machineId, address: `100.64.0.2:${String(serial)}` };
}

type Diagnostic = ReturnType<typeof drawDiagnostic>;

async function projectSetup(agent: string, input: Diagnostic, program: Program) {
  const paths = setupPaths(agent);
  const socketPath = join(agent, "unused.sock");
  const plan = localPlan(defaultChoices("laptop"), socketPath);
  const adapter = JSON.stringify(plan.adapter);
  const gateway = JSON.stringify({
    ...plan.gateway,
    remote: {
      machineId: input.machineId,
      endpoint: { mode: "connect", address: input.address },
      privateKey: join(paths.directory, "old-private-key"),
      peerPublicKey: "b".repeat(64),
    },
  });
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  await Promise.all([writeFile(paths.adapter, adapter), writeFile(paths.gateway, gateway)]);
  if (input.saved !== "outside setup") {
    await writeFile(
      paths.metadata,
      JSON.stringify({
        version: 1,
        executable: program.path,
        executableSha256: input.saved === "changed program" ? "a".repeat(64) : program.sha,
        adapterSha256: digest(adapter),
        gatewaySha256: digest(gateway),
        gatewayPath: paths.gateway,
        socketPath,
      }),
    );
  }
}

const expectation = {
  "outside setup": ["ok", "Not managed by setup", "you run the gateway yourself"],
  "changed program": ["warn", "Couldn't check", "The local connection is separate"],
  "retired link": [
    "error",
    "This link uses retired certificates or keys",
    "the gateway was not asked",
  ],
} as const;

async function diagnose(agent: string, input: Diagnostic) {
  const liveLinks =
    input.live === "unavailable" ? [] : [{ machineId: input.machineId, state: input.live }];
  const report = await doctorReport(agent, { liveLinks });
  const remote = report.rows.find(({ label }) => label === "Remote link");
  const technical = report.technical.join("\n");
  return {
    remote,
    gateway: report.rows.find(({ label }) => label === "Gateway"),
    technical,
    text: `${remote?.value ?? ""}\n${technical}`,
  };
}

const reach = [
  ...savedStates,
  ...liveStates,
  "unknown diagnosis with live up",
  "retired link with live down",
] as const;

function markDiagnostic(input: Diagnostic, hit: (label: (typeof reach)[number]) => void) {
  hit(input.saved);
  hit(input.live);
  if (input.saved === "changed program" && input.live === "up") {
    hit("unknown diagnosis with live up");
  }
  if (input.saved === "retired link" && input.live === "down") {
    hit("retired link with live down");
  }
}

async function withProfile(run: (agent: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "pd-"));
  vi.stubEnv("HOME", home);
  try {
    await run(join(await realpath(home), "agent"));
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

async function withProgram(run: (program: Program) => Promise<void>) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "pd-program-")));
  const path = join(directory, "pi-gateway");
  try {
    await writeFile(path, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await run({ path, sha: await executableDigest(path) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("Doctor remote diagnostic reports", () => {
  test(
    "an unavailable or retired diagnostic does not report saved peer data or local activation",
    async () => {
      await withProgram(async (program) => {
        await reachRun(propertySettings(cases), reach, async (tc, hit) => {
          const input = drawDiagnostic(tc);
          await withProfile(async (agent) => {
            await projectSetup(agent, input, program);
            const { remote, gateway, technical, text } = await diagnose(agent, input);
            const [level, message, detail] = expectation[input.saved];
            expect(remote?.level).toBe(level);
            expect(remote?.value).toContain(message);
            expect(gateway?.value).toContain("Not running");
            expect(technical).toContain(detail);
            const disclosed = [
              input.machineId,
              input.address,
              "old-private-key",
              "StableID",
            ].filter((fact) => text.includes(fact));
            expect(disclosed).toStrictEqual([]);
          });
          markDiagnostic(input, hit);
        });
      });
    },
    propertyTimeout(5000, cases),
  );
});
