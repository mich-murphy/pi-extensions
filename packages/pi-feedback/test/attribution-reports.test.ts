import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Value } from "typebox/value";
import { describe, expect, test } from "vitest";
import type { ToolSource } from "../owner.ts";
import { builtin, createHost, createLedger, createSession, ledgerFaults } from "./support/index.ts";
import type { FeedbackHost } from "./support/index.ts";

const fixed = ["pi", "instructions", "environment"];
const full = [...fixed, "extension:pi-claude", "pi-claude", "pi-feedback", "pi-skills"];
const params = {
  kind: "workaround",
  area: "pi-claude",
  component: "pi-claude",
  summary: "Scratch path changed between turns",
  expected: "One scratch path per session",
  actual: "ENOENT on a path from an earlier turn",
  impact: "slowed",
  workaround: "Re-created the file",
} as const;

const tool = (name: string, path: string): ToolSource => ({
  name,
  sourceInfo: { path, source: "extension" },
});
const mcp = (server: string, path = "<mcp>") => ({
  ...tool(`${server}-tool`, path),
  namespace: { name: `mcp__${server}` },
});
const command = (path: string, source = "extension") => ({ source, sourceInfo: { path } });
const areaValues = (host: FeedbackHost): ReadonlyArray<string> => {
  const schema = host.feedbackTool().parameters.properties.area;
  const values: unknown = "enum" in schema ? schema.enum : undefined;
  if (
    !Array.isArray(values) ||
    !values.every((value): value is string => typeof value === "string")
  ) {
    throw new TypeError("Expected a string-valued report area enum.");
  }
  return values;
};

async function manifest(dir: string, value?: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "package.json"), value ?? "{}");
  return dir;
}

const isFeedbackNote = (
  entry: ReturnType<ReturnType<typeof createSession>["getEntries"]>[number],
) => entry.type === "custom" && entry.customType === "feedback-report";

describe("registered report areas", () => {
  test("uses the repo folder over its manifest but does not claim unowned folders or resource-only packages", async () => {
    const ledger = await createLedger();
    const packages = join(ledger.dir, "packages");
    const own = await manifest(join(packages, "pi-skills"), '{"name":"@fixture/alias"}');
    const installed = await manifest(join(ledger.dir, "installed"), '{"name":"@fixture/alias"}');
    const foreign = await manifest(join(packages, "pi-foreign"), '{"name":"@fixture/foreign"}');
    const resources = await manifest(
      join(ledger.dir, "resources"),
      '{"name":"@fixture/resources"}',
    );
    const host = createHost(ledger, {
      tools: [
        tool("own", join(own, "index.ts")),
        tool("installed", join(installed, "index.ts")),
        tool("foreign", join(foreign, "index.ts")),
      ],
      areaCommands: [
        command(join(resources, "SKILL.md"), "skill"),
        command(join(resources, "prompt.md"), "prompt"),
      ],
    });
    await host.start();
    expect(areaValues(host)).toStrictEqual([
      ...fixed,
      "@fixture/alias",
      "@fixture/foreign",
      "pi-feedback",
      "pi-skills",
    ]);
    await expect(host.submit({ ...params, area: "@fixture/resources" })).resolves.toMatchObject({
      details: { status: "recorded", owner: "unattributed" },
    });
    await expect(host.dispatch({ ...params, area: "@fixture/alias" })).resolves.toMatchObject({
      details: { status: "recorded", owner: "@fixture/alias" },
    });
    await host.failure("own", "first", "own tool failed");
    await host.failure("foreign", "second", "foreign tool failed");
    await expect(ledger.read()).resolves.toMatchObject({
      events: [
        { type: "report", owner: "unattributed" },
        { type: "report", owner: "@fixture/alias", ownerDir: installed },
        { type: "signal", owner: "pi-skills" },
        { type: "signal", owner: "@fixture/foreign", ownerDir: foreign },
      ],
    });
  });

  test("re-registers the report tool when the last area disappears", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const path = await manifest(join(ledger.dir, "last"), '{"name":"z-tool"}');
    host.registerTool(tool("last", join(path, "index.ts")));
    await host.start();
    const areas = [...fixed, "pi-feedback"];
    expect(areaValues(host)).toStrictEqual([...areas, "z-tool"]);
    const count = host.registrations.length;
    host.tools.delete("last");
    await host.startRun();
    expect(host.registrations).toHaveLength(count + 1);
    expect(areaValues(host)).toStrictEqual(areas);
    expect(() => host.validate({ ...params, area: "z-tool" })).toThrow(/area: expected one of/u);
  });

  test("keeps a registered manifest identity until a new extension instance loads it", async () => {
    const ledger = await createLedger();
    const path = await manifest(join(ledger.dir, "installed"), '{"name":"@fixture/before"}');
    const host = createHost(ledger, { tools: [tool("installed", join(path, "dist", "index.ts"))] });
    await host.start();
    expect(areaValues(host)).toContain("@fixture/before");
    await manifest(path, '{"name":"@fixture/after"}');
    await host.startRun();
    expect(areaValues(host)).toContain("@fixture/before");
    expect(areaValues(host)).not.toContain("@fixture/after");
    const fresh = host.reopen({ tools: [tool("installed", join(path, "dist", "index.ts"))] });
    await fresh.start("reload");
    expect(areaValues(fresh)).toContain("@fixture/after");
    expect(areaValues(fresh)).not.toContain("@fixture/before");
  });
  test("derives, validates and records the full startup enum without guessing an owner", async () => {
    const ledger = await createLedger();
    const packages = join(ledger.dir, "packages");
    const host = createHost(ledger, {
      tools: [
        builtin("read"),
        builtin("bash"),
        tool("pi_claude_sdk_validation_error", join(packages, "pi-claude", "index.ts")),
        tool("foreign", "/elsewhere/pi-claude/index.ts"),
        tool("synthetic", "<eval-runner>"),
      ],
      areaCommands: [
        command(join(packages, "pi-skills", "index.ts")),
        command("/elsewhere/tidy.md", "skill:tidy"),
      ],
    });
    expect(areaValues(host)).toStrictEqual(fixed);
    await host.start();
    expect(areaValues(host)).toStrictEqual(full);
    for (const invalid of ["unknown", "pi-skills outside"]) {
      expect(() => host.validate({ ...params, area: invalid })).toThrow(
        'area: expected one of ["pi","instructions","environment","extension:pi-claude","pi-claude","pi-feedback","pi-skills"]',
      );
    }
    const results = [
      ["pi", "unattributed"],
      ["instructions", "unattributed"],
      ["environment", "unattributed"],
      ["extension:pi-claude", "unattributed"],
      ["pi-claude", "pi-claude"],
      ["pi-feedback", "pi-feedback"],
      ["pi-skills", "pi-skills"],
    ] as const;
    for (const [area, owner] of results) {
      await host.switchSession(createSession(`area-${area}`), "new");
      const input = { ...params, area };
      expect(host.validate(input)).toStrictEqual(input);
      await expect(host.submit(input)).resolves.toMatchObject({
        details: { status: "recorded", owner },
      });
    }
    await expect(ledger.read()).resolves.toMatchObject({
      skipped: 0,
      events: results.map(([area, owner]) => ({
        type: "report",
        session: `area-${area}`,
        area,
        owner,
        actual: params.actual,
      })),
    });
  });

  test("lists sources once in code-unit order and applies the area length and character limits", async () => {
    const ledger = await createLedger();
    const max = "z".repeat(96);
    const named = await manifest(join(ledger.dir, "named"), '{"name":"X"}');
    const host = createHost(ledger, {
      tools: [
        mcp("exa"),
        mcp(max),
        mcp(`${max}z`),
        mcp("a b"),
        mcp("a\u0007b"),
        tool("package", join(named, "dist", "index.js")),
        tool("basename", "alpha.js"),
        tool("no-parent", "index.ts"),
        tool("named-file", "relative/entry.ts"),
        { ...tool("misleading-prefix", "prefix.ts"), namespace: { name: "other_mcp__prefixed" } },
        { ...tool("misleading-suffix", "suffix.ts"), namespace: { name: "mcp__server\nextra" } },
        tool("spaces", "two words.ts"),
      ],
      areaCommands: [
        command("/elsewhere/alpha/index.js"),
        command("/elsewhere/skill/index.js", "skill:tidy"),
      ],
      pendingNamespaces: [
        { namespace: { name: "mcp__exa" } },
        { namespace: { name: "mcp__docs" } },
      ],
    });
    await host.start();
    expect(areaValues(host)).toStrictEqual([
      ...fixed,
      "X",
      "extension:alpha",
      "extension:entry",
      "extension:index",
      "extension:prefix",
      "extension:suffix",
      "mcp:docs",
      "mcp:exa",
      `mcp:${max}`,
      "pi-feedback",
    ]);
  });

  test("refreshes changed source sets across runs and reloads without re-exposing hidden feedback", async () => {
    const ledger = await createLedger();
    const pending: Array<{ namespace: { name: string } }> = [];
    const host = createHost(ledger, { pendingNamespaces: pending });
    const base = [...fixed, "pi-feedback"];
    await host.start();
    expect(areaValues(host)).toStrictEqual(base);
    const started = host.registrations.length;
    await host.startRun();
    await host.start("reload");
    expect(host.registrations).toHaveLength(started);
    pending.push({ namespace: { name: "mcp__exa" } });
    await host.startRun();
    expect(areaValues(host)).toStrictEqual([...fixed, "mcp:exa", "pi-feedback"]);
    expect(host.registrations).toHaveLength(started + 1);
    host.registerTool(mcp("exa"));
    pending.pop();
    await host.startRun();
    expect(host.registrations).toHaveLength(started + 1);
    await host.command("off");
    await host.command("off");
    expect(host.registrations).toHaveLength(started + 2);
    host.tools.delete("exa-tool");
    pending.push({ namespace: { name: "mcp__docs" } });
    await host.start("reload");
    expect(areaValues(host)).toStrictEqual([...fixed, "mcp:docs", "pi-feedback"]);
    expect(host.registrations).toHaveLength(started + 3);
    expect(host.tools.get("harness_feedback")?.exposure).toBe("hidden");
    expect(host.active()).not.toContain("harness_feedback");
    await host.command("on");
    await host.command("on");
    expect(host.registrations).toHaveLength(started + 4);
    expect(host.active()).toContain("harness_feedback");
    pending.pop();
    await host.startRun();
    expect(areaValues(host)).toStrictEqual(base);
    expect(host.registrations).toHaveLength(started + 5);
  });
});

describe("recording report provenance", () => {
  test("saves installed package names and manifest directories for tools and reports", async () => {
    const ledger = await createLedger();
    const modules = join(ledger.dir, "node_modules");
    const cases = [
      ["get_subagent_result", "@gotgenes/pi-subagents", "No run with id call-a"],
      ["web_lookup", "pi-web-tools", "No run with id call-b"],
      ["acme_motion", "@acme/pi-vim", "No run with id call-c"],
    ] as const;
    const host = createHost(ledger);
    await manifest(ledger.dir, '{"name":"outer"}');
    for (const [name, owner] of cases) {
      const dir = await manifest(join(modules, owner), JSON.stringify({ name: owner }));
      host.registerTool(tool(name, join(dir, "dist", "index.js")));
    }
    const commandDir = await manifest(join(modules, "command-only"), '{"name":"command-only"}');
    const commandHost = createHost(ledger, {
      areaCommands: [command(join(commandDir, "dist", "index.js"))],
      session: createSession("command"),
    });
    await host.start();
    await commandHost.start();
    const expected = [];
    for (const [name, owner, error] of cases) {
      const ownerDir = join(modules, owner);
      await host.failure(name, `call-${name}`, error);
      expected.push({ type: "signal", owner, ownerDir, tool: name, error });
      await host.switchSession(createSession(name), "new");
      const actual = "EACCES: /tmp/claude-501/x/scratchpad/a";
      await expect(host.submit({ ...params, area: owner, actual })).resolves.toMatchObject({
        details: { status: "recorded", owner },
      });
      expected.push({ type: "report", session: name, area: owner, owner, ownerDir, actual });
    }
    await host.failure(
      "web_lookup",
      "competing-fallback",
      "EACCES: /tmp/claude-501/x/scratchpad/a",
    );
    expected.push({
      type: "signal",
      tool: "web_lookup",
      owner: "pi-web-tools",
      ownerDir: join(modules, "pi-web-tools"),
    });
    await expect(commandHost.submit({ ...params, area: "command-only" })).resolves.toMatchObject({
      details: { status: "recorded", owner: "command-only" },
    });
    expected.push({
      type: "report",
      area: "command-only",
      owner: "command-only",
      ownerDir: commandDir,
    });
    for (const [area, owner] of [
      ["pi", "unattributed"],
      ["instructions", "unattributed"],
      ["pi-claude", "pi-claude"],
    ] as const) {
      await expect(host.submit({ ...params, area })).resolves.toMatchObject({
        details: { status: "recorded", owner },
      });
      expected.push({ type: "report", area, owner });
    }
    const saved = await ledger.read();
    expect(saved).toMatchObject({ skipped: 0, events: expected });
    expect(saved.events.slice(-3).map((row) => Object.hasOwn(row, "ownerDir"))).toStrictEqual([
      false,
      false,
      false,
    ]);
  });

  test("stops at the nearest manifest and rejects unusable, relative, synthetic, and MCP provenance", async () => {
    const ledger = await createLedger();
    const packages = join(ledger.dir, "packages");
    const root = await manifest(ledger.dir, '{"name":"outside-modules"}');
    const modules = join(root, "node_modules");
    const outer = await manifest(join(modules, "outer"), '{"name":"outer"}');
    const nearer = await manifest(join(outer, "nearer"), '{"name":"nearer"}');
    const malformed = await manifest(join(outer, "malformed"), "{");
    const nameless = await manifest(join(outer, "nameless"));
    const uppercase = await manifest(join(modules, "uppercase"), '{"name":"Acme"}');
    const slash = await manifest(join(modules, "slash"), '{"name":"/bad"}');
    const limit = "a".repeat(214);
    const maxLength = await manifest(join(modules, "max-length"), JSON.stringify({ name: limit }));
    const tooLong = await manifest(
      join(modules, "too-long"),
      JSON.stringify({ name: "a".repeat(215) }),
    );
    const repo = await manifest(join(packages, "pi-skills"), '{"name":"not-the-repo-owner"}');
    const cases = [
      {
        source: tool("nearest", join(nearer, "dist", "index.js")),
        expected: { owner: "nearer", ownerDir: nearer },
      },
      {
        source: tool("malformed", join(malformed, "dist", "index.js")),
        expected: { owner: "unattributed" },
      },
      {
        source: tool("nameless", join(nameless, "dist", "index.js")),
        expected: { owner: "unattributed" },
      },
      {
        source: tool("boundary", join(modules, "unpackaged", "index.js")),
        expected: { owner: "unattributed" },
      },
      {
        source: tool("relative", "node_modules/outer/dist/index.js"),
        expected: { owner: "unattributed" },
      },
      {
        source: tool("synthetic", `<${outer}/dist/index.js>`),
        expected: { owner: "unattributed" },
      },
      { source: mcp("exa", join(outer, "dist", "index.js")), expected: { owner: "unattributed" } },
      {
        source: tool("uppercase", join(uppercase, "index.js")),
        expected: { owner: "unattributed" },
      },
      { source: tool("slash", join(slash, "index.js")), expected: { owner: "unattributed" } },
      {
        source: tool("max-length", join(maxLength, "index.js")),
        expected: { owner: limit, ownerDir: maxLength },
      },
      { source: tool("too-long", join(tooLong, "index.js")), expected: { owner: "unattributed" } },
      { source: tool("repo", join(repo, "index.ts")), expected: { owner: "pi-skills" } },
    ];
    const host = createHost(ledger, { tools: cases.map(({ source }) => source) });
    await host.start();
    for (const { source } of cases) {
      await host.failure(source.name, `call-${source.name}`, "registration diagnostic");
    }
    const saved = await ledger.read();
    expect(saved.skipped).toBe(0);
    expect(
      saved.events.map((event) =>
        Object.fromEntries(
          Object.entries(event).filter(([key]) => ["tool", "owner", "ownerDir"].includes(key)),
        ),
      ),
    ).toStrictEqual(cases.map(({ source, expected }) => ({ tool: source.name, ...expected })));
  });

  test.each([
    ["all present", "present", { evidence: "pi-path", pathExisted: true }],
    ["mixed", "absent", { evidence: "pi-path", pathExisted: false }],
    ["none named", "absent", {}],
    ["escaped path", "present", {}],
  ] as const)(
    "records Pi path facts at observation for %s",
    async (scenario, encodedState, facts) => {
      const ledger = await createLedger();
      const home = ledger.dir;
      const agentDir = join(home, "agent");
      const sessions = join(agentDir, "sessions");
      const here = join(sessions, "record-1.jsonl");
      const encodedName = `--${home.slice(1).replaceAll("/", "-")}-project--`;
      await mkdir(sessions, { recursive: true });
      await symlink(join(sessions, "absent-target"), here);
      const setup = {
        absent: async () => undefined,
        present: async () => mkdir(join(sessions, encodedName)),
      };
      await setup[encodedState]();
      const host = createHost(ledger, {
        dependencies: { home, agentDir, ownPackages: ["pi-feedback"] },
      });
      const diagnostics = {
        "all present": `EACCES: '${here}.' '~/agent/sessions/record-1.jsonl' '${encodedName}'`,
        mixed: `EACCES: '${here}.' '~/agent/sessions/record-1.jsonl' '${encodedName}'`,
        "none named": "make: *** [all] Error 2",
        "escaped path": `Read failed '${sessions}/../other'`,
      };
      const actual = diagnostics[scenario];
      await host.start();
      await host.failure("read", "observe", actual);
      await host.submit({
        ...params,
        area: "pi",
        component: "read",
        actual,
      });
      await rm(here);
      const { events, skipped } = await ledger.read();
      expect(skipped).toBe(0);
      expect(events).toMatchObject([
        { type: "signal", owner: "unattributed", error: actual },
        { type: "report", owner: "unattributed", actual },
      ]);
      expect(
        events.map((row) =>
          Object.fromEntries(
            Object.entries(row).filter(([key]) => ["evidence", "pathExisted"].includes(key)),
          ),
        ),
      ).toStrictEqual([facts, facts]);
    },
  );

  test("reports a Pi path under instructions without claiming Pi provenance", async () => {
    const ledger = await createLedger();
    const sessions = join(ledger.agentDir, "sessions");
    const path = join(sessions, "thread.jsonl");
    await mkdir(sessions, { recursive: true });
    await writeFile(path, "{}");
    const host = createHost(ledger);
    await host.submit({ ...params, area: "instructions", actual: `Could not read '${path}'` });
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([{ type: "report", area: "instructions", owner: "unattributed" }]);
    expect(events[0]).not.toHaveProperty("evidence");
    expect(events[0]).not.toHaveProperty("pathExisted");
  });

  test("saves the existing tilde Pi path in a model report without treating it as a signal", async () => {
    const ledger = await createLedger();
    const agentDir = join(ledger.dir, ".pi", "agent");
    const sessions = join(agentDir, "sessions");
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, "here.jsonl"), "");
    const host = createHost(ledger, { dependencies: { agentDir } });
    const actual = "EACCES: ~/.pi/agent/sessions/here.jsonl";
    await host.start();
    await host.submit({ ...params, area: "pi", component: "read", actual });
    await expect(ledger.read()).resolves.toMatchObject({
      skipped: 0,
      events: [
        {
          type: "report",
          area: "pi",
          owner: "unattributed",
          actual,
          evidence: "pi-path",
          pathExisted: true,
        },
      ],
    });
  });

  test("returns schema-valid failed, recorded, duplicate and off results with only one saved note", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const input = {
      kind: "tool_error",
      area: "pi-claude",
      component: "pi-claude",
      summary: "Scratch path missing",
      expected: "The file",
      actual: "ENOENT",
      impact: "slowed",
    } as const;
    const fault = ledgerFaults(ledger.file, [
      { operation: "write", fail: "before", error: new Error("denied") },
    ]);
    const failed = await host.submit(input);
    fault.restore();
    await expect(ledger.read()).resolves.toMatchObject({ events: [] });
    expect(host.session().getEntries()).toStrictEqual([]);
    const recorded = await host.submit(input);
    const bytes = await ledger.readRaw();
    const duplicate = await host.submit(input);
    await host.command("off");
    const off = await host.submit(input);
    const schema = host.feedbackTool().outputSchema;
    const group = "2972215e50e4";
    const statuses = [
      [failed, { status: "failed" }, "Could not record the feedback: denied", true],
      [
        recorded,
        { status: "recorded", owner: "pi-claude", group },
        `Recorded in group ${group} (owner pi-claude). Carry on with the task.`,
        undefined,
      ],
      [
        duplicate,
        { status: "duplicate" },
        "Already recorded in this session; nothing new was written.",
        undefined,
      ],
      [
        off,
        { status: "off" },
        "Harness feedback is off for this session; nothing was recorded.",
        undefined,
      ],
    ] as const;
    for (const [result, details, text, isError] of statuses) {
      expect(result.content).toStrictEqual([{ type: "text", text }]);
      expect(result.details).toStrictEqual(details);
      expect(result.structuredContent).toStrictEqual(details);
      expect(Object.hasOwn(result, "isError")).toBe(isError === true);
      expect(result.isError).toBe(isError);
      expect(Value.Check(schema, result.structuredContent)).toBe(true);
    }
    expect(schema.required).toStrictEqual(["status"]);
    expect(Value.Check(schema, { status: "lost" })).toBe(false);
    expect(Value.Check(schema, {})).toBe(false);
    await expect(ledger.readRaw()).resolves.toBe(bytes);
    await expect(ledger.read()).resolves.toMatchObject({
      skipped: 0,
      events: [{ ...input, type: "report", owner: "pi-claude" }],
    });
    expect(
      host
        .session()
        .getEntries()
        .filter((entry) => isFeedbackNote(entry)),
    ).toMatchObject([{ data: { group, owner: "pi-claude", summary: input.summary } }]);
  });
});
