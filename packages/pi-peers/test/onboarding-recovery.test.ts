import { copyFile, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyLocal, hasResetTarget, resetLocal, setupPaths } from "../onboarding/backend.js";
import { doctorReport } from "../onboarding/doctor.js";
import { digest } from "../onboarding/files.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { RefusalError } from "../onboarding/refusal.js";
import { decodeManaged, parseJson } from "../onboarding/schema.js";
import { prepareSetup } from "../onboarding/setup.js";
import { nativeFixture, noPins } from "./onboarding-fixtures.js";

type State = {
  readonly paths: ReturnType<typeof setupPaths>;
  readonly program: string;
};

type Case = {
  readonly name: string;
  readonly disturb: (state: State) => Promise<void>;
  readonly route: string;
};

type RefusedCase = Case & { readonly refusal: string; readonly advice?: string };

const RESET_ADVICE =
  "A previous setup did not finish, or its files are damaged. Choose Reset in /peers, then Setup again.";
const REPAIR_ADVICE = "The installed gateway program needs repair. Choose Setup to repair it.";
const NEVER_FINISHED = "setup never finished, or its install record is missing";
const NO_PROGRAM = "the gateway program that setup installed is missing or was changed";
const NO_RECORDS = "setup's own records are missing or damaged";

async function write(path: string, content: string): Promise<void> {
  await writeFile(path, content, { mode: 0o600 });
}

async function leaveEditJournal({ paths }: State): Promise<void> {
  const saved = decodeManaged(parseJson(await readFile(paths.metadata)));
  await write(
    paths.journal,
    JSON.stringify({
      ...saved,
      phase: "reviewed-config-update",
      previousAdapterSha256: saved.adapterSha256,
      previousGatewaySha256: saved.gatewaySha256,
    }),
  );
}

async function leaveResetLedger(state: State, files: ReadonlyArray<string>): Promise<void> {
  const entries = await Promise.all(
    files.map(async (path) => ({
      path,
      backup: `${path}.disabled-fixture`,
      sha256: digest(await readFile(path)),
    })),
  );
  await write(join(state.paths.directory, "reset.json"), JSON.stringify(entries));
}

async function keepOnly({ paths }: State, kept: ReadonlyArray<string>): Promise<void> {
  const files = [paths.adapter, paths.gateway, paths.metadata, paths.installed];
  await Promise.all(files.flatMap((path) => (kept.includes(path) ? [] : [rm(path)])));
}

async function resetRefusal(agent: string): Promise<RefusalError> {
  try {
    await resetLocal(agent);
  } catch (error) {
    if (error instanceof RefusalError) {
      return error;
    }

    throw error;
  }

  throw new Error("Reset did not refuse");
}

const resettable: ReadonlyArray<Case> = [
  {
    name: "a finished edit that left its journal",
    disturb: leaveEditJournal,
    route: "Interrupted",
  },
  {
    name: "a reset that stopped before archiving a finished edit's journal",
    disturb: async (state) => {
      const { adapter, gateway, metadata, journal } = state.paths;
      await leaveEditJournal(state);
      await leaveResetLedger(state, [adapter, gateway, metadata, journal]);
    },
    route: "Interrupted",
  },
  {
    name: "a reset that stopped after archiving pi-peers.json",
    disturb: async (state) => {
      const { adapter, gateway, metadata } = state.paths;
      await leaveResetLedger(state, [adapter, gateway, metadata]);
      await rename(adapter, `${adapter}.disabled-fixture`);
    },
    route: "Interrupted",
  },
  {
    name: "a leftover prepared.json",
    disturb: async ({ paths }) => write(paths.prepared, "{}"),
    route: "Blocked",
  },
];

const refused: ReadonlyArray<RefusedCase> = [
  {
    name: "a missing gateway program",
    disturb: async ({ program }) => rm(program),
    route: "Repair needed",
    advice: REPAIR_ADVICE,
    refusal: NO_PROGRAM,
  },
  {
    name: "a missing gateway program and an unfinished edit",
    disturb: async (state) => {
      await leaveEditJournal(state);
      await rm(state.program);
    },
    route: "Interrupted",
    refusal: NO_PROGRAM,
  },
  {
    name: "a missing installed.json",
    disturb: async ({ paths }) => rm(paths.installed),
    route: "Blocked",
    refusal: NEVER_FINISHED,
  },
  {
    name: "a damaged installed.json",
    disturb: async ({ paths }) => write(paths.installed, "{"),
    route: "Blocked",
    refusal: "the record of the installed gateway program is damaged",
  },
  {
    name: "only repair.json",
    disturb: async (state) => {
      await keepOnly(state, []);
      await write(join(state.paths.directory, "repair.json"), "{}");
    },
    route: "Interrupted",
    refusal: NEVER_FINISHED,
  },
  {
    name: "only gateway.json",
    disturb: async (state) => keepOnly(state, [state.paths.gateway]),
    route: "Interrupted",
    refusal: NEVER_FINISHED,
  },
  {
    name: "gateway.json without setup's records",
    disturb: async (state) => keepOnly(state, [state.paths.gateway, state.paths.installed]),
    route: "Interrupted",
    refusal: NO_RECORDS,
  },
  {
    name: "an empty pending.json",
    disturb: async (state) => {
      await keepOnly(state, [state.paths.installed]);
      await write(state.paths.journal, "");
    },
    route: "Interrupted",
    refusal: NO_RECORDS,
  },
];

function broken(expected: string, advice: string) {
  return {
    route: expected,
    problem: { label: "Setup", value: advice, level: "warn" },
    offersFreshSetup: false,
    canReset: true,
  };
}

describe("every unfinished or damaged setup has a way out", () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let agent: string;
  let spare: string;
  beforeEach(async () => {
    fixture = await nativeFixture();
    vi.stubEnv("HOME", fixture.root);
    agent = join(fixture.root, "agent");
    spare = join(fixture.root, "spare-gateway");
    await copyFile(fixture.executable, spare);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });

  async function apply(program: string): Promise<void> {
    const plan = localPlan(defaultChoices("Recovery"), setupPaths(agent).socket);
    await applyLocal(agent, plan, { acquire: async () => program }, () => undefined);
  }

  async function route(): Promise<string> {
    const supplied = { backend: { acquire: async () => spare }, description: "TEST" };
    const shown = await prepareSetup(agent, vi.fn(), supplied, undefined, noPins);

    return shown.value;
  }

  async function observed() {
    const { rows } = await doctorReport(agent, { inMenu: true });

    return {
      route: await route(),
      problem: rows[0],
      offersFreshSetup: rows.some((row) => row.value.includes("to create it")),
      canReset: await hasResetTarget(agent),
    };
  }

  test("a working setup has no Setup problem", async () => {
    await apply(fixture.executable);
    const report = await doctorReport(agent, { inMenu: true });
    await expect(route()).resolves.toBe("Manage");
    expect(report.rows.map((row) => row.label)).not.toContain("Setup");
  });

  test.each(resettable)("Reset clears $name", async ({ disturb, route: expected }) => {
    await apply(fixture.executable);
    await disturb({ paths: setupPaths(agent), program: fixture.executable });

    await expect(observed()).resolves.toStrictEqual(broken(expected, RESET_ADVICE));
    await expect(apply(spare)).rejects.toThrow("already set up or a setup did not finish");

    await resetLocal(agent);
    await expect(route()).resolves.toBe("Set up");
    await apply(spare);
    await expect(route()).resolves.toBe("Manage");
  });

  test.each(refused)(
    "Reset refuses $name with a manual step that works",
    async ({ disturb, route: expected, refusal, advice = RESET_ADVICE }) => {
      await apply(fixture.executable);
      const paths = setupPaths(agent);
      await disturb({ paths, program: fixture.executable });

      await expect(observed()).resolves.toStrictEqual(broken(expected, advice));
      await expect(apply(spare)).rejects.toThrow("already set up or a setup did not finish");

      const { reason, fix } = await resetRefusal(agent);
      expect(reason).toBe(refusal);
      expect(fix).toContain(
        `move ${paths.directory} and, if it exists, ${paths.adapter} aside, then choose Setup`,
      );
      await rename(paths.directory, `${paths.directory}.aside`);
      await rm(paths.adapter, { force: true });

      await expect(route()).resolves.toBe("Set up");
      await apply(spare);
      await expect(route()).resolves.toBe("Manage");
    },
  );

  test("Reset keeps a pi-peers.json that setup has no record of", async () => {
    await apply(fixture.executable);
    const paths = setupPaths(agent);
    await keepOnly({ paths, program: fixture.executable }, [paths.adapter, paths.installed]);
    const saved = await readFile(paths.adapter);

    const { reason, fix } = await resetRefusal(agent);
    expect(reason).toBe("pi-peers.json was written by hand");
    expect(fix).toBe("Remove it by hand to turn peers off");
    await expect(readFile(paths.adapter)).resolves.toStrictEqual(saved);
  });
});
