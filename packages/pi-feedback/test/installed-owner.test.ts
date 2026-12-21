import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sampledFrom } from "@hegeldev/hegel/generators";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { runCli } from "../commands.ts";
import { registerFeedback } from "../feedback.ts";
import { groupId } from "../fingerprint.ts";
import piFeedback from "../index.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { fakeClock, signal } from "./events.ts";
import { fakePi } from "./fake-pi.ts";
import { reportParams } from "./property-fixture.ts";

const PACKAGES = "/repo/packages";
const PACKAGES_DIR = fileURLToPath(new URL("../..", import.meta.url));

const INSTALLED = [
  { name: "@gotgenes/pi-subagents", tool: "get_subagent_result" },
  { name: "pi-web-tools", tool: "web_lookup" },
  { name: "@acme/pi-vim", tool: "acme_motion" },
] as const;

function install(root: string, name: string): string {
  const dir = join(root, "node_modules", ...name.split("/"));
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.0.0" }));

  return dir;
}

function expectedReport(area: string, dirs: ReadonlyMap<string, string>) {
  const ownerDir = dirs.get(area);
  const owner = ownerDir === undefined && area !== "pi-claude" ? "unattributed" : area;

  return { owner, ownerDir };
}

function textOf(result: { readonly content: ReadonlyArray<{ readonly type: string }> }): string {
  return result.content.map((block) => ("text" in block ? String(block.text) : "")).join("");
}

const decodeTriageParameters = Schema.decodeUnknownSync(
  Schema.Struct({
    properties: Schema.Struct({
      decision: Schema.Struct({ enum: Schema.Array(Schema.String) }),
      package: Schema.Struct({ type: Schema.String }),
      title: Schema.Struct({ type: Schema.String }),
      body: Schema.Struct({ type: Schema.String }),
    }),
  }),
);

describe("owners for installed extension packages", () => {
  let root: string;
  let ledger: string;
  let pi: ReturnType<typeof fakePi>;
  const dirs = new Map<string, string>();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-installed-"));
    ledger = ledgerPath(join(root, "agent"));
    pi = fakePi(PACKAGES);

    for (const { name, tool } of INSTALLED) {
      const dir = install(root, name);
      dirs.set(name, dir);
      pi.registerExtensionTool(tool, join(dir, "dist", "index.js"));
    }

    registerFeedback(pi.pi, {
      ledger,
      packagesDir: PACKAGES,
      ownPackages: ["pi-claude", "pi-feedback", "pi-skills"],
      agentDir: "/home/u/.pi/agent",
      home: "/home/u",
      piVersion: "1.10.0",
      clock: fakeClock(),
    });
    pi.start("startup");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("a failed tool call is owned by the installed package that registered the tool", async () => {
    await reachRun(
      propertySettings(),
      INSTALLED.map(({ name }) => name),
      async (tc, hit) => {
        const { name, tool } = tc.draw(sampledFrom([...INSTALLED]), "installed tool");
        const id = `call-${tc.draw(sampledFrom(["a", "b", "c"]), "id")}`;
        await pi.end(tool, true, `No run with id ${id}`, id);
        const { events } = await readLedger(ledger);
        expect(events.at(-1)).toMatchObject({
          type: "signal",
          tool,
          owner: name,
          ownerDir: dirs.get(name),
        });
        hit(name);
      },
    );
  });

  test("a worker lifecycle report does not mark a model approval refusal blocked", async () => {
    const area = "@gotgenes/pi-subagents";
    pi.runStart();
    await pi.end("get_subagent_result", true, "Operator approval required", "approval");
    await pi.call({ ...reportParams, area, component: "worker lifecycle", impact: "blocked" });
    const { events } = await readLedger(ledger);
    expect(deriveGroups(events)).toMatchObject([
      { tool: null, blocked: true },
      { tool: "get_subagent_result", blocked: false },
    ]);
  });

  test("a report naming an installed package's area is owned by it; others stay as before", async () => {
    let session = 0;
    const areas = [...INSTALLED.map(({ name }) => name), "pi", "instructions", "pi-claude"];

    await reachRun(propertySettings(), areas, async (tc, hit) => {
      const area = tc.draw(sampledFrom(areas), "area");
      session += 1;
      pi.useSession(`installed-${session}`);
      const result = await pi.call({ ...reportParams, area });
      const expected = expectedReport(area, dirs);
      expect(result.details).toMatchObject({ status: "recorded", owner: expected.owner });
      const { events } = await readLedger(ledger);
      const last = events.at(-1);
      assert.equal(last?.type, "report");
      expect(last.ownerDir).toBe(expected.ownerDir);
      hit(area);
    });
  });
});

describe("queue and triage for installed owners", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-upstream-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test("a group owned by an installed package becomes ready and is fixed upstream", async () => {
    const owner = "@gotgenes/pi-subagents";
    const fingerprint = "get_subagent_result: No run with id <id>";
    const rows = ["a", "b"].map((session, n) => ({
      ...signal({ n: n + 1, session, owner, fingerprint, tool: "get_subagent_result" }),
      ownerDir: "/home/u/.pi/agent/npm/node_modules/@gotgenes/pi-subagents",
    }));
    const legacy = signal({ n: 3, session: "c", owner: "unattributed", fingerprint });
    const ours = [4, 5].map((n) => signal({ n, session: `s${n}` }));
    const ledger = join(root, "ledger.jsonl");
    writeFileSync(
      ledger,
      [...rows, legacy, ...ours].map((row) => `${JSON.stringify(row)}\n`).join(""),
    );

    const groups = deriveGroups([...rows, legacy, ...ours]);
    const byOwner = (name: string) => groups.find((group) => group.owner === name);
    expect(byOwner(owner)).toMatchObject({
      ready: true,
      fixedIn: "upstream",
      ownerDir: rows[0]?.ownerDir,
    });
    expect(byOwner("pi-claude")).toMatchObject({ ready: true, fixedIn: "repo", ownerDir: null });
    expect(byOwner("unattributed")).toMatchObject({ ready: false, fixedIn: null });

    let out = "";
    const io = { ledger, out: (text: string) => void (out += text), err: () => undefined };
    await expect(runCli(["queue"], io)).resolves.toBe(0);
    expect(out).toMatch(/^READY.*OWNER\s+FIXED IN\s+GROUP/u);
    expect(out).toContain(`${owner}  upstream  ${groupId(owner, fingerprint)}`);
    out = "";
    await expect(runCli(["queue", "--json"], io)).resolves.toBe(0);
    expect(JSON.parse(out)).toContainEqual(
      expect.objectContaining({ owner, fixedIn: "upstream", ready: true }),
    );
  });

  test("the triage tool offers the upstream decision and its fields", () => {
    vi.stubEnv("PI_FEEDBACK_TRIAGE", "1");
    const pi = fakePi(PACKAGES_DIR);
    piFeedback(pi.pi);
    const { properties } = decodeTriageParameters(pi.triageTools[0]?.parameters);
    expect(properties.decision.enum).toContain("upstream");
    expect([properties.package.type, properties.title.type, properties.body.type]).toStrictEqual([
      "string",
      "string",
      "string",
    ]);
  });

  test("the triage tool takes upstream only for a package outside this repository", async () => {
    vi.stubEnv("PI_FEEDBACK_TRIAGE", "1");
    const pi = fakePi(PACKAGES_DIR);
    piFeedback(pi.pi);
    const [tool] = pi.triageTools;
    assert.ok(tool);
    const installed = "@gotgenes/pi-subagents";
    const upstream = {
      decision: "upstream",
      package: installed,
      title: "get_subagent_result fails for an unknown id",
      body: "Steps to reproduce: call get_subagent_result with an unknown id.",
    } as const;
    const fix = { decision: "fix" as const, layer: "test" as const, summary: "s", files: ["a.ts"] };
    const text = async (params: Parameters<typeof tool.execute>[1]) =>
      textOf(await tool.execute("v", params));

    vi.stubEnv("PI_FEEDBACK_TRIAGE_OWNER", installed);
    await expect(tool.execute("v", upstream)).resolves.toMatchObject({
      details: { valid: true, verdict: upstream },
      terminate: true,
    });
    await expect(text(fix)).resolves.toMatch(
      /installed from outside this repository.*return upstream/u,
    );
    await expect(text({ ...upstream, package: "Not A Package" })).resolves.toMatch(
      /^Invalid verdict: package/u,
    );

    vi.stubEnv("PI_FEEDBACK_TRIAGE_OWNER", "pi-claude");
    await expect(text({ ...upstream, package: "pi-claude" })).resolves.toMatch(
      /pi-claude is in this repository/u,
    );
    await expect(tool.execute("v", fix)).resolves.toMatchObject({ details: { valid: true } });
  });
});
