import { createHash } from "node:crypto";
import { appendFile, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.js";
import { decodeConfiguration, SOCKET_PATH_MAX_BYTES } from "../adapter/config.js";
import { applyLocal, hasResetTarget, resetLocal, setupPaths } from "../onboarding/backend.js";
import { doctor, doctorReport, doctorRowText } from "../onboarding/doctor.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { prepareSetup } from "../onboarding/setup.js";
import { builtGateway, seedManagedFixture } from "./onboarding-fixtures.js";

const directories: Array<string> = [];

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

async function fixture(content?: string) {
  const directory = await mkdtempSocket("pi-peers-doctor-");
  directories.push(directory);
  const path = join(directory, "pi-peers.json");

  if (content !== undefined) {
    await writeFile(path, content);
  }

  return { directory, path };
}

describe("read-only doctor", () => {
  afterEach(async () => {
    await Promise.all(
      directories
        .splice(0)
        .map(async (directory) => rm(directory, { recursive: true, force: true })),
    );
  });
  test("missing and malformed config give exact path/action without mutation", async () => {
    const { directory, path } = await fixture();
    await expect(doctor(directory)).resolves.toContain(path);
    await writeFile(path, "secret-invalid-json");
    const result = await doctor(directory);
    expect(result).toContain("invalid JSON");
    expect(result).not.toContain("secret-invalid-json");
    await expect(readFile(path, "utf8")).resolves.toBe("secret-invalid-json");
  });
  test("field diagnostics name invalid fields, not authored values", async () => {
    const content = JSON.stringify({
      machineId: "SECRET INVALID",
      socketPath: "relative",
      scopeIds: [],
      label: "",
      policies: [],
      secretUnknown: "private-value",
    });

    const { directory, path } = await fixture(content);
    const result = await doctor(directory);
    expect(result).toContain("machineId, socketPath, scopeIds, label, unknown keys");
    expect(result).not.toContain("SECRET INVALID");
    expect(result).not.toContain("private-value");
    await expect(readFile(path, "utf8")).resolves.toBe(content);
  });
  const validFields = {
    machineId: "host",
    socketPath: "/unused.sock",
    scopeIds: ["local"],
    label: "Pi",
    policies: [],
  };

  test.each([
    {
      config: { ...validFields, shareBranch: "yes", maxWaitSeconds: 301, extra: true },
      fields: "shareBranch, maxWaitSeconds, unknown keys (remove unsupported fields)",
    },
    {
      config: {
        ...validFields,
        policies: [{ machineId: "host", scopeId: "local", permissions: [], extra: true }],
        extra: true,
      },
      fields: "policies, unknown keys (remove unsupported fields)",
    },
    { config: [], fields: "root (expected an object)" },
  ])("names $fields in both config diagnostics", async ({ config, fields }) => {
    const { directory, path } = await fixture(JSON.stringify(config));
    const report = await doctorReport(directory);
    const row = report.rows.find((entry) => entry.label === "Config file");
    expect(row?.level).toBe("error");
    expect(row?.value).toContain(`${path} has invalid settings: ${fields}.`);
    expect(report.technical.join("\n")).toContain(`Configuration: invalid fields: ${fields}`);
    await expect(readFile(path, "utf8")).resolves.toBe(JSON.stringify(config));
  });
  test("valid/down socket is not misreported as ready or connected", async () => {
    const { directory, path } = await fixture();
    await writeFile(
      path,
      JSON.stringify({
        machineId: "host",
        socketPath: join(directory, "absent.sock"),
        scopeIds: ["local"],
        label: "Pi",
        policies: [],
      }),
    );
    const result = await doctor(directory);
    expect(result).toContain("Configuration: valid");
    expect(result).toContain(`✓ Config file: ${path}`);
    expect(result).toContain("absent or inaccessible");
    expect(result).toContain("/peers reconnect");
    expect(result).toContain("may be intentional");
    expect(result).toContain("inbox and receipts");
  });
  test("the shared adapter/doctor socket limit is 100 UTF-8 bytes", async () => {
    const { directory, path } = await fixture();

    const config = {
      machineId: "host",
      socketPath: `/${"a".repeat(99)}`,
      scopeIds: ["local"],
      label: "Pi",
      policies: [],
    };

    await writeFile(path, JSON.stringify(config));
    await expect(doctor(directory)).resolves.toContain("Configuration: valid");
    await writeFile(path, JSON.stringify({ ...config, socketPath: `/${"é".repeat(50)}` }));
    await expect(doctor(directory)).resolves.toContain("invalid fields: socketPath");
  });
  test.each(["/run/", "/run/.", "/run/.."])(
    "the socket path %s names no file",
    async (socketPath) => {
      const { directory } = await fixture(JSON.stringify({ ...validFields, socketPath }));
      await expect(doctor(directory)).resolves.toContain("invalid fields: socketPath");
    },
  );
  test("setup's socket limit is the adapter configuration's socket limit", () => {
    const longest = `/${"a".repeat(SOCKET_PATH_MAX_BYTES - 1)}`;
    const tooLong = `${longest}a`;
    const config = { machineId: "host", scopeIds: ["local"], label: "Pi", policies: [] };
    expect(() => decodeConfiguration({ ...config, socketPath: longest })).not.toThrow();
    expect(() => decodeConfiguration({ ...config, socketPath: tooLong })).toThrow(/socketPath/u);
    expect(() => localPlan(defaultChoices("Host"), longest)).not.toThrow();
    expect(() => localPlan(defaultChoices("Host"), tooLong)).toThrow(
      `longer than ${SOCKET_PATH_MAX_BYTES} bytes`,
    );
  });
  test("oversized configurations fail closed and valid symlinks are inspected read-only", async () => {
    const { directory, path } = await fixture("x".repeat(32_769));
    const oversized = await doctor(directory);
    expect(oversized).toContain("exceeds 32 KiB");
    await rm(path);
    const target = join(directory, "store-config.json");
    await writeFile(
      target,
      JSON.stringify({
        machineId: "host",
        socketPath: join(directory, "missing.sock"),
        scopeIds: ["local"],
        label: "Pi",
        policies: [],
      }),
    );
    const before = await readFile(target);
    await symlink(target, path);
    const linked = await doctor(directory);
    expect(linked).toContain("Configuration: valid");
    await expect(readFile(target)).resolves.toStrictEqual(before);
    expect(linked).not.toContain("participation is off");
  });
});

const internal =
  /nonce|generation|receipt|operation|relation|guarded|registration|\bCAS\b|ledger|floor|projection|snapshot/iu;

function valid(directory: string): string {
  return JSON.stringify({
    machineId: "host",
    socketPath: join(directory, "absent.sock"),
    scopeIds: ["local"],
    label: "Pi",
    policies: [
      {
        machineId: "host",
        scopeId: "local",
        permissions: ["discover", "push"],
      },
    ],
  });
}

describe("plain-language doctor report", () => {
  afterEach(async () => {
    await Promise.all(
      directories
        .splice(0)
        .map(async (directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  const writers = {
    "invalid JSON": async (_directory, path) => writeFile(path, "{"),
    "invalid fields": async (_directory, path) =>
      writeFile(path, JSON.stringify({ machineId: "X" })),
    oversized: async (_directory, path) => writeFile(path, "x".repeat(32_769)),
    valid: async (directory, path) => writeFile(path, valid(directory)),
  } satisfies Record<string, (directory: string, path: string) => Promise<void>>;

  test.each(Object.entries(writers))(
    "%s: rows are plain, problems say what to do, details stay technical",
    async (_name, write) => {
      const { directory, path } = await fixture();
      await write(directory, path);
      const report = await doctorReport(directory);
      expect(report.rows.length).toBeGreaterThan(0);

      for (const row of report.rows) {
        expect(`${row.label} ${row.value}`).not.toMatch(internal);
      }

      for (const row of report.rows.filter((entry) => entry.level !== "ok")) {
        expect(row.value).toMatch(/\/peers|Fix|Check|Move|Shrink/u);
        expect(row.value.split(/[.!?](?:\s|$)/u).filter(Boolean).length).toBeLessThanOrEqual(3);
      }

      expect(report.next).toBeDefined();
      expect(report.next).not.toMatch(internal);
      expect(report.technical.length).toBeGreaterThan(0);
      const text = await doctor(directory);
      expect(text.indexOf("Technical details:")).toBeGreaterThan(0);
    },
  );
  test("valid config with a stopped gateway warns but is not an error", async () => {
    const { directory, path } = await fixture();
    await writeFile(path, valid(directory));
    const report = await doctorReport(directory);
    expect(report.ok).toBe(true);
    expect(report.rows.find((row) => row.label === "Gateway")).toMatchObject({
      level: "warn",
    });
    expect(report.rows.find((row) => row.label === "Permissions")).toMatchObject({ level: "ok" });
    expect(report.next).toContain("first item marked");
  });
  test("broken config is not ok and leaves bytes unchanged", async () => {
    const { directory, path } = await fixture("{");
    const report = await doctorReport(directory);
    expect(report.ok).toBe(false);
    expect(report.rows[0]).toMatchObject({
      label: "Config file",
      level: "error",
    });
    await expect(readFile(path, "utf8")).resolves.toBe("{");
  });
  test("in the menu, setup steps say Choose Setup; notify keeps /peers setup", async () => {
    const { directory } = await fixture();
    const menu = await doctorReport(directory, { inMenu: true });
    const notify = await doctorReport(directory);

    const config = (report: typeof menu) =>
      report.rows.filter((row) => row.label === "Config file").map((row) => row.value);

    expect(config(menu).join("\n")).toContain("Choose Setup to create it.");
    expect(config(notify).join("\n")).toContain("Run /peers setup to create it.");

    for (const row of menu.rows) {
      expect(row.value).not.toContain("/peers setup");
      expect(row.value).not.toContain("Open /peers");
    }
  });
  test("in the menu, an invalid config file points to Setup, not to the command", async () => {
    const { directory } = await fixture(JSON.stringify({ machineId: "INVALID" }));
    const menu = await doctorReport(directory, { inMenu: true });
    const values = menu.rows.map((row) => row.value).join("\n");
    expect(values).toContain("Fix them, or choose Setup to write new ones.");
    expect(values).not.toContain("/peers setup");
  });
  test("doctorRowText renders the level mark, label and value", async () => {
    expect(doctorRowText({ label: "Gateway", value: "Socket found", level: "ok" })).toBe(
      "✓ Gateway: Socket found",
    );
    expect(
      doctorRowText({
        label: "Remote link",
        value: "Needs attention",
        level: "warn",
      }),
    ).toBe("! Remote link: Needs attention");
    expect(doctorRowText({ label: "Config file", value: "Bad", level: "error" })).toBe(
      "✗ Config file: Bad",
    );
    const { directory } = await fixture();
    const report = await doctorReport(directory);
    const text = await doctor(directory);

    for (const row of report.rows) {
      expect(text).toContain(doctorRowText(row));
    }
  });
});

async function managed() {
  const { directory } = await fixture();
  const plan = localPlan(defaultChoices("laptop"), join(directory, "s", "g.sock"));
  await seedManagedFixture(directory, plan, builtGateway);
  const paths = setupPaths(directory);

  return { directory, paths, plan, pairing: join(paths.directory, "pairing.json") };
}

type Managed = Awaited<ReturnType<typeof managed>>;

const NO_BACKEND = {
  acquire: async () => {
    throw new Error("Setup must stop before it gets a gateway");
  },
};

type Paths = (setup: Managed) => ReadonlyArray<string>;

const none: Paths = () => [];
const adapter: Paths = ({ paths }) => [paths.adapter];
const gateway: Paths = ({ paths }) => [paths.gateway];
const pairing: Paths = (setup) => [setup.pairing];

describe("doctor on files that setup wrote", () => {
  afterEach(async () => {
    await Promise.all(
      directories
        .splice(0)
        .map(async (directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  const damages: ReadonlyArray<readonly [string, Paths, Paths, string, string]> = [
    ["an edited gateway.json", none, gateway, "\n", "Blocked"],
    ["an edited pi-peers.json", none, adapter, "\n", "Blocked"],
    ["an invalid pi-peers.json", none, adapter, "x", "Blocked"],
    ["an added pairing.json", none, pairing, "{}", "Blocked"],
    ["a missing gateway.json", gateway, none, "", "Blocked"],
    ["a missing pi-peers.json", adapter, none, "", "Interrupted"],
    [
      "a second edited file",
      none,
      (setup) => [...adapter(setup), ...gateway(setup)],
      "\n",
      "Blocked",
    ],
    ["a missing file beside an edited one", adapter, gateway, "\n", "Interrupted"],
    ["a pairing.json too large to read", none, pairing, "x".repeat(32_769), "Blocked"],
  ];

  test.each(damages)(
    "%s blocks Setup until doctor's first advice is followed",
    async (_name, missingFrom, changedIn, added, offered) => {
      const setup = await managed();
      const missing = missingFrom(setup);
      const changed = changedIn(setup);
      await Promise.all([
        ...missing.map(async (path) => rm(path)),
        ...changed.map(async (path) => appendFile(path, added, { mode: 0o600 })),
      ]);

      const route = await prepareSetup(setup.directory, async () => undefined);
      const report = await doctorReport(setup.directory);
      const [problem] = report.rows;

      expect(route.value).toBe(offered);
      expect(report.ok).toBe(false);
      expect(problem).toMatchObject({ label: "Setup files", level: "error" });
      expect(report.rows.map((row) => row.label)).not.toContain("Setup");
      for (const path of [...missing, ...changed]) {
        expect(problem?.value).toContain(path);
      }
      expect(problem?.value).toContain("Reset in /peers, then Setup again.");
      expect(problem?.value.includes("move those files aside")).toBe(changed.length > 0);
      expect(report.rows.find((row) => row.label === "Config file")?.value).not.toContain(
        "/peers setup",
      );
      await expect(
        applyLocal(setup.directory, setup.plan, NO_BACKEND, () => undefined),
      ).rejects.toThrow(
        /already set up or a setup did not finish|not a regular file or is too large/u,
      );

      await Promise.all(changed.map(async (path) => rename(path, `${path}.aside`)));
      await resetLocal(setup.directory);

      await expect(hasResetTarget(setup.directory)).resolves.toBe(false);
      await expect(
        applyLocal(setup.directory, setup.plan, NO_BACKEND, () => undefined),
      ).resolves.toMatchObject({
        executable: builtGateway,
        socketPath: setup.plan.gateway.socketPath,
      });
    },
  );

  test("settings from Setup that this version refuses are cleared by the advised Reset", async () => {
    const { directory, paths } = await managed();
    const saved = await readFile(paths.adapter, "utf8");
    const refused = saved.replace('"laptop"', '"Laptop"');
    const metadata = await readFile(paths.metadata, "utf8");
    await writeFile(paths.adapter, refused);
    await writeFile(paths.metadata, metadata.replace(sha256(saved), sha256(refused)));

    const route = await prepareSetup(directory, async () => undefined);
    const { rows } = await doctorReport(directory);

    expect(route.value).toBe("Blocked");
    expect(rows[0]).toMatchObject({ label: "Setup files", level: "error" });
    expect(rows[0]?.value).toContain("Choose Reset in /peers, then Setup again.");
    expect(rows.find((row) => row.label === "Config file")?.value).not.toContain("/peers setup");
    await resetLocal(directory);
    await expect(hasResetTarget(directory)).resolves.toBe(false);
  });

  test("an invalid setting in a file setup wrote gets no advice to run Setup", async () => {
    const { directory, paths } = await managed();
    const saved = await readFile(paths.adapter, "utf8");
    await writeFile(paths.adapter, saved.replace('"laptop"', '"Laptop"'));

    const { rows } = await doctorReport(directory);

    expect(rows[0]).toMatchObject({ label: "Setup files", level: "error" });
    const config = rows.find((row) => row.label === "Config file");
    expect(config?.value).toContain("has invalid settings: machineId.");
    expect(config?.value).not.toContain("Fix them");
    expect(config?.value).not.toContain("/peers setup");
  });

  test.each(["pending.json", "prepared.json", "repair.json", "reset.json"])(
    "unchanged files, or edited ones while %s is unfinished, get no advice to move them",
    async (record) => {
      const { directory, paths } = await managed();
      const labels = async () => {
        const report = await doctorReport(directory);

        return report.rows.map((row) => row.label);
      };

      await expect(labels()).resolves.not.toContain("Setup files");
      await appendFile(paths.gateway, "\n");
      await writeFile(join(paths.directory, record), "{}", { mode: 0o600 });
      await expect(labels()).resolves.not.toContain("Setup files");
    },
  );
});
