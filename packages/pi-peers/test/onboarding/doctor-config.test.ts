import assert from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { sampledFrom } from "@hegeldev/hegel/generators";
import type { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { propertySettings, propertyTimeout } from "../../../../test-support/hegel-settings.js";
import { decodeConfiguration, loadConfiguration } from "../../adapter/config.js";
import { doctor, doctorReport } from "../../onboarding/doctor.js";
import type { Saved } from "../../onboarding/menu/model.js";
import { setupForm } from "../../onboarding/menu/setup-form.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { sandbox, wirePeer } from "./support.js";

const base = {
  machineId: "host",
  socketPath: "/run/peers.sock",
  scopeIds: ["local"],
  label: "Pi",
  policies: [],
};
const unknown = "unknown keys (remove unsupported fields)";
const first = "Start with the first item marked ✗ or !, then run /peers doctor again.";

async function configBox() {
  const box = await sandbox();
  await mkdir(box.agentDir);
  return { box, path: join(box.agentDir, "pi-peers.json") };
}

function throws(run: () => void): boolean {
  try {
    run();
    return false;
  } catch {
    return true;
  }
}

function socketConfigRow(path: string, valid: boolean) {
  return configRow(path, valid ? [] : ["socketPath"]);
}

function configRow(path: string, invalid: ReadonlyArray<string>) {
  return invalid.length === 0
    ? { label: "Config file", level: "ok", value: path }
    : {
        label: "Config file",
        level: "error",
        value: `${path} has invalid settings: ${invalid.join(", ")}. Fix them, or run /peers setup to write new ones.`,
      };
}

function applyFormResult(save: Saved, value: () => string) {
  const error = save && "error" in save ? save.error : undefined;
  if (save && "apply" in save) {
    save.apply();
  }
  return { error, value: value() };
}

function socketFormResult(guided: boolean, socketPath: string) {
  return guided
    ? { error: undefined, value: socketPath }
    : {
        error:
          "Use a normalized absolute file path of at most 100 bytes, outside OS temporary storage.",
        value: "",
      };
}

const policy = { machineId: "host", scopeId: "local", permissions: ["discover", "push"] };
const limitedActions =
  "Some actions are off for this machine; this may be intentional. Doctor never widens them.";

type Witness = readonly [Schema.Json | undefined, boolean];
const absent: Witness = [undefined, false];
const bytes = (prefix: string, size: number) =>
  prefix + "a".repeat(size - Buffer.byteLength(prefix));
const scopeList = (n: number) => Array.from({ length: n }, (_value, i) => `scope_${i}`);
const witnesses = {
  machineId: [
    absent,
    ["host", true],
    ["a-1", true],
    [bytes("m", 32), true],
    [bytes("m", 33), false],
    ["Host", false],
    ["", false],
    [1, false],
  ],
  socketPath: [
    absent,
    ["relative", false],
    ["/", false],
    ["/x\u0007", false],
    ...["", "é", "界", "🙂"].flatMap((prefix): Array<Witness> =>
      [99, 100, 101].map((n) => [bytes(`/${prefix}`, n), n <= 100]),
    ),
  ],
  scopeIds: [
    absent,
    ...[0, 1, 4, 5].map((n): Witness => [scopeList(n), n >= 1 && n <= 4]),
    [["one", "one"], false],
    [["abc.def"], false],
    [[bytes("s", 64)], true],
    [[bytes("s", 65)], false],
  ],
  label: [
    absent,
    ["", false],
    [" ", false],
    ["\u0007", false],
    ["\u202e", false],
    ["x\u202e", false],
    ["Pi", true],
    ["界 session", true],
    ["a", true],
    ...["é", "界", "🙂", "x"].flatMap((prefix): Array<Witness> =>
      [127, 128, 129].map((n) => [bytes(prefix, n), n <= 128]),
    ),
  ],
  policies: [
    absent,
    ...[0, 1, 255, 256, 257].map((n): Witness => [
      Array.from({ length: n }, () => policy),
      n <= 256,
    ]),
    [[{ ...policy, permissions: ["admin"] }], false],
    [[{ ...policy, machineId: "Host" }], false],
    [{}, false],
    [[{ ...policy, permissions: ["discover", "read", "interest"] }], true],
  ],
  shareBranch: [
    [undefined, true],
    [true, true],
    [false, true],
    ["yes", false],
  ],
  maxWaitSeconds: [
    [undefined, true],
    [1, true],
    [300, true],
    [0, false],
    [301, false],
    [1.5, false],
    ["60", false],
  ],
} satisfies Record<string, ReadonlyArray<Witness>>;

function isJsonArray(input: Schema.Json | undefined): input is Schema.JsonArray {
  return Array.isArray(input);
}

function drawSettings(tc: TestCase) {
  const value: Record<string, Schema.Json> = {};
  const accepted: Record<string, Schema.Json> = {};
  const expected: Array<string> = [];
  const root = tc.draw(sampledFrom([undefined, "watch", "publications", "extra"]), "root field");
  const nested = tc.draw(sampledFrom([false, true]), "nested extra field");
  for (const [key, choices] of Object.entries(witnesses)) {
    const [input, valid] = tc.draw(sampledFrom<Witness>(choices), key);
    const [acceptedInput] = tc.draw(
      sampledFrom<Witness>(choices.filter(([, ok]) => ok)),
      `valid ${key}`,
    );
    if (acceptedInput !== undefined) {
      accepted[key] = acceptedInput;
    }
    const hasNestedExcess = key === "policies" && nested && isJsonArray(input) && input.length > 0;
    if (hasNestedExcess) {
      value[key] = [{ ...policy, privateNested: "secret" }, ...input.slice(1)];
    } else if (input !== undefined) {
      value[key] = input;
    }
    if (!valid || hasNestedExcess) {
      expected.push(key);
    }
  }
  if (root !== undefined) {
    value[root] = "secret";
    expected.push(unknown);
  }
  return { value, expected, accepted };
}

describe("Config", () => {
  test("missing settings name the path and offer Setup on the right surface", async () => {
    const { box, path } = await configBox();
    for (const [inMenu, step] of [
      [true, "Choose Setup"],
      [false, "Run /peers setup"],
    ] as const) {
      const report = await doctorReport(box.agentDir, { inMenu });
      expect(report.rows[0]).toStrictEqual({
        label: "Config file",
        level: "warn",
        value: `Not found at ${path}. ${step} to create it.`,
      });
      expect(report.technical).toContain(
        "Configuration: pi-peers.json is missing on disk; new sessions will not connect. This session may still be connected.",
      );
      expect(report.next).toBe(first);
    }
    await expect(readdir(box.agentDir)).resolves.toStrictEqual([]);
  });

  test.each(["secret-invalid-json", "{"])(
    "bad JSON %j has private, actionable advice before technical details",
    async (raw) => {
      const { box, path } = await configBox();
      await writeFile(path, raw, { mode: 0o600 });
      const text = await doctor(box.agentDir);
      const lines = text.split("\n");
      expect(lines.slice(1, 5)).toStrictEqual([
        `✗ Config file: ${path} is not valid JSON. Fix the syntax, then run /peers reconnect.`,
        "✓ Saved files: Current (pi-peers.json)",
        `Next: ${first}`,
        "Technical details:",
      ]);
      expect(lines.slice(5)).toContain(
        "  Configuration: invalid JSON. Fix the syntax in the file above. Nothing was changed.",
      );
      expect(text).not.toContain(raw);
      await expect(readFile(path, "utf8")).resolves.toBe(raw);
      const saved = await lstat(path);
      expect(saved.mode & 0o777).toBe(0o600);
      await expect(readdir(box.agentDir)).resolves.toStrictEqual(["pi-peers.json"]);
      await writeFile(path, JSON.stringify({ ...base, socketPath: join(box.root, "s") }));
      const fixed = await doctorReport(box.agentDir);
      expect(fixed.ok).toBe(true);
    },
  );

  test("a valid settings link is read through but a directory is not bad JSON", async () => {
    const { box, path } = await configBox();
    const target = join(box.root, "settings");
    const raw = JSON.stringify({
      ...base,
      label: "PRIVATE LABEL",
      socketPath: join(box.root, "s"),
    });
    await writeFile(target, raw, { mode: 0o600 });
    await symlink(target, path);
    const text = await doctor(box.agentDir);
    expect(text.split("\n")[1]).toBe(`✓ Config file: ${path}`);
    expect(text).not.toContain("PRIVATE LABEL");
    const link = await lstat(path);
    expect(link.isSymbolicLink()).toBe(true);
    await expect(readFile(target, "utf8")).resolves.toBe(raw);
    const targetStat = await lstat(target);
    expect(targetStat.mode & 0o777).toBe(0o600);
    await rename(path, `${path}.link`);
    await mkdir(path);
    const report = await doctorReport(box.agentDir);
    expect(report.rows[0]).toStrictEqual({
      label: "Config file",
      level: "error",
      value: `Can't read ${path}. Check its owner and permissions, then run /peers doctor again.`,
    });
    expect(report.technical).toContain(
      "Configuration: not a readable regular file. Check its owner and permissions. Nothing was changed.",
    );
    await expect(readdir(path)).resolves.toStrictEqual([]);
    await expect(readFile(target, "utf8")).resolves.toBe(raw);
  });

  test("Doctor and startup accept valid UTF-8 at the byte cap and reject one more byte", async () => {
    const { box, path } = await configBox();
    const json = JSON.stringify({ ...base, socketPath: join(box.root, "s"), label: "Q" });
    const exact = Buffer.from(json.padEnd(32_768));
    const tooLarge = Buffer.concat([exact, Buffer.from(" ")]);
    await writeFile(path, tooLarge);
    await expect(loadConfiguration(box.agentDir)).rejects.toThrow(
      "Peers configuration could not be loaded",
    );
    const report = await doctorReport(box.agentDir);
    expect(report.rows[0]).toStrictEqual({
      label: "Config file",
      level: "error",
      value: `${path} is larger than 32 KiB. Shrink it, then run /peers reconnect.`,
    });
    expect(report.technical).toContain(
      "Configuration: exceeds 32 KiB. Shrink it, then run /peers reconnect. Nothing was changed.",
    );
    await expect(readFile(path)).resolves.toStrictEqual(tooLarge);
    await writeFile(path, exact);
    const reportAtCap = await doctorReport(box.agentDir);
    expect(reportAtCap.rows[0]).toStrictEqual({ label: "Config file", level: "ok", value: path });
    await expect(loadConfiguration(box.agentDir)).resolves.toMatchObject({ label: "Q" });
    await expect(readFile(path)).resolves.toStrictEqual(exact);
  });

  test("Doctor and startup reject invalid UTF-8 in a label at the byte cap", async () => {
    const { box, path } = await configBox();
    const json = JSON.stringify({ ...base, socketPath: join(box.root, "s"), label: "Q" });
    const exact = Buffer.from(json.padEnd(32_768));
    exact[json.indexOf('"Q"') + 1] = 0xff;
    await writeFile(path, exact);
    const report = await doctorReport(box.agentDir);
    expect(report.rows[0]).toStrictEqual({
      label: "Config file",
      level: "error",
      value: `${path} is not valid JSON. Fix the syntax, then run /peers reconnect.`,
    });
    await expect(loadConfiguration(box.agentDir)).rejects.toThrow("pi-peers.json is not valid");
    await expect(readFile(path)).resolves.toStrictEqual(exact);
  });

  test("preserves a deliberately authored replacement character in valid UTF-8", async () => {
    const { box, path } = await configBox();
    const label = "Pi � 界";
    await writeFile(path, JSON.stringify({ ...base, label, socketPath: join(box.root, "s") }));
    await expect(loadConfiguration(box.agentDir)).resolves.toMatchObject({ label });
    const report = await doctorReport(box.agentDir);
    expect(report.rows[0]).toMatchObject({
      label: "Config file",
      level: "ok",
    });
  });

  test.each([
    ["an unknown key", { unexpected: true }],
    ["a misspelt key", { machinId: "host" }],
    ["an invalid machineId", { machineId: "HOST" }],
    ["an invalid scopeId", { scopeId: "" }],
  ])("Doctor and startup reject a retired-only policy with %s", async (_name, fields) => {
    const { box, path } = await configBox();
    const retired = { ...policy, permissions: ["read", "interest"] };
    const raw = JSON.stringify({ ...base, policies: [{ ...retired, ...fields }] });
    await writeFile(path, raw);
    const report = await doctorReport(box.agentDir);
    expect(report.rows[0]).toStrictEqual({
      label: "Config file",
      level: "error",
      value: `${path} has invalid settings: policies. Fix them, or run /peers setup to write new ones.`,
    });
    await expect(loadConfiguration(box.agentDir)).rejects.toThrow("pi-peers.json is not valid");
  });

  test("Startup drops valid retired-only policies and keeps live permissions from mixed policies", async () => {
    const { box, path } = await configBox();
    await writeFile(
      path,
      JSON.stringify({
        ...base,
        policies: [
          { ...policy, permissions: ["read", "interest"] },
          { ...policy, permissions: ["interest", "push", "read"] },
        ],
      }),
    );
    await expect(loadConfiguration(box.agentDir)).resolves.toStrictEqual({
      ...base,
      policies: [{ ...policy, permissions: ["push"] }],
    });
  });

  test.each([
    [
      "required and unknown",
      {
        ...base,
        machineId: "SECRET INVALID",
        socketPath: "relative",
        scopeIds: [],
        label: "",
        secretUnknown: "private-value",
      },
      `machineId, socketPath, scopeIds, label, ${unknown}`,
    ],
    [
      "optional and unknown",
      { ...base, shareBranch: "yes", maxWaitSeconds: 301, extra: true },
      `shareBranch, maxWaitSeconds, ${unknown}`,
    ],
    [
      "nested and root excess",
      {
        ...base,
        policies: [{ ...policy, secretNested: "private-value" }],
        secretUnknown: "private-value",
      },
      `policies, ${unknown}`,
    ],
    ["array root", [], "root (expected an object)"],
    [
      "sparse authored object",
      { machineId: "INVALID" },
      "machineId, socketPath, scopeIds, label, policies",
    ],
  ] as const)(
    "reports all %s settings errors in field order without exposing values",
    async (_name, value, fields) => {
      const { box, path } = await configBox();
      const raw = JSON.stringify(value);
      await writeFile(path, raw);
      const report = await doctorReport(box.agentDir, { inMenu: true });
      expect(report.ok).toBe(false);
      expect(report.rows[0]).toStrictEqual({
        label: "Config file",
        level: "error",
        value: `${path} has invalid settings: ${fields}. Fix them, or choose Setup to write new ones.`,
      });
      expect(report.technical).toContain(`Configuration: invalid fields: ${fields}.`);
      expect(JSON.stringify(report)).not.toMatch(
        /SECRET INVALID|INVALID|secretNested|secretUnknown|private-value|Open \/peers|\/peers setup/u,
      );
      await expect(readFile(path, "utf8")).resolves.toBe(raw);
    },
  );

  test(
    "compound settings diagnoses agree with independently classified field witnesses",
    { timeout: propertyTimeout(30_000) },
    async () => {
      const { box, path } = await configBox();
      await new Hegel(async (tc) => {
        const { value, expected, accepted } = drawSettings(tc);
        await writeFile(path, JSON.stringify(value));
        const report = await doctorReport(box.agentDir);
        expect(report.rows[0]).toStrictEqual(configRow(path, expected));
        expect(throws(() => decodeConfiguration(value))).toBe(expected.length > 0);
        await writeFile(path, JSON.stringify(accepted));
        const clean = await doctorReport(box.agentDir);
        expect(clean.rows[0]).toStrictEqual(configRow(path, []));
        expect(() => decodeConfiguration(accepted)).not.toThrow();
      })
        .settings(propertySettings())
        .run();
    },
  );

  test.each([
    ["/run/", false],
    ["/run/.", false],
    ["/run/..", false],
    [bytes("/", 100), true],
    [bytes("/", 101), false],
    [`/${"é".repeat(50)}`, false],
  ] as const)(
    "Doctor, adapter and Setup agree whether %j can name a socket",
    async (socketPath, valid) => {
      const { box, path } = await configBox();
      const value = { ...base, socketPath };
      const raw = JSON.stringify(value);
      await writeFile(path, raw);
      const report = await doctorReport(box.agentDir);
      const makePlan = () => localPlan(defaultChoices("host"), socketPath);
      expect(report.rows[0]).toStrictEqual(socketConfigRow(path, valid));
      expect(throws(() => decodeConfiguration(value))).toBe(!valid);
      expect(throws(makePlan)).toBe(!valid);
      await expect(readdir(box.agentDir)).resolves.toStrictEqual(["pi-peers.json"]);
      await expect(readFile(path, "utf8")).resolves.toBe(raw);
    },
  );

  test.each([
    {
      restriction: "one action off",
      scopeIds: ["local"],
      policies: [{ ...policy, permissions: ["discover"] }],
    },
    { restriction: "all actions off", scopeIds: ["local"], policies: [] },
    {
      restriction: "only one of two scopes limited",
      scopeIds: ["local", "work"],
      policies: [policy, { ...policy, scopeId: "work", permissions: ["push"] }],
    },
  ])(
    "Doctor notes $restriction without changing saved settings",
    async ({ scopeIds, policies }) => {
      const { box, path } = await configBox();
      const raw = JSON.stringify({ ...base, socketPath: join(box.root, "s"), scopeIds, policies });
      await writeFile(path, raw);
      const report = await doctorReport(box.agentDir);
      expect(report.technical).toContain(limitedActions);
      await expect(readFile(path, "utf8")).resolves.toBe(raw);
    },
  );

  test("a missing, obstructed or present socket is not evidence of a live gateway", async () => {
    const { box, path } = await configBox();
    const socketPath = join(box.root, "s");
    const raw = JSON.stringify({
      ...base,
      socketPath,
      scopeIds: ["local", "work", "lab"],
      policies: [
        policy,
        { ...policy, scopeId: "work", permissions: ["discover"] },
        { ...policy, scopeId: "lab", permissions: ["push"] },
      ],
    });
    await writeFile(path, raw);
    const stopped = await doctorReport(box.agentDir);
    expect(stopped.ok).toBe(true);
    expect(stopped.rows.map(({ label, level }) => [label, level])).toStrictEqual([
      ["Config file", "ok"],
      ["Machine", "ok"],
      ["Scopes", "ok"],
      ["Gateway", "warn"],
      ["Permissions", "warn"],
      ["Remote link", "ok"],
      ["Saved files", "ok"],
    ]);
    expect(stopped.rows[3]?.value).toBe(
      "Not running. Run /peers reconnect to start it; if you run the gateway yourself, start it first.",
    );
    expect(stopped.rows[2]?.value).toBe("local, work, lab");
    expect(stopped.rows[4]?.value).toContain("in work, lab. That may be intended");
    expect(stopped.rows[4]?.value).toContain("run /peers setup to change them");
    expect(stopped.technical).toContain("Requested scopes: local, work, lab");
    expect(stopped.technical).toContainEqual(
      expect.stringMatching(/valid.*on disk.*earlier copy/u),
    );
    expect(stopped.technical).toContain(
      "Socket entry: absent or inaccessible. Start a self-run gateway first, then run /peers reconnect.",
    );
    expect(stopped.technical).toContain(
      "Reconnect keeps this session's state and does not reread pi-peers.json. /reload loads changed settings but clears this session's inbox and receipts.",
    );
    await writeFile(socketPath, "not a socket");
    const blocked = await doctorReport(box.agentDir);
    expect(blocked.ok).toBe(false);
    expect(blocked.rows[3]).toStrictEqual({
      label: "Gateway",
      level: "error",
      value:
        "Something other than the gateway is at its socket path. Move that file aside yourself, then run /peers reconnect.",
    });
    expect(blocked.technical).toContainEqual(
      expect.stringMatching(/not a Unix socket.*never deletes/u),
    );
    await expect(readFile(socketPath, "utf8")).resolves.toBe("not a socket");
    await expect(readFile(path, "utf8")).resolves.toBe(raw);
    await rename(socketPath, `${socketPath}.aside`);
    const peer = await wirePeer(box, socketPath);
    const fixed = JSON.stringify({ ...base, socketPath, policies: [policy] });
    await writeFile(path, fixed);
    const present = await doctorReport(box.agentDir);
    expect(present.rows[3]).toStrictEqual({
      label: "Gateway",
      level: "ok",
      value: "Socket found. Run /peers status to see the live connection.",
    });
    expect(present.rows[4]).toStrictEqual({
      label: "Permissions",
      level: "ok",
      value: "All actions allowed on this machine",
    });
    expect(present.technical).not.toContain(limitedActions);
    expect(present.technical).toContainEqual(
      expect.stringMatching(/Socket entry: present.*does not prove/u),
    );
    expect(present.next).toMatch(/run \/peers status.*live connection/iu);
    await expect(doctor(box.agentDir)).resolves.toMatch(/^Peers doctor \(read-only\)/u);
    expect(peer.connections).toStrictEqual([]);
    await expect(readFile(path, "utf8")).resolves.toBe(fixed);
    await expect(readdir(dirname(socketPath))).resolves.toContain("s.aside");
  });

  test.each([
    ["/tmp/manual.sock", true, false],
    ["/private/var/folders/xx/manual.sock", true, false],
    ["/run/peers/../sock", true, false],
    ["/run/", false, false],
    ["/run/.", false, false],
    ["/run/..", false, false],
    ["/", false, false],
    [bytes("/", 100), true, true],
    [bytes("/", 101), false, false],
    [`/${"é".repeat(50)}`, false, false],
  ] as const)(
    "the Setup socket form checks %j without restricting valid manual adapter paths",
    async (socketPath, manual, guided) => {
      const box = await sandbox();
      const choices = defaultChoices("host");
      const draft = { choices, socket: "", socketRequired: true, shared: false };
      const form = setupForm({ draft, details: () => "", apply: () => undefined });
      assert(form.kind === "list");
      const field = form.rows().find(({ label }) => label === "Socket");
      assert(field?.activation.kind === "open");
      const screen = field.activation.screen();
      assert(screen.kind === "text");
      const save = await screen.save(socketPath);
      expect(applyFormResult(save, screen.value)).toStrictEqual(
        socketFormResult(guided, socketPath),
      );
      expect(throws(() => decodeConfiguration({ ...base, socketPath }))).toBe(!manual);
      await expect(lstat(box.agentDir)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  test.each([
    ["123 LAPTOP", "m-123-laptop"],
    ["!?", "machine"],
    ["A".repeat(40), "a".repeat(32)],
  ] as const)(
    "Setup defaults use a local scope and a valid machine slug for %j",
    async (hostname, machineId) => {
      await sandbox();
      expect(defaultChoices(hostname)).toStrictEqual({
        machineId,
        label: machineId,
        scopeId: "local",
        permissions: ["discover", "push"],
      });
      expect(() =>
        localPlan(
          { ...defaultChoices(hostname), permissions: ["discover", "discover"] },
          "/run/peers.sock",
        ),
      ).toThrow("A permission is listed twice");
    },
  );

  test.each([bytes("/", 101), `/${"é".repeat(50)}`])(
    "Setup's plan rejects the overlong socket %j with a byte-limit reason",
    async (socketPath) => {
      await sandbox();
      expect(() => localPlan(defaultChoices("host"), socketPath)).toThrow(
        "The socket path is longer than 100 bytes",
      );
    },
  );
});
