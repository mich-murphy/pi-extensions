import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { errnoCode } from "../../../shared/errno.js";
import { loadConfiguration } from "../../adapter/config.js";
import { applyLocal, hasResetTarget, resetLocal, setupPaths } from "../../onboarding/backend.js";
import { doctorReport } from "../../onboarding/doctor.js";
import { defaultChoices, localPlan, savedChoices } from "../../onboarding/plan.js";
import { RefusalError } from "../../onboarding/refusal.js";
import { decodeGateway, parseJson } from "../../onboarding/schema.js";
import { prepareSetup, resetOutcome } from "../../onboarding/setup.js";
import { gatewayStub, sandbox, seedManaged, wirePeer } from "./support.js";

const interrupted =
  "A previous setup or reset did not finish. Choose Reset in /peers, then Setup again.";
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const nothing = () => undefined;

async function install(customSocket = false) {
  const box = await sandbox();
  const stub = await gatewayStub(box);
  const plan = localPlan(
    defaultChoices("laptop"),
    customSocket ? join(box.root, "s") : setupPaths(box.agentDir).socket,
  );
  const owned = await seedManaged(box, stub.executable, { plan });
  const { paths } = owned;
  const pairing = join(paths.directory, "pairing.json");
  const reset = join(paths.directory, "reset.json");
  const repair = join(paths.directory, "repair.json");
  const acquire = vi.fn<() => Promise<string>>(async () => stub.executable);
  const activate = vi.fn<() => Promise<void>>(async () => undefined);
  const backend = { acquire };
  const route = async () => {
    const result = await prepareSetup(
      box.agentDir,
      activate,
      { backend, description: "stand-in" },
      undefined,
      { catalog: { native: null, nix: null } },
    );
    return result.value;
  };
  const apply = async () => applyLocal(box.agentDir, plan, backend, nothing);
  return { box, stub, ...owned, pairing, reset, repair, acquire, activate, route, apply };
}

async function entries(paths: ReadonlyArray<string>) {
  return Promise.all(
    paths.map(async (path) => {
      const stat = await lstat(path).catch((error: unknown) => {
        if (errnoCode(error) !== "ENOENT") {
          throw error;
        }
        return undefined;
      });
      return stat === undefined ? undefined : [stat.mode, await readFile(path)];
    }),
  );
}

const useReset = "Choose Reset in /peers, then Setup again.";
const moveAndReset =
  "Undo each change, or move those files aside and choose Reset in /peers, then Setup again.";

type Damage = "newline" | "syntax" | "missing" | "link" | "new" | "oversized" | "empty object";
type Projection = "adapter" | "gateway" | "pairing";
type Change = readonly [Projection, Damage];
const damageCases: Array<[string, ReadonlyArray<Change>]> = [
  ["adapter newline", [["adapter", "newline"]]],
  ["adapter invalid JSON", [["adapter", "syntax"]]],
  ["gateway newline", [["gateway", "newline"]]],
  ["new pairing", [["pairing", "new"]]],
  ["oversized pairing", [["pairing", "oversized"]]],
  ["missing gateway", [["gateway", "missing"]]],
  ["missing adapter", [["adapter", "missing"]]],
  [
    "two edits",
    [
      ["adapter", "newline"],
      ["gateway", "newline"],
    ],
  ],
  [
    "missing adapter and edited gateway",
    [
      ["adapter", "missing"],
      ["gateway", "newline"],
    ],
  ],
  [
    "changed adapter, linked gateway and new pairing",
    [
      ["adapter", "empty object"],
      ["gateway", "link"],
      ["pairing", "new"],
    ],
  ],
];

type Installed = Awaited<ReturnType<typeof install>>;
type Paths = Installed["paths"];

async function damageProjections(
  paths: Paths,
  pairing: string,
  root: string,
  changes: ReadonlyArray<Change>,
) {
  const pathsByName = { ...paths, pairing };
  const target = join(root, "link-target");
  await writeFile(target, "private-link-target");
  await Promise.all(
    changes.map(async ([name, change]) => {
      const path = pathsByName[name];
      if (change === "missing" || change === "link") {
        await rm(path);
        if (change === "link") {
          await symlink(target, path);
        }
      } else if (change === "newline" || change === "syntax") {
        await writeFile(path, change === "newline" ? "\n" : "x", { flag: "a" });
      } else {
        await writeFile(path, change === "oversized" ? " ".repeat(32_769) : "{}");
      }
    }),
  );
  const missing = changes.flatMap(([name, change]) =>
    change === "missing" ? [pathsByName[name]] : [],
  );
  const changed = changes.flatMap(([name, change]) =>
    change === "missing" ? [] : [pathsByName[name]],
  );
  return {
    target,
    changed,
    state: missing.includes(paths.adapter) ? "Interrupted" : "Blocked",
    detail: [
      ...(missing.length > 0 ? [`Missing: ${missing.join(", ")}.`] : []),
      ...(changed.length > 0
        ? [`Changed since setup, or unreadable: ${changed.join(", ")}.`, moveAndReset]
        : [useReset]),
    ].join(" "),
  };
}

async function invalidAdapterRecord(
  paths: Paths,
  setup: Installed["setup"],
  invalid: string,
  tracked: boolean,
) {
  if (tracked) {
    await writeFile(paths.metadata, JSON.stringify({ ...setup, adapterSha256: sha(invalid) }));
    return {
      detail: `This version refuses settings that Setup wrote. ${useReset}`,
      moveAside: nothing,
      getPreservedPath: (saved: string) => saved,
    };
  }
  const aside = `${paths.adapter}.aside`;
  return {
    detail: `Changed since setup, or unreadable: ${paths.adapter}. ${moveAndReset}`,
    moveAside: async () => rename(paths.adapter, aside),
    getPreservedPath: () => aside,
  };
}

async function ledger(paths: ReadonlyArray<string>) {
  return Promise.all(
    paths.map(async (path) => ({
      path,
      backup: `${path}.disabled-${"a".repeat(24)}`,
      sha256: sha(await readFile(path)),
    })),
  );
}

async function interruptSetup({ paths, setup, reset }: Installed, phase: string) {
  const owned = [paths.adapter, paths.gateway, paths.metadata];
  const key = join(paths.directory, "private.key");
  await writeFile(key, "private-key-content");
  if (phase === "prepared") {
    await rm(paths.adapter);
    await writeFile(paths.prepared, "{}");
    owned.push(paths.prepared);
  }
  if (phase.includes("edit")) {
    const previousAdapterSha256 = setup.adapterSha256;
    const original = await readFile(paths.adapter, "utf8");
    const edited = original.replace('"label": "laptop"', '"label": "Edited"');
    const adapterSha256 = sha(edited);
    await writeFile(paths.adapter, edited);
    await writeFile(paths.metadata, JSON.stringify({ ...setup, adapterSha256 }));
    await writeFile(
      paths.journal,
      JSON.stringify({
        adapterSha256,
        previousAdapterSha256,
        gatewaySha256: setup.gatewaySha256,
        previousGatewaySha256: setup.gatewaySha256,
      }),
    );
    owned.push(paths.journal);
  }
  const reviewed = await ledger(
    owned.filter((path) => phase !== "prepared" || path !== paths.adapter),
  );
  if (phase.startsWith("reset")) {
    await writeFile(reset, JSON.stringify(reviewed));
    if (phase === "reset after adapter archive") {
      const adapter = reviewed.find(({ path }) => path === paths.adapter);
      assert(adapter);
      await rename(paths.adapter, adapter.backup);
    }
  }
  return {
    tracked: [...owned, reset, key, paths.installed],
    key,
    archives: phase.startsWith("reset") ? reviewed : [],
  };
}

async function invalidateLedger(paths: Paths, adapterBackup: string, phase: string) {
  const original = await readFile(paths.adapter);
  if (phase === "both source and backup") {
    await writeFile(adapterBackup, original);
    return {
      detail: "Nothing was turned off. Try again.",
      disposeCalls: 0,
      restore: async () => rename(adapterBackup, `${adapterBackup}.aside`),
    };
  }
  if (phase === "wrong backup after archive") {
    await rename(paths.adapter, adapterBackup);
    await writeFile(adapterBackup, "different bytes");
    return {
      detail: "Choose Reset again to finish.",
      disposeCalls: 1,
      restore: async () => writeFile(adapterBackup, original),
    };
  }
  await writeFile(paths.adapter, "\n", { flag: "a" });
  return {
    detail: "Nothing was turned off. Try again.",
    disposeCalls: 0,
    restore: async () => writeFile(paths.adapter, original),
  };
}

async function damageProgram({ paths, stub, setup }: Installed, damage: string) {
  if (damage === "missing") {
    await rm(stub.executable);
  } else {
    await writeFile(stub.executable, "\n", { flag: "a" });
  }
  if (damage === "changed during edit") {
    await writeFile(
      paths.journal,
      JSON.stringify({
        adapterSha256: setup.adapterSha256,
        gatewaySha256: setup.gatewaySha256,
      }),
    );
  }
  return damage === "changed during edit"
    ? { state: "Interrupted", detail: interrupted }
    : {
        state: "Repair needed",
        detail: "The installed gateway program needs repair. Choose Setup to repair it.",
      };
}

function manualAdvice(paths: ReadonlyArray<string>) {
  return `read any messages that you need, close every Pi session that uses this setup, move ${paths.join(", ")} aside if they exist, then reopen Pi and choose Setup in /peers`;
}

async function damageInstallRecord({ paths, repair }: Installed, kind: string) {
  if (kind.startsWith("orphan") || kind === "only broken installed") {
    await Promise.all(
      [paths.adapter, paths.metadata, ...(kind === "orphan gateway" ? [] : [paths.gateway])].map(
        async (path) => rm(path),
      ),
    );
  }
  if (kind.includes("broken")) {
    await writeFile(paths.installed, "{");
  } else {
    await rm(paths.installed);
  }
  if (kind === "orphan repair") {
    await writeFile(repair, "{}");
  }
  const reason = kind.includes("broken")
    ? "the record of the installed gateway program is damaged"
    : "setup never finished, or its install record is missing";
  const target = kind !== "only broken installed";
  const state = kind.startsWith("orphan") ? "Interrupted" : "Blocked";
  const details: Record<string, string> = {
    "missing installed": `Setup files are missing or were edited by hand. ${useReset}`,
    "broken installed": `Setup's files are damaged. ${useReset}`,
    "only broken installed": `The record of the installed gateway program is damaged. To start again, ${manualAdvice([paths.directory, paths.adapter])}.`,
  };
  return { reason, target, state, detail: details[kind] ?? interrupted };
}

async function routeIfResetTarget(owned: Installed): Promise<string> {
  return (await hasResetTarget(owned.box.agentDir)) ? owned.route() : "No Reset target";
}

const expectedRoute = (target: boolean, state: string) => (target ? state : "No Reset target");

type OwnershipDamage = {
  readonly remove: ReadonlyArray<keyof Paths>;
  readonly change?: (installed: Installed) => Promise<void>;
};

const removeProjections = ["metadata", "adapter", "gateway"] as const;
const oversizedRecord = " ".repeat(32_769);
const ownershipDamage = {
  "orphan gateway": { remove: ["metadata", "adapter"] },
  "empty pending": {
    remove: removeProjections,
    change: async ({ paths }) => writeFile(paths.journal, ""),
  },
  "empty metadata": {
    remove: [],
    change: async ({ paths }) => writeFile(paths.metadata, "{}"),
  },
  "oversized pending": {
    remove: removeProjections,
    change: async ({ paths }) => writeFile(paths.journal, oversizedRecord),
  },
  "oversized reset": {
    remove: removeProjections,
    change: async ({ reset }) => writeFile(reset, oversizedRecord),
  },
  "linked pending": {
    remove: removeProjections,
    change: async ({ paths, stub }) => symlink(stub.executable, paths.journal),
  },
  "handwritten adapter": { remove: ["metadata", "gateway"] },
  "unfinished repair": {
    remove: [],
    change: async ({ repair }) => writeFile(repair, "{}"),
  },
  "edited gateway": {
    remove: [],
    change: async ({ paths }) => writeFile(paths.gateway, "\n", { flag: "a" }),
  },
} satisfies Record<string, OwnershipDamage>;

type OwnershipCase = keyof typeof ownershipDamage;

async function damageOwnership(installed: Installed, kind: OwnershipCase) {
  const { remove, change }: OwnershipDamage = ownershipDamage[kind];
  await Promise.all(remove.map(async (name) => rm(installed.paths[name])));
  await change?.(installed);
}

function expectedOwnershipRefusal(
  { paths, reset }: Installed,
  kind: OwnershipCase,
  problem: string,
) {
  const reason =
    problem === "pending" || problem === "reset"
      ? `${problem === "pending" ? paths.journal : reset} can't be read, or is not a normal file`
      : problem;
  const aside = manualAdvice([paths.directory, paths.adapter]);
  const fixes: Partial<Record<OwnershipCase, string>> = {
    "handwritten adapter": "Remove it by hand to turn peers off",
    "edited gateway": "Undo the edit, then try again",
    "unfinished repair": `Choose Setup to finish the repair first. If Setup can't, ${aside}`,
  };
  return { reason, fix: fixes[kind] ?? `To start again, ${aside}` };
}

async function addLegacyState(agentDir: string, paths: Paths, blocked: boolean) {
  const legacyDir = join(agentDir, "comms");
  const legacyConfig = join(agentDir, "session-communication.json");
  await writeFile(legacyConfig, await readFile(paths.adapter));
  if (blocked) {
    await rename(paths.directory, legacyDir);
    await rm(paths.adapter);
    await writeFile(paths.directory, "blocking entry");
  } else {
    await mkdir(legacyDir);
    await rm(paths.installed);
  }
  return { legacyDir, legacyConfig };
}

async function readStartOver(
  agentDir: string,
  report: Awaited<ReturnType<typeof doctorReport>>,
  blocked: boolean,
): Promise<string | undefined> {
  if (blocked) {
    return report.rows[0]?.value;
  }
  try {
    await resetLocal(agentDir);
  } catch (error) {
    assert(error instanceof RefusalError);
    return error.fix;
  }
  return undefined;
}

function expectedStartOver(paths: Paths, blocked: boolean, advice: string) {
  return blocked
    ? `Setup can't read ${paths.directory}. Check that it is a folder that you own and can open. If that doesn't help, ${advice}.`
    : `To start again, ${advice}`;
}

function otherGatewayCalls(stub: Installed["stub"], allowed: ReadonlyArray<string>) {
  return stub.calls().filter(([arg]) => !allowed.includes(arg ?? ""));
}

async function moveIfPresent(path: string): Promise<void> {
  try {
    await rename(path, `${path}.aside`);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

describe("Recovery", () => {
  test.each(damageCases)(
    "names all damaged setup files and recovers by Reset: %s",
    async (_name, changes) => {
      const { box, stub, paths, pairing, apply, acquire, route, setup, reset, activate } =
        await install();
      const { target, changed, detail, state } = await damageProjections(
        paths,
        pairing,
        box.root,
        changes,
      );
      const tracked = [
        paths.adapter,
        paths.gateway,
        pairing,
        target,
        paths.metadata,
        paths.installed,
        reset,
      ];
      const before = await entries(tracked);
      const report = await doctorReport(box.agentDir);
      expect(report.ok).toBe(false);
      expect(report.rows[0]).toStrictEqual({
        label: "Setup files",
        level: "error",
        value: detail,
      });
      await expect(route()).resolves.toBe(state);
      await expect(apply()).rejects.toThrow(
        /already set up|did not finish|ELOOP|not a normal|too large/u,
      );
      await expect(entries(tracked)).resolves.toStrictEqual(before);
      expect(acquire).not.toHaveBeenCalled();
      expect(activate).not.toHaveBeenCalled();
      expect(otherGatewayCalls(stub, ["--version", "--diagnose"])).toStrictEqual([]);
      await Promise.all(changed.map(async (path) => rename(path, `${path}.aside`)));
      await resetLocal(box.agentDir);
      await expect(hasResetTarget(box.agentDir)).resolves.toBe(false);
      await expect(route()).resolves.toBe("Set up");
      await expect(apply()).resolves.toMatchObject({
        executable: stub.executable,
        socketPath: setup.socketPath,
      });
      expect(acquire).not.toHaveBeenCalled();
      await expect(route()).resolves.toBe("Manage");
      await expect(readFile(target, "utf8")).resolves.toBe("private-link-target");
    },
  );

  test.each([true, false])(
    "invalid owned Machine settings advise Reset before the schema error (tracked: %s)",
    async (tracked) => {
      const { box, paths, setup, route, stub } = await install();
      const initial = await doctorReport(box.agentDir);
      expect(initial.rows[0]?.label).toBe("Config file");
      expect(initial.rows.some(({ label }) => label.startsWith("Setup"))).toBe(false);
      const fixedBytes = await readFile(paths.adapter, "utf8");
      await writeFile(paths.adapter, fixedBytes);
      const identical = await doctorReport(box.agentDir);
      expect(identical.rows[0]?.label).toBe("Config file");
      const invalid = fixedBytes.replace('"laptop"', '"Laptop"');
      await writeFile(paths.adapter, invalid);
      const witness = await invalidAdapterRecord(paths, setup, invalid, tracked);
      const before = await entries([paths.adapter, paths.metadata, paths.gateway]);
      const report = await doctorReport(box.agentDir);
      expect(report.rows.slice(0, 2)).toStrictEqual([
        {
          label: "Setup files",
          level: "error",
          value: witness.detail,
        },
        {
          label: "Config file",
          level: "error",
          value: `${paths.adapter} has invalid settings: machineId.`,
        },
      ]);
      expect(JSON.stringify(report)).not.toContain("Laptop");
      await expect(route()).resolves.toBe("Blocked");
      await expect(entries([paths.adapter, paths.metadata, paths.gateway])).resolves.toStrictEqual(
        before,
      );
      await witness.moveAside();
      const saved = await resetLocal(box.agentDir);
      await expect(readFile(witness.getPreservedPath(saved), "utf8")).resolves.toBe(invalid);
      await expect(hasResetTarget(box.agentDir)).resolves.toBe(false);
      expect(stub.calls().every(([arg]) => arg !== "--managed")).toBe(true);
    },
  );

  test.each(["pending.json", "prepared.json", "repair.json", "reset.json"])(
    "unfinished %s takes precedence over finished-setting digests",
    async (name) => {
      const { box, paths } = await install();
      const marker = join(paths.directory, name);
      await writeFile(marker, "{}");
      await writeFile(paths.gateway, "\n", { flag: "a" });
      const before = await entries([paths.adapter, paths.gateway, marker]);
      const report = await doctorReport(box.agentDir);
      expect(report.rows[0]).toMatchObject({ label: "Setup", level: "warn" });
      expect(report.rows.some(({ label }) => label === "Setup files")).toBe(false);
      await expect(entries([paths.adapter, paths.gateway, marker])).resolves.toStrictEqual(before);
    },
  );

  test.each([
    "prepared",
    "finished edit",
    "reset before archive",
    "reset after adapter archive",
    "reset with finished edit",
  ])("routes %s to Interrupted and resumes Reset without losing keys or cache", async (phase) => {
    const installed = await install();
    const { box, paths, route, apply, acquire, activate, stub } = installed;
    const { tracked, key, archives } = await interruptSetup(installed, phase);
    const before = await entries(tracked);
    const report = await doctorReport(box.agentDir);
    expect(report.rows[0]).toStrictEqual({
      label: "Setup",
      level: "warn",
      value: interrupted,
    });
    await expect(route()).resolves.toBe("Interrupted");
    await expect(hasResetTarget(box.agentDir)).resolves.toBe(true);
    await expect(apply()).rejects.toThrow(
      /already set up|did not finish|ELOOP|not a normal|too large/u,
    );
    await expect(entries(tracked)).resolves.toStrictEqual(before);
    expect(acquire).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(otherGatewayCalls(stub, ["--version", "--diagnose"])).toStrictEqual([]);
    await resetLocal(box.agentDir);
    await expect(hasResetTarget(box.agentDir)).resolves.toBe(false);
    await Promise.all(
      archives.map(async ({ backup, sha256 }) => {
        expect(sha(await readFile(backup))).toBe(sha256);
      }),
    );
    await expect(entries([key, paths.installed])).resolves.toStrictEqual(before.slice(-2));
    await expect(route()).resolves.toBe("Set up");
    await apply();
    await expect(route()).resolves.toBe("Manage");
    expect(acquire).not.toHaveBeenCalled();
  });

  test.each(["changed source", "both source and backup", "wrong backup after archive"])(
    "Reset does not move any remaining file with a %s",
    async (phase) => {
      const { box, paths, reset } = await install();
      const adapterBackup = `${paths.adapter}.disabled-${"a".repeat(24)}`;
      const reviewed = await ledger([paths.adapter, paths.gateway, paths.metadata]);
      await writeFile(reset, JSON.stringify(reviewed));
      const { detail, disposeCalls, restore } = await invalidateLedger(paths, adapterBackup, phase);
      const tracked = [paths.adapter, adapterBackup, paths.gateway, paths.metadata, reset];
      const before = await entries(tracked);
      const dispose = vi.fn<() => Promise<void>>(async () => undefined);
      const result = await resetOutcome(box.agentDir, dispose);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).toContain(detail);
      expect(dispose).toHaveBeenCalledTimes(disposeCalls);
      await expect(entries(tracked)).resolves.toStrictEqual(before);
      await restore();
      await expect(resetOutcome(box.agentDir, dispose)).resolves.toMatchObject({ ok: true });
      await expect(hasResetTarget(box.agentDir)).resolves.toBe(false);
    },
  );

  test("an empty reset ledger cannot turn off an adapter that is still present", async () => {
    const { box, paths, reset, route } = await install();
    await writeFile(reset, "[]");
    const tracked = [paths.adapter, paths.gateway, paths.metadata, paths.installed, reset];
    const before = await entries(tracked);
    await expect(route()).resolves.toBe("Interrupted");
    await expect(resetLocal(box.agentDir)).rejects.toMatchObject({
      reason: "the record of an earlier reset is damaged",
      fix: `Move ${reset} aside, then try again`,
    });
    await expect(entries(tracked)).resolves.toStrictEqual(before);
    await rename(reset, `${reset}.aside`);
    await resetLocal(box.agentDir);
    await expect(hasResetTarget(box.agentDir)).resolves.toBe(false);
  });

  test.each(["missing", "changed", "changed during edit"])(
    "Reset never executes a %s installed program",
    async (damage) => {
      const installed = await install();
      const { box, paths, stub, route } = installed;
      const { state, detail } = await damageProgram(installed, damage);
      await expect(route()).resolves.toBe(state);
      const report = await doctorReport(box.agentDir, { inMenu: true });
      expect(report.rows[0]).toStrictEqual({ label: "Setup", level: "warn", value: detail });
      await expect(resetLocal(box.agentDir)).rejects.toMatchObject({
        reason: "the gateway program that setup installed is missing or was changed",
        fix: `Choose Setup to repair it. If Setup can't, ${manualAdvice([paths.directory, paths.adapter])}`,
      });
      expect(stub.calls()).toStrictEqual([]);
      await expect(lstat(paths.lock)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  test.each([
    "missing installed",
    "broken installed",
    "only broken installed",
    "orphan gateway",
    "orphan repair",
  ])("distinguishes recovery for %s", async (kind) => {
    const installed = await install();
    const { box, stub } = installed;
    const { reason, target, detail, state } = await damageInstallRecord(installed, kind);
    const report = await doctorReport(box.agentDir);
    expect(report.rows[0]).toStrictEqual({ label: "Setup", level: "warn", value: detail });
    await expect(hasResetTarget(box.agentDir)).resolves.toBe(target);
    await expect(routeIfResetTarget(installed)).resolves.toBe(expectedRoute(target, state));
    const calls = stub.calls();
    await expect(resetLocal(box.agentDir)).rejects.toMatchObject({ reason });
    expect(stub.calls()).toStrictEqual(calls);
  });

  test.each([
    ["orphan gateway", "Interrupted", "setup's own records are missing or damaged"],
    ["empty pending", "Interrupted", "setup's own records are missing or damaged"],
    ["empty metadata", "Blocked", "setup's own records are missing or damaged"],
    ["oversized pending", "Interrupted", "pending"],
    ["oversized reset", "Interrupted", "reset"],
    ["linked pending", "Interrupted", "pending"],
    ["handwritten adapter", "Managed outside setup", "pi-peers.json was written by hand"],
    ["unfinished repair", "Blocked", "a gateway repair is unfinished"],
    ["edited gateway", "Blocked", "gateway.json was edited by hand"],
  ] as const)(
    "Reset preserves every entry on preflight refusal: %s",
    async (kind, state, problem) => {
      const installed = await install();
      const { box, paths, stub, reset, repair, route } = installed;
      await damageOwnership(installed, kind);
      const { reason, fix } = expectedOwnershipRefusal(installed, kind, problem);
      const tracked = [
        paths.adapter,
        paths.gateway,
        paths.metadata,
        paths.journal,
        repair,
        reset,
        paths.installed,
        stub.executable,
      ];
      const before = await entries(tracked);
      const names = await readdir(paths.directory);
      await expect(route()).resolves.toBe(state);
      await expect(resetLocal(box.agentDir)).rejects.toMatchObject({ reason, fix });
      await expect(entries(tracked)).resolves.toStrictEqual(before);
      const remaining = await readdir(paths.directory);
      expect(remaining.filter((name) => name !== "apply.lock").toSorted()).toStrictEqual(
        names.toSorted(),
      );
      expect(stub.calls()).toContainEqual(["--setup-lock", paths.lock]);
      expect(otherGatewayCalls(stub, ["--version", "--setup-lock"])).toStrictEqual([]);
    },
  );

  test("undoing a tracked gateway edit makes Reset safe again", async () => {
    const { box, paths } = await install();
    const original = await readFile(paths.gateway);
    await writeFile(paths.gateway, "\n", { flag: "a" });
    await expect(resetLocal(box.agentDir)).rejects.toMatchObject({
      reason: "gateway.json was edited by hand",
      fix: "Undo the edit, then try again",
    });
    await writeFile(paths.gateway, original);
    await resetLocal(box.agentDir);
    await expect(hasResetTarget(box.agentDir)).resolves.toBe(false);
  });

  test.each([false, true])(
    "manual start-over moves both generations aside (blocked state directory: %s)",
    async (blocked) => {
      const { box, paths, apply, route } = await install();
      const { legacyDir, legacyConfig } = await addLegacyState(box.agentDir, paths, blocked);
      const targets = [paths.directory, paths.adapter, legacyDir, legacyConfig];
      const before = await entries([paths.adapter, legacyConfig]);
      const report = await doctorReport(box.agentDir);
      expect(report.rows[0]).toMatchObject({ label: "Setup", level: "warn" });
      await expect(readStartOver(box.agentDir, report, blocked)).resolves.toBe(
        expectedStartOver(paths, blocked, manualAdvice(targets)),
      );
      const warning = report.technical.find((line) => line.startsWith("Warning: legacy state"));
      expect(warning).toContain(legacyDir);
      expect(warning).toContain(legacyConfig);
      await expect(entries([paths.adapter, legacyConfig])).resolves.toStrictEqual(before);
      await Promise.all(targets.map(async (path) => moveIfPresent(path)));
      const fresh = await doctorReport(box.agentDir);
      const config = fresh.rows[0];
      expect(config).toMatchObject({ label: "Config file", level: "warn" });
      expect(config?.value).toContain(paths.adapter);
      await expect(loadConfiguration(box.agentDir)).resolves.toBeUndefined();
      await expect(route()).resolves.toBe("Set up");
      await apply();
      await expect(route()).resolves.toBe("Manage");
    },
  );

  test("Doctor diagnoses missing HOME without running the helper or advising Reset", async () => {
    const { box, paths, stub, route } = await install();
    box.setEnv("HOME", join(box.root, "not-there"));
    const report = await doctorReport(box.agentDir);
    expect(report.rows[0]).toStrictEqual({
      label: "Setup",
      level: "warn",
      value:
        "Your home folder can't be found. Check that HOME names a folder that you can open, then reopen Pi.",
    });
    expect(report.rows[0]?.value).not.toMatch(/Reset|aside/u);
    await expect(route()).resolves.toBe("Blocked");
    await expect(resetLocal(box.agentDir)).rejects.toMatchObject({
      reason: "your home folder can't be found",
      fix: "Check that HOME names a folder that you can open, then reopen Pi",
    });
    expect(stub.calls()).toStrictEqual([]);
    await expect(lstat(paths.lock)).rejects.toMatchObject({ code: "ENOENT" });
    box.setEnv("HOME", box.home);
    await expect(route()).resolves.toBe("Manage");
  });

  test("Doctor ignores a blocked default socket directory when management uses a custom socket", async () => {
    const { box, setup } = await install(true);
    await mkdir(join(box.home, ".pi"));
    const unused = join(box.home, ".pi", "pi-peers");
    await writeFile(unused, "unused block");
    await wirePeer(box, setup.socketPath);
    const report = await doctorReport(box.agentDir);
    expect(report.rows[0]).toMatchObject({ label: "Config file", level: "ok" });
    const gateway = report.rows.find(({ label }) => label === "Gateway");
    expect(gateway?.level).toBe("ok");
    expect(gateway?.value).toContain("Socket found");
    expect(report.technical).toContain(`Socket: ${setup.socketPath}`);
    expect(report.rows.some(({ label }) => label.startsWith("Setup"))).toBe(false);
    await expect(readFile(unused, "utf8")).resolves.toBe("unused block");
  });

  test("older saved permissions still load locally and the next Apply writes only live actions", async () => {
    const { box, paths, setup, plan, acquire } = await install();
    const oldPolicy = {
      machineId: "laptop",
      scopeId: "local",
      permissions: ["discover", "read", "interest", "push"],
    };
    const adapter = JSON.stringify({ ...plan.adapter, policies: [oldPolicy] });
    const gateway = JSON.stringify({ ...plan.gateway, policies: [oldPolicy] });
    await Promise.all([
      writeFile(paths.adapter, adapter),
      writeFile(paths.gateway, gateway),
      writeFile(
        paths.metadata,
        JSON.stringify({ ...setup, adapterSha256: sha(adapter), gatewaySha256: sha(gateway) }),
      ),
    ]);
    const report = await doctorReport(box.agentDir);
    expect(report.rows[0]).toStrictEqual({
      label: "Config file",
      level: "ok",
      value: paths.adapter,
    });
    expect(report.rows.find(({ label }) => label === "Permissions")).toMatchObject({ level: "ok" });
    const loaded = await loadConfiguration(box.agentDir);
    assert(loaded, "Saved adapter did not load");
    expect(loaded.policies).toStrictEqual(plan.adapter.policies);
    expect(decodeGateway(parseJson(await readFile(paths.gateway))).policies).toStrictEqual(
      plan.gateway.policies,
    );
    await expect(readFile(paths.adapter, "utf8")).resolves.toBe(adapter);
    await expect(readFile(paths.gateway, "utf8")).resolves.toBe(gateway);
    await resetLocal(box.agentDir);
    await applyLocal(
      box.agentDir,
      localPlan(savedChoices(loaded), loaded.socketPath),
      { acquire },
      nothing,
    );
    expect(acquire).not.toHaveBeenCalled();
    const rewrittenAdapter = await readFile(paths.adapter, "utf8");
    const rewrittenGateway = await readFile(paths.gateway, "utf8");
    expect(parseJson(rewrittenAdapter)).toMatchObject({ policies: plan.adapter.policies });
    expect(parseJson(rewrittenGateway)).toMatchObject({ policies: plan.gateway.policies });
    expect(rewrittenAdapter + rewrittenGateway).not.toMatch(/"(?:read|interest)"/u);
    await writeFile(paths.adapter, rewrittenAdapter.replace('"discover"', '"admin"'));
    const refused = await doctorReport(box.agentDir);
    expect(refused.rows[1]).toStrictEqual({
      label: "Config file",
      level: "error",
      value: `${paths.adapter} has invalid settings: policies.`,
    });
    expect(JSON.stringify(refused)).not.toContain('"admin"');
    expect(() =>
      decodeGateway(parseJson(rewrittenGateway.replace('"discover"', '"admin"'))),
    ).toThrow(/permissions/u);
  });

  test("Reset accepts the previous and next owned projections during a reviewed edit", async () => {
    const { box, paths, setup } = await install();
    const [adapter, gateway] = await Promise.all([
      readFile(paths.adapter),
      readFile(paths.gateway),
    ]);
    const nextGateway = Buffer.concat([gateway, Buffer.from("\n")]);
    const nextAdapter = Buffer.concat([adapter, Buffer.from("\n")]);
    await writeFile(paths.gateway, nextGateway);
    await writeFile(
      paths.journal,
      JSON.stringify({
        previousAdapterSha256: sha(adapter),
        adapterSha256: sha(nextAdapter),
        previousGatewaySha256: sha(gateway),
        gatewaySha256: sha(nextGateway),
      }),
    );
    await writeFile(
      paths.metadata,
      JSON.stringify({
        ...setup,
        adapterSha256: sha(nextAdapter),
        gatewaySha256: sha(nextGateway),
      }),
    );
    const backup = await resetLocal(box.agentDir);
    await expect(readFile(backup)).resolves.toStrictEqual(adapter);
    await expect(hasResetTarget(box.agentDir)).resolves.toBe(false);
  });
});
