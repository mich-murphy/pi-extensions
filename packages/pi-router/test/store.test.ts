import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createEditTool } from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { lockSync } from "proper-lockfile";
import { assert, describe, expect, onTestFinished, test, vi } from "vitest";
import { openRouterStore } from "../store.ts";
import type { StoreFailure } from "../store.ts";

const SOURCE = "export default { route: (input) => ({ candidateId: input.defaultCandidateId }) };";
const START = Date.parse("2026-01-01T00:00:00.000Z");
const CHILD_TIMEOUT_MS = 60_000;
const PUBLISHES_PER_PROCESS = 15;
const RULE_SOURCE_LIMIT_BYTES = 262_144;

const catalog = {
  languageModels: new Set(["a/fast", "b/strong"]),
  decisionModels: new Set(["jev"]),
};

const noSettings = { version: 1, fields: [] };
const oneModel = { version: 1, fields: [{ key: "model", label: "Model", kind: "model" }] };

const draft = {
  rule_id: "prefer",
  name: "Prefer",
  description: "Prefers one model.",
  source: SOURCE,
  config_schema: oneModel,
};

const fixed = {
  id: "auto",
  enabled: true,
  routing_rule_kind: "builtin",
  routing_rule_id: "select_fixed_model",
  routing_rule_config: { modelId: "a/fast" },
};

const custom = {
  id: "auto",
  enabled: true,
  routing_rule_kind: "custom",
  routing_rule_id: "prefer",
  routing_rule_config: { model: "a/fast" },
};

const route = { modelId: "a/fast", criteria: "Anything" };

const decision = (routes: ReadonlyArray<unknown>, classifierModel = "jev") => ({
  id: "auto",
  enabled: true,
  routing_rule_kind: "builtin",
  routing_rule_id: "classify_route",
  routing_rule_config: { classifierModel, routes },
});

const PUBLISHER = `
  const [storeUrl, path, name, count] = process.argv.slice(1);
  const { openRouterStore } = await import(storeUrl);
  const store = openRouterStore({
    path,
    now: () => 0,
    catalog: () => ({ languageModels: new Set(), decisionModels: new Set() }),
  });
  process.stdout.write("ready");
  await new Promise((resolve) => process.stdin.once("data", resolve));
  for (let index = 0; index < Number(count); index += 1) {
    const result = await store.publishRule({
      rule_id: "shared", name, description: "d", source: name + index,
      config_schema: { version: 1, fields: [] },
    });
    if (result._tag !== "Success") throw new Error(JSON.stringify(result.failure));
  }
  process.exit(0);
`;

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-router-"));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const path = join(directory, "agent", "pi-router.json");
  let time = START;

  const store = openRouterStore({
    path,
    now: () => {
      time += 1000;

      return time;
    },
    catalog: () => catalog,
  });

  return { path, store };
}

function exists(id: string) {
  return { status: 409, error: "model_exists", id };
}

function ok<A>(result: Result.Result<A, StoreFailure>): A {
  assert(Result.isSuccess(result), JSON.stringify(result));

  return result.success;
}

function failed<A>(result: Result.Result<A, StoreFailure>): StoreFailure {
  assert(Result.isFailure(result), JSON.stringify(result));

  return result.failure;
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

async function withFault<A>(spy: { mockRestore: () => void }, run: () => Promise<A>): Promise<A> {
  try {
    syncBuiltinESMExports();

    return await run();
  } finally {
    spy.mockRestore();
    syncBuiltinESMExports();
  }
}

describe("routing rules", () => {
  test("starts empty without creating a file", () => {
    const { path, store } = fixture();

    expect(ok(store.listRules())).toStrictEqual([]);
    expect(ok(store.listModels())).toStrictEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  test("publishes a version and reads it back", async () => {
    const { store } = fixture();
    const published = ok(await store.publishRule(draft));

    expect(published).toStrictEqual({
      ...draft,
      id: "prefer@1",
      version: 1,
      source_sha256: createHash("sha256").update(SOURCE).digest("hex"),
      created_at: "2026-01-01T00:00:01.000Z",
      active_at: "2026-01-01T00:00:01.000Z",
    });
    expect(ok(store.readRule("prefer"))).toStrictEqual(published);
    expect(ok(store.listRules())).toStrictEqual([published]);
  });

  test("keeps earlier versions unchanged and marks only the newest active", async () => {
    const { store } = fixture();
    const first = ok(await store.publishRule(draft));
    const second = ok(
      await store.publishRule({ ...draft, name: "New", config_schema: noSettings }),
    );

    expect(ok(store.readVersion("prefer", 1))).toStrictEqual({ ...first, active_at: null });
    expect(ok(store.readVersion("prefer", 2))).toStrictEqual(second);
    expect(second.source_sha256).toBe(first.source_sha256);
    const versions = ok(store.listVersions("prefer"));
    expect(versions.map(({ version, active }) => [version, active])).toStrictEqual([
      [2, true],
      [1, false],
    ]);
    const keys = versions.flatMap((version) => Object.keys(version));
    expect(keys).not.toContain("source");
    expect(keys).not.toContain("active_at");
    expect(failed(store.readVersion("prefer", 3))).toStrictEqual({
      status: 404,
      error: "not_found",
      resource: "version",
      id: "prefer@3",
    });
  });

  test("hides a revoked rule, and never reuses the revoked version number", async () => {
    const { store } = fixture();
    ok(await store.publishRule(draft));
    ok(await store.publishRule(draft));
    ok(await store.revokeRule("prefer"));
    const missing = { status: 404, error: "not_found", resource: "rule", id: "prefer" };

    expect(ok(store.listRules())).toStrictEqual([]);
    expect(failed(store.readRule("prefer"))).toStrictEqual(missing);
    expect(failed(store.listVersions("prefer"))).toStrictEqual(missing);
    expect(failed(store.readVersion("prefer", 1))).toStrictEqual(missing);
    expect(failed(await store.revokeRule("prefer"))).toStrictEqual(missing);

    expect(ok(await store.publishRule(draft)).version).toBe(3);
    expect(ok(store.listVersions("prefer")).map(({ version }) => version)).toStrictEqual([3, 1]);
    expect(failed(store.readVersion("prefer", 2)).status).toBe(404);
  });

  test.each([
    ["an uppercase ID", { rule_id: "Prefer" }, "rule_id"],
    ["a 65-character ID", { rule_id: "a".repeat(65) }, "rule_id"],
    ["an ID that ends in a hyphen", { rule_id: "a-" }, "rule_id"],
    ["an empty name", { name: "" }, "name"],
    ["a long name", { name: "x".repeat(121) }, "name"],
    ["a long description", { description: "x".repeat(2001) }, "description"],
    ["an empty source", { source: "" }, "source"],
    ["a source over the limit", { source: "x".repeat(RULE_SOURCE_LIMIT_BYTES + 1) }, "source"],
    [
      "a source over the limit only in bytes",
      { source: "é".repeat(RULE_SOURCE_LIMIT_BYTES / 2 + 1) },
      "source",
    ],
    ["no schema", { config_schema: null }, "config_schema"],
    [
      "a schema that breaks a rule",
      { config_schema: { version: 1, fields: [...oneModel.fields, ...oneModel.fields] } },
      "config_schema.fields[1].key",
    ],
  ])("rejects a draft with %s", async (_name, change, field) => {
    const { path, store } = fixture();
    const failure = failed(await store.publishRule({ ...draft, ...change }));

    expect(failure).toMatchObject({ status: 400, error: "invalid_request", fields: [{ field }] });
    expect(existsSync(path)).toBe(false);
  });

  test("accepts a source of exactly the limit", async () => {
    const { store } = fixture();
    const source = "é".repeat(RULE_SOURCE_LIMIT_BYTES / 2);

    expect(ok(await store.publishRule({ ...draft, source })).source).toBe(source);
  });

  test("erases a deleted version from the file and keeps the earlier one", async () => {
    const { path, store } = fixture();
    ok(await store.publishRule({ ...draft, source: "earlier" }));
    ok(await store.publishRule({ ...draft, source: "pasted-secret" }));
    expect(readFileSync(path, "utf8")).toContain("pasted-secret");
    ok(await store.revokeRule("prefer"));

    expect(readFileSync(path, "utf8")).not.toContain("pasted-secret");
    ok(await store.publishRule(draft));
    expect(ok(store.readVersion("prefer", 1)).source).toBe("earlier");
  });

  test("stores no version field that can be derived", async () => {
    const { path, store } = fixture();
    ok(await store.publishRule(draft));
    const { rule_id, ...content } = draft;

    expect(JSON.parse(readFileSync(path, "utf8"))).toStrictEqual({
      version: 2,
      rewrite_rules: [],
      builtin_priorities: { compact_git_diff: 1, compact_git_status: 2, compact_grep: 3 },
      rules: [{ rule_id, versions: [{ ...content, created_at: "2026-01-01T00:00:01.000Z" }] }],
      virtual_models: [],
    });
  });

  test("accepts a 64-character ID", async () => {
    const { store } = fixture();

    expect(ok(await store.publishRule({ ...draft, rule_id: "a".repeat(64) })).version).toBe(1);
  });

  test("refuses a version that doesn't fit enabled and disabled Virtual models", async () => {
    const { path, store } = fixture();
    ok(await store.publishRule(draft));
    ok(await store.publishRule({ ...draft, rule_id: "other" }));
    ok(await store.createModel({ ...custom, id: "on" }));
    ok(await store.createModel({ ...custom, id: "off", enabled: false }));
    ok(await store.createModel({ ...custom, id: "elsewhere", routing_rule_id: "other" }));
    ok(await store.createModel({ ...fixed, id: "static" }));
    const before = readFileSync(path);
    const fields = [{ field: "model", message: "The rule doesn't declare this key." }];

    expect(failed(await store.publishRule({ ...draft, config_schema: noSettings }))).toStrictEqual({
      status: 409,
      error: "routing_rule_config_incompatible",
      referencing_profiles: [
        { profileId: "on", fields },
        { profileId: "off", fields },
      ],
    });
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(ok(await store.publishRule(draft)).version).toBe(2);
  });

  test("refuses a version whose model setting isn't in the catalog", async () => {
    const { path, store } = fixture();
    const asText = { version: 1, fields: [{ key: "model", label: "Model", kind: "text" }] };
    ok(await store.publishRule({ ...draft, config_schema: asText }));
    ok(await store.createModel({ ...custom, routing_rule_config: { model: "gone/model" } }));
    const before = readFileSync(path);

    expect(failed(await store.publishRule(draft))).toMatchObject({
      status: 409,
      error: "routing_rule_config_incompatible",
      referencing_profiles: [{ profileId: "auto", fields: [{ field: "model" }] }],
    });
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  test("checks disabled models that kept a revoked rule when it's published again", async () => {
    const { store } = fixture();
    ok(await store.publishRule(draft));
    ok(await store.createModel({ ...custom, enabled: false }));
    ok(await store.revokeRule("prefer"));

    expect(failed(await store.publishRule({ ...draft, config_schema: noSettings })).error).toBe(
      "routing_rule_config_incompatible",
    );
    expect(failed(await store.upsertModel("auto", custom))).toMatchObject({
      status: 404,
      resource: "rule",
    });
  });

  test("refuses to revoke a rule that an enabled Virtual model uses", async () => {
    const { store } = fixture();
    ok(await store.publishRule(draft));
    ok(await store.createModel({ ...custom, id: "on" }));
    ok(await store.createModel({ ...custom, id: "off", enabled: false }));

    expect(failed(await store.revokeRule("prefer"))).toStrictEqual({
      status: 409,
      error: "routing_rule_in_use",
      referencing_profiles: ["on"],
    });
    ok(await store.upsertModel("on", { ...custom, id: "on", enabled: false }));
    ok(await store.revokeRule("prefer"));
    expect(ok(store.listModels())).toHaveLength(2);
  });
});

describe("Virtual models", () => {
  test("validates a saved Decision again on activation, but permits deactivation", async () => {
    const { path, store } = fixture();
    const settings = decision([route, { modelId: "b/strong", criteria: "Other" }]);
    ok(await store.createModel(settings));
    const missing = openRouterStore({
      path,
      now: () => START,
      catalog: () => ({ ...catalog, decisionModels: new Set<string>() }),
    });
    expect(ok(await missing.upsertModel("auto", { ...settings, enabled: false })).enabled).toBe(
      false,
    );
    expect(failed(await missing.upsertModel("auto", settings))).toMatchObject({
      error: "invalid_routing_rule_config",
    });
    expect(ok(missing.listModels())).toMatchObject([{ enabled: false }]);
    expect(ok(await store.upsertModel("auto", settings)).enabled).toBe(true);
  });

  test("creates enabled and disabled models with no thinking cap by default", async () => {
    const { store } = fixture();
    const created = ok(await store.createModel(fixed));
    ok(await store.createModel({ ...fixed, id: "off", enabled: false, max_thinking_level: "low" }));

    expect(created).toStrictEqual({ ...fixed, max_thinking_level: null, rewrite_rules: [] });
    expect(ok(store.listModels())).toStrictEqual([
      created,
      { ...fixed, id: "off", enabled: false, max_thinking_level: "low", rewrite_rules: [] },
    ]);
  });

  test("keeps an omitted thinking cap, and clears it with null", async () => {
    const { store } = fixture();
    ok(await store.createModel({ ...fixed, max_thinking_level: "high" }));
    const { id: _id, ...body } = fixed;

    expect(ok(await store.upsertModel("auto", { ...body, enabled: false }))).toStrictEqual({
      ...fixed,
      enabled: false,
      max_thinking_level: "high",
      rewrite_rules: [],
    });
    expect(
      ok(await store.upsertModel("auto", { ...body, max_thinking_level: null })).max_thinking_level,
    ).toBeNull();
  });

  test("still checks changed settings of a saved model against the catalog", async () => {
    const { store } = fixture();
    const saved = ok(await store.createModel(fixed));

    expect(
      failed(await store.upsertModel("auto", { ...fixed, routing_rule_config: { modelId: "no" } })),
    ).toMatchObject({ error: "invalid_routing_rule_config", fields: [{ field: "modelId" }] });
    expect(ok(store.listModels())).toStrictEqual([saved]);
  });

  test("saves only over the model the caller saw", async () => {
    const { store } = fixture();
    const seen = ok(await store.createModel(fixed));
    const newer = ok(await store.upsertModel("auto", { ...fixed, enabled: false }));

    expect(failed(await store.upsertModel("auto", fixed, seen))).toStrictEqual({
      status: 409,
      error: "model_changed",
      id: "auto",
    });
    expect(ok(store.listModels())).toStrictEqual([newer]);
    expect(ok(await store.upsertModel("auto", fixed, newer))).toStrictEqual(seen);
  });

  test("creates a model by upsert, then renames it in place", async () => {
    const { store } = fixture();
    ok(await store.upsertModel("auto", { ...fixed, max_thinking_level: "max" }));
    ok(await store.createModel({ ...fixed, id: "second" }));

    expect(ok(await store.upsertModel("auto", { ...fixed, id: "renamed" }))).toStrictEqual({
      ...fixed,
      id: "renamed",
      max_thinking_level: "max",
      rewrite_rules: [],
    });
    expect(ok(store.listModels()).map(({ id }) => id)).toStrictEqual(["renamed", "second"]);
  });

  test("refuses an ID that another model or provider uses", async () => {
    const { store } = fixture();
    ok(await store.createModel(fixed));
    ok(await store.createModel({ ...fixed, id: "second" }));

    expect(failed(await store.createModel(fixed))).toStrictEqual(exists("auto"));
    expect(failed(await store.createModel({ ...fixed, id: "jev" }))).toStrictEqual(exists("jev"));
    expect(failed(await store.createModel({ ...fixed, id: "a" }))).toStrictEqual(exists("a"));
    expect(failed(await store.upsertModel("jev", { ...fixed, id: "jev" }))).toStrictEqual(
      exists("jev"),
    );
    expect(failed(await store.upsertModel("auto", { ...fixed, id: "second" }))).toStrictEqual(
      exists("second"),
    );
  });

  test("deletes a model, and reports a missing one", async () => {
    const { store } = fixture();
    ok(await store.createModel(fixed));
    ok(await store.deleteModel("auto"));
    const missing = { status: 404, error: "not_found", resource: "model", id: "auto" };

    expect(ok(store.listModels())).toStrictEqual([]);
    expect(failed(await store.deleteModel("auto"))).toStrictEqual(missing);
    expect(failed(await store.upsertModel("auto", { ...fixed, id: "new" }))).toStrictEqual(missing);
  });

  test.each([
    ["Static", fixed],
    ["Decision with 2 routes", decision([route, route])],
    ["Decision with 16 routes", decision(Array.from({ length: 16 }, () => route))],
    [
      "Decision with 1,000-character criteria",
      decision([route, { ...route, criteria: "x".repeat(1000) }]),
    ],
  ])("accepts %s", async (_name, settings) => {
    const { store } = fixture();

    expect(ok(await store.createModel(settings)).routing_rule_config).toStrictEqual(
      settings.routing_rule_config,
    );
  });

  test.each([
    ["an unknown Static model", { ...fixed, routing_rule_config: { modelId: "no" } }, "modelId"],
    ["a missing Static model", { ...fixed, routing_rule_config: {} }, "modelId"],
    [
      "an extra Static setting",
      { ...fixed, routing_rule_config: { modelId: "a/fast", x: 1 } },
      "x",
    ],
    ["settings that aren't an object", { ...fixed, routing_rule_config: [] }, "config"],
    ["an unknown classifier", decision([route, route], "a/fast"), "classifierModel"],
    ["1 route", decision([route]), "routes"],
    ["17 routes", decision(Array.from({ length: 17 }, () => route)), "routes"],
    ["an unknown route model", decision([route, { ...route, modelId: "x" }]), "routes[1].modelId"],
    ["empty criteria", decision([route, { ...route, criteria: "" }]), "routes[1].criteria"],
    [
      "1,001-character criteria",
      decision([route, { ...route, criteria: "x".repeat(1001) }]),
      "routes[1].criteria",
    ],
    ["a wrong custom setting", { ...custom, routing_rule_config: { model: 5 } }, "model"],
  ])("rejects %s", async (_name, settings, field) => {
    const { store } = fixture();
    ok(await store.publishRule(draft));
    const failure = failed(await store.createModel(settings));

    expect(failure).toMatchObject({
      status: 400,
      error: "invalid_routing_rule_config",
      fields: [{ field }],
    });
    expect(ok(store.listModels())).toStrictEqual([]);
  });

  test.each([
    ["a bad ID", { ...fixed, id: "Auto" }, "id"],
    ["no enabled flag", { ...fixed, enabled: undefined }, "enabled"],
    ["an unknown thinking level", { ...fixed, max_thinking_level: "off" }, "max_thinking_level"],
    ["no routing rule", { ...fixed, routing_rule_id: undefined }, "routing_rule_id"],
    ["an unknown built-in rule", { ...fixed, routing_rule_id: "other" }, "routing_rule_id"],
    ["a body that isn't an object", null, "body"],
  ])("rejects a request with %s", async (_name, settings, field) => {
    const { store } = fixture();

    expect(failed(await store.createModel(settings))).toMatchObject({
      status: 400,
      error: "invalid_request",
      fields: [{ field }],
    });
  });

  test("reports a custom rule that isn't published", async () => {
    const { store } = fixture();

    expect(failed(await store.createModel(custom))).toStrictEqual({
      status: 404,
      error: "not_found",
      resource: "rule",
      id: "prefer",
    });
  });
});

describe("router data file", () => {
  test("opens format 1 with its models and routing rules intact, then writes format 2", async () => {
    const { path, store } = fixture();
    const saved = { ...custom, max_thinking_level: null };
    const { rule_id, ...version } = draft;
    const document = {
      version: 1,
      rules: [{ rule_id, versions: [{ ...version, created_at: new Date(START).toISOString() }] }],
      virtual_models: [saved],
    };
    const content = `${JSON.stringify(document, null, 2)}\n`;
    write(path, content);

    expect(ok(store.listModels())).toStrictEqual([{ ...saved, rewrite_rules: [] }]);
    expect(ok(store.readRule(rule_id))).toMatchObject({ ...draft, version: 1 });
    expect(readFileSync(path, "utf8")).toBe(content);
    ok(await store.upsertModel(saved.id, { ...custom, enabled: false }));
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      ...document,
      version: 2,
      virtual_models: [{ ...saved, enabled: false, rewrite_rules: [] }],
      rewrite_rules: [],
    });
    expect(ok(store.readRule(rule_id))).toMatchObject({ ...draft, version: 1 });
  });

  test("is readable only by its owner and leaves no other files", async () => {
    const { path, store } = fixture();
    ok(await store.publishRule(draft));
    fs.chmodSync(path, 0o644);
    ok(await store.publishRule(draft));

    expect(statSync(path).mode % 0o1000).toBe(0o600);
    expect(readdirSync(dirname(path))).toStrictEqual(["pi-router.json"]);
  });

  test.each([
    ["cut off", '{"version":1,"rules":[', "corrupt"],
    ["empty", "", "corrupt"],
    ["the wrong shape", '{"version":1,"rules":{}}', "corrupt"],
    [
      "using one rule ID twice",
      '{"version":1,"rules":[{"rule_id":"a","versions":[]},{"rule_id":"a","versions":[]}],"virtual_models":[]}',
      "corrupt",
    ],
    ["from a newer format", '{"version":3,"anything":true}', "newer_format"],
  ])("is never overwritten when it's %s", async (_name, content, reason) => {
    const { path, store } = fixture();
    write(path, content);

    const failures = [
      failed(store.listRules()),
      failed(await store.publishRule(draft)),
      failed(await store.createModel(fixed)),
      failed(await store.deleteModel("auto")),
    ];

    for (const failure of failures) {
      expect(failure).toMatchObject({ status: 503, error: "store_unavailable", reason });
      expect(failure).toHaveProperty("message", expect.stringContaining(path));
    }

    expect(readFileSync(path, "utf8")).toBe(content);
    expect(readdirSync(dirname(path))).toStrictEqual(["pi-router.json"]);
  });

  test.each([
    ["an existing file", "router.json"],
    ["a file that doesn't exist yet", "other.json"],
  ])("stays a symlink to %s, which gets the change", async (_name, existing) => {
    const { path, store } = fixture();
    const target = join(dirname(path), "..", "dotfiles", "router.json");
    const link = "../dotfiles/router.json";
    write(join(dirname(target), existing), '{"version":1,"rules":[],"virtual_models":[]}');
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(link, path);
    ok(await store.publishRule(draft));

    expect(readlinkSync(path)).toBe(link);
    expect(readFileSync(target, "utf8")).toContain("prefer");
    expect(ok(store.readRule("prefer")).version).toBe(1);
    expect(readdirSync(dirname(path))).toStrictEqual(["pi-router.json"]);
  });

  test("keeps the original target when a settings link changes during the lock wait", async () => {
    const { path, store } = fixture();
    ok(await store.createModel(fixed));
    const initial = join(dirname(path), "initial.json");
    const replacement = join(dirname(path), "replacement.json");
    fs.renameSync(path, initial);
    symlinkSync(initial, path);
    write(replacement, readFileSync(initial, "utf8").replace('"auto"', '"other"'));
    const release = lockSync(initial, { realpath: false });
    const publishing = store.publishRule(draft);
    rmSync(path);
    symlinkSync(replacement, path);
    release();
    ok(await publishing);

    expect(ok(store.listModels())).toMatchObject([{ id: "other" }]);
    expect(readFileSync(replacement, "utf8")).not.toContain('"prefer"');
    expect(readFileSync(initial, "utf8")).toContain('"prefer"');
    expect(readFileSync(initial, "utf8")).toContain('"auto"');
  });

  test("publishing and Pi edit preserve both changes when edit already read the file", async () => {
    const { path, store } = fixture();
    ok(await store.createModel(fixed));
    const reading = Promise.withResolvers<undefined>();
    const writing = Promise.withResolvers<undefined>();
    const editTool = createEditTool(dirname(path), {
      operations: {
        access: async () => undefined,
        readFile: async (file) => {
          const snapshot = readFileSync(file);
          reading.resolve(undefined);
          await writing.promise;
          return snapshot;
        },
        writeFile: async (file, text) => {
          writeFileSync(file, text);
        },
      },
    });
    const editing = editTool.execute("edit", {
      path,
      edits: [{ oldText: '"id": "auto"', newText: '"id": "edited"' }],
    });
    await reading.promise;
    const publishing = store.publishRule(draft);
    const release = setTimeout(writing.resolve, 250, undefined);
    try {
      await publishing.then((result) => {
        writing.resolve(undefined);
        return result;
      });
      await editing;
    } finally {
      clearTimeout(release);
    }
    ok(await publishing);

    expect(ok(store.listModels())).toMatchObject([{ id: "edited" }]);
    expect(ok(store.listRules())).toMatchObject([{ rule_id: "prefer" }]);
  });

  test("reports a symlink that points to itself", async () => {
    const { path, store } = fixture();
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync("pi-router.json", path);

    expect(failed(await store.publishRule(draft))).toMatchObject({ status: 503, reason: "io" });
  });

  test("survives a write that stops partway", async () => {
    const { path, store } = fixture();
    ok(await store.publishRule(draft));
    const before = readFileSync(path);
    const realWrite = fs.writeFileSync;
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementationOnce((target) => {
      realWrite(target, '{"version":1,"rules":[');
      throw Object.assign(new Error("disk full"), { code: "ENOSPC", syscall: "write" });
    });

    const failure = await withFault(spy, async () => failed(await store.publishRule(draft)));

    expect(failure).toMatchObject({ status: 503, reason: "io" });
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(readdirSync(dirname(path))).toStrictEqual(["pi-router.json"]);
    expect(ok(await store.publishRule(draft)).version).toBe(2);
  });

  test("survives a failed replace", async () => {
    const { path, store } = fixture();
    ok(await store.publishRule(draft));
    const before = readFileSync(path);
    const spy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("I/O error"), { code: "EIO", syscall: "rename" });
    });

    const failure = await withFault(spy, async () => failed(await store.publishRule(draft)));

    expect(failure).toMatchObject({ status: 503, reason: "io" });
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(readdirSync(dirname(path))).toStrictEqual(["pi-router.json"]);
  });

  test("reports a lock that another session keeps", async () => {
    const { path, store } = fixture();
    ok(await store.publishRule(draft));
    const release = lockSync(path, { realpath: false });

    try {
      expect(failed(await store.publishRule(draft))).toMatchObject({
        status: 503,
        reason: "locked",
      });
      expect(ok(store.readRule("prefer")).version).toBe(1);
    } finally {
      release();
    }
  }, 20_000);

  test(
    "keeps every version when two processes publish at once",
    async () => {
      const { path, store } = fixture();
      const storeUrl = new URL("../store.ts", import.meta.url).href;
      const children = ["left", "right"].map((name) =>
        spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            PUBLISHER,
            storeUrl,
            path,
            name,
            String(PUBLISHES_PER_PROCESS),
          ],
          { stdio: ["pipe", "pipe", "inherit"] },
        ),
      );
      const exits = children.map(async (child) => once(child, "exit"));

      await Promise.all(children.map(async (child) => once(child.stdout, "data")));

      for (const child of children) {
        child.stdin.write("go");
      }

      await expect(Promise.all(exits)).resolves.toStrictEqual([
        [0, null],
        [0, null],
      ]);
      const versions = ok(store.listVersions("shared"));
      const total = 2 * PUBLISHES_PER_PROCESS;

      expect(versions.map(({ version }) => version)).toStrictEqual(
        Array.from({ length: total }, (_, index) => total - index),
      );
      expect(new Set(versions.map((version) => version.source_sha256)).size).toBe(total);
    },
    CHILD_TIMEOUT_MS,
  );
});

const rewrite = {
  rule_id: "shorten",
  name: "Shorten",
  description: "Shortens text.",
  source: "export default { rewrite() { return { systemPrompt: '' }; } };",
};
const selection = { kind: "custom", rule_id: rewrite.rule_id } as const;

describe("rewrite selections", () => {
  test("starts with no rules and does not select a rule on publish", async () => {
    const { store } = fixture();
    expect(ok(await store.createModel(fixed)).rewrite_rules).toStrictEqual([]);
    ok(await store.publishRewrite({ ...rewrite, priority: 1 }));
    expect(ok(store.listModels()).map(({ rewrite_rules }) => rewrite_rules)).toStrictEqual([[]]);
  });

  test("accepts eight selections and refuses nine", async () => {
    const { store } = fixture();
    const selections = await Promise.all(
      Array.from({ length: 9 }, async (_, index) => {
        const rule = ok(
          await store.publishRewrite({ ...rewrite, rule_id: `shorten-${index}`, priority: index }),
        );

        return { kind: "custom", rule_id: rule.rule_id };
      }),
    );
    expect(
      ok(await store.createModel({ ...fixed, rewrite_rules: selections.slice(0, 8) })),
    ).toMatchObject({ rewrite_rules: selections.slice(0, 8) });
    expect(
      failed(await store.upsertModel(fixed.id, { ...fixed, rewrite_rules: selections })),
    ).toMatchObject({ status: 400, fields: [{ field: "rewrite_rules" }] });
  });

  test("persists selections, preserves omission, and clears on an empty list", async () => {
    const { store } = fixture();
    ok(await store.publishRewrite({ ...rewrite, priority: 1 }));
    const chosen = [selection, { kind: "builtin", rule_id: "compact_grep" }];
    ok(await store.createModel({ ...fixed, rewrite_rules: chosen }));
    expect(ok(store.listModels())).toMatchObject([{ rewrite_rules: chosen }]);
    ok(await store.upsertModel(fixed.id, { ...fixed, max_thinking_level: "low" }));
    expect(ok(store.listModels())).toMatchObject([
      { rewrite_rules: chosen, max_thinking_level: "low" },
    ]);
    ok(await store.upsertModel(fixed.id, { ...fixed, rewrite_rules: [] }));
    expect(ok(store.listModels())).toMatchObject([{ rewrite_rules: [] }]);
  });

  test("refuses duplicate selections", async () => {
    const { store } = fixture();
    ok(await store.publishRewrite({ ...rewrite, priority: 1 }));
    expect(
      failed(await store.createModel({ ...fixed, rewrite_rules: [selection, { ...selection }] })),
    ).toMatchObject({ status: 400, fields: [{ field: "rewrite_rules" }] });
  });

  test("refuses missing selections and enabling a model with a revoked selection", async () => {
    const { store } = fixture();
    const settings = { ...fixed, enabled: false, rewrite_rules: [selection] };
    const failure = { status: 400, fields: [{ field: "rewrite_rules" }] };
    expect(failed(await store.createModel(settings))).toMatchObject(failure);
    expect(failed(await store.upsertModel(fixed.id, settings))).toMatchObject(failure);
    ok(await store.publishRewrite({ ...rewrite, priority: 1 }));
    ok(await store.createModel(settings));
    ok(await store.revokeRewrite(rewrite.rule_id));
    expect(failed(await store.upsertModel(fixed.id, { ...fixed, enabled: true }))).toMatchObject(
      failure,
    );
  });
});

describe("rewrite rule IDs and priorities", () => {
  test.each([-2_147_483_648, 2_147_483_647])(
    "accepts signed 32-bit priority %s",
    async (priority) => {
      const { store } = fixture();
      expect(ok(await store.publishRewrite({ ...rewrite, priority })).priority).toBe(priority);
    },
  );

  test.each([-2_147_483_649, 2_147_483_648, 0.5])(
    "rejects out-of-range or fractional priority %s",
    async (priority) => {
      const { store } = fixture();
      expect(failed(await store.publishRewrite({ ...rewrite, priority }))).toMatchObject({
        status: 400,
        fields: [{ field: "priority" }],
      });
    },
  );

  test("keeps the same priority for subsequent versions when omitted", async () => {
    const { store } = fixture();
    ok(await store.publishRewrite({ ...rewrite, priority: -13 }));
    expect(ok(await store.publishRewrite(rewrite))).toMatchObject({ version: 2, priority: -13 });
  });

  test.each(["a", "0-1", `a${"-".repeat(62)}0`])("accepts custom rule ID %s", async (rule_id) => {
    const { store } = fixture();
    expect(ok(await store.publishRewrite({ ...rewrite, rule_id, priority: 1 })).rule_id).toBe(
      rule_id,
    );
  });

  test.each([
    "",
    "-a",
    "a-",
    "A",
    "a_b",
    "a/b",
    "a".repeat(65),
    "compact_git_diff",
    "compact_git_status",
    "compact_grep",
  ])("rejects invalid or reserved custom rule ID %s", async (rule_id) => {
    const { store } = fixture();
    expect(failed(await store.publishRewrite({ ...rewrite, rule_id, priority: 1 }))).toMatchObject({
      status: 400,
      fields: [{ field: "rule_id" }],
    });
  });
});
