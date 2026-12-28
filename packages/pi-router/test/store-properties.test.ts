import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, composite, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { openRouterStore } from "../store.ts";
import type { RouterStore, StoreFailure } from "../store.ts";

const RULES = ["one", "two"];
const MODELS = ["alpha", "beta", "gamma"];
const LEVELS = [null, "low", "max"] as const;
const STEPS = 20;

const SHAPES = [
  { fields: [], config: {} },
  { fields: [{ key: "n", label: "N", kind: "number" }], config: { n: 1 } },
  { fields: [{ key: "n", label: "N", kind: "text" }], config: { n: "x" } },
] as const;

const LABELS = [
  "published over an earlier version",
  "published after a revoke",
  "incompatible publish",
  "revoked",
  "revoke refused",
  "rule not found",
  "created",
  "model exists",
  "invalid settings",
  "cap kept",
  "renamed",
  "model not found",
  "deleted",
] as const;

const REFUSAL_LABELS = ["only disabled models", "several models"] as const;

type Label = (typeof LABELS)[number];
type Level = (typeof LEVELS)[number];
type RuleModel = { sources: Array<string>; revoked: Set<number>; active: number; shape: number };

type Saved = {
  readonly id: string;
  readonly rule: string;
  readonly shape: number;
  readonly enabled: boolean;
  readonly level: Level;
};

type Body = {
  readonly id: string | undefined;
  readonly rule: string;
  readonly shape: number;
  readonly enabled: boolean;
  readonly level: Level | undefined;
};

const shapes = integers({ minValue: 0, maxValue: SHAPES.length - 1 });

const bodies = composite((tc): Body => ({
  id: tc.draw(sampledFrom([undefined, ...MODELS]), "new id"),
  rule: tc.draw(sampledFrom(RULES), "rule"),
  shape: tc.draw(shapes, "shape"),
  enabled: tc.draw(booleans(), "enabled"),
  level: tc.draw(sampledFrom([undefined, ...LEVELS]), "level"),
}));

function draftOf(rule: string, source: string, shape: number) {
  return {
    rule_id: rule,
    name: rule,
    description: "d",
    source,
    config_schema: { version: 1, fields: SHAPES[shape]?.fields },
  };
}

function requestOf(body: Body) {
  return {
    ...(body.id === undefined ? null : { id: body.id }),
    ...(body.level === undefined ? null : { max_thinking_level: body.level }),
    enabled: body.enabled,
    routing_rule_kind: "custom",
    routing_rule_id: body.rule,
    routing_rule_config: SHAPES[body.shape]?.config,
  };
}

function storedOf(saved: Saved) {
  return {
    id: saved.id,
    max_thinking_level: saved.level,
    rewrite_rules: [],
    enabled: saved.enabled,
    routing_rule_kind: "custom",
    routing_rule_id: saved.rule,
    routing_rule_config: SHAPES[saved.shape]?.config,
  };
}

function outcome(result: Result.Result<unknown, StoreFailure>): string {
  if (Result.isSuccess(result)) {
    return "ok";
  }

  const { failure } = result;

  if (failure.error === "not_found") {
    return `${failure.resource} not found`;
  }

  return "referencing_profiles" in failure
    ? `${failure.error}: ${failure.referencing_profiles
        .map((profile) => (typeof profile === "string" ? profile : profile.profileId))
        .join(",")}`
    : failure.error;
}

function openIn(directory: string): { readonly path: string; readonly store: RouterStore } {
  const path = join(directory, "pi-router.json");
  let time = 0;

  const store = openRouterStore({
    path,
    now: () => {
      time += 1;

      return time;
    },
    catalog: () => ({ languageModels: new Set(), decisionModels: new Set() }),
  });

  return { path, store };
}

async function inDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "pi-router-"));

  try {
    await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

class Driver {
  readonly rules = new Map<string, RuleModel>();
  models: ReadonlyArray<Saved> = [];

  constructor(
    readonly store: RouterStore,
    readonly hit: Hit<Label>,
  ) {}

  active(rule: string): RuleModel | undefined {
    const saved = this.rules.get(rule);

    return saved === undefined || saved.active === 0 ? undefined : saved;
  }

  async publish(rule: string, source: string, shape: number): Promise<void> {
    const actual = outcome(await this.store.publishRule(draftOf(rule, source, shape)));
    const unfit = this.models.filter((model) => model.rule === rule && model.shape !== shape);

    if (unfit.length > 0) {
      const ids = unfit.map(({ id }) => id).join(",");
      assert.equal(actual, `routing_rule_config_incompatible: ${ids}`);
      this.hit("incompatible publish");
      return;
    }

    assert.equal(actual, "ok");
    const saved = this.rules.get(rule) ?? { sources: [], revoked: new Set(), active: 0, shape };

    if (saved.sources.length > 0) {
      this.hit(
        saved.active === 0 ? "published after a revoke" : "published over an earlier version",
      );
    }

    const sources = [...saved.sources, source];
    this.rules.set(rule, { ...saved, sources, active: sources.length, shape });
  }

  async revoke(rule: string): Promise<void> {
    const actual = outcome(await this.store.revokeRule(rule));
    const saved = this.active(rule);

    if (saved === undefined) {
      assert.equal(actual, "rule not found");
      this.hit("rule not found");
      return;
    }

    const users = this.models.filter((model) => model.rule === rule && model.enabled);

    if (users.length > 0) {
      assert.equal(actual, `routing_rule_in_use: ${users.map(({ id }) => id).join(",")}`);
      this.hit("revoke refused");
      return;
    }

    assert.equal(actual, "ok");
    saved.revoked.add(saved.active);
    saved.active = 0;
    this.hit("revoked");
  }

  refusal(body: Body): string | undefined {
    const rule = this.active(body.rule);

    if (rule === undefined) {
      return "rule not found";
    }

    return rule.shape === body.shape ? undefined : "invalid_routing_rule_config";
  }

  async create(id: string, body: Body): Promise<void> {
    const actual = outcome(await this.store.createModel(requestOf({ ...body, id })));

    if (this.models.some((model) => model.id === id)) {
      assert.equal(actual, "model_exists");
      this.hit("model exists");
      return;
    }

    this.save(actual, body, { ...body, id, level: body.level ?? null }, undefined);
  }

  async upsert(id: string, body: Body): Promise<void> {
    const actual = outcome(await this.store.upsertModel(id, requestOf(body)));
    const existing = this.models.find((model) => model.id === id);
    const target = body.id ?? id;

    if (target !== id && existing === undefined) {
      assert.equal(actual, "model not found");
      this.hit("model not found");
      return;
    }

    if (target !== id && this.models.some((model) => model.id === target)) {
      assert.equal(actual, "model_exists");
      return;
    }

    const level = body.level === undefined ? (existing?.level ?? null) : body.level;
    this.save(actual, body, { ...body, id: target, level }, existing);
  }

  save(actual: string, body: Body, next: Saved, existing: Saved | undefined): void {
    const refusal = this.refusal(body);
    assert.equal(actual, refusal ?? "ok");

    if (refusal !== undefined) {
      this.hit(refusal === "rule not found" ? "rule not found" : "invalid settings");
      return;
    }

    this.models =
      existing === undefined
        ? [...this.models, next]
        : this.models.map((model) => (model === existing ? next : model));
    this.reached(body, next, existing);
  }

  reached(body: Body, next: Saved, existing: Saved | undefined): void {
    if (existing === undefined) {
      this.hit("created");
      return;
    }

    if (body.level === undefined && existing.level !== null) {
      this.hit("cap kept");
    }

    if (next.id !== existing.id) {
      this.hit("renamed");
    }
  }

  async remove(id: string): Promise<void> {
    const actual = outcome(await this.store.deleteModel(id));
    const known = this.models.some((model) => model.id === id);
    assert.equal(actual, known ? "ok" : "model not found");
    this.models = this.models.filter((model) => model.id !== id);
    this.hit(known ? "deleted" : "model not found");
  }

  check(): void {
    const models = this.store.listModels();
    assert(Result.isSuccess(models));
    assert.deepEqual(models.success, this.models.map(storedOf));

    const listed = this.store.listRules();
    assert(Result.isSuccess(listed));
    assert.deepEqual(
      listed.success.map((rule) => rule.rule_id),
      [...this.rules.keys()].filter((rule) => this.active(rule) !== undefined),
    );

    for (const rule of RULES) {
      this.checkRule(rule);
    }
  }

  checkRule(rule: string): void {
    const saved = this.active(rule);
    const versions = this.store.listVersions(rule);

    if (saved === undefined) {
      assert.equal(outcome(versions), "rule not found");
      assert.equal(outcome(this.store.readRule(rule)), "rule not found");
      assert.equal(outcome(this.store.readVersion(rule, 1)), "rule not found");
      return;
    }

    assert(Result.isSuccess(versions));
    const visible = saved.sources
      .map((source, index) => ({ source, version: index + 1 }))
      .filter(({ version }) => !saved.revoked.has(version));
    assert.deepEqual(
      versions.success.map(({ version, active }) => ({ version, active })),
      visible.map(({ version }) => ({ version, active: version === saved.active })).toReversed(),
    );

    for (const [index, source] of saved.sources.entries()) {
      this.checkVersion(rule, saved, index + 1, source);
    }
  }

  checkVersion(rule: string, saved: RuleModel, version: number, source: string): void {
    const read = this.store.readVersion(rule, version);

    if (saved.revoked.has(version)) {
      assert.equal(outcome(read), "version not found");
      return;
    }

    assert(Result.isSuccess(read));
    assert.equal(read.success.source, source);
    assert.equal(read.success.active_at !== null, version === saved.active);
  }
}

const rule = (tc: TestCase) => tc.draw(sampledFrom(RULES), "rule id");
const model = (tc: TestCase) => tc.draw(sampledFrom(MODELS), "model id");

const machine: stateful.StateMachine<Driver> = {
  rules: {
    publish: async (tc, driver) => {
      const source = tc.draw(sampledFrom(["a", "b", "c"]), "source");
      await driver.publish(rule(tc), source, tc.draw(shapes, "shape"));
    },
    revoke: async (tc, driver) => {
      await driver.revoke(rule(tc));
    },
    create: async (tc, driver) => {
      await driver.create(model(tc), tc.draw(bodies, "body"));
    },
    upsert: async (tc, driver) => {
      await driver.upsert(model(tc), tc.draw(bodies, "body"));
    },
    remove: async (tc, driver) => {
      await driver.remove(model(tc));
    },
  },
  invariants: {
    readsMatchTheModel: {
      alwaysCheck: true,
      check: (_tc, driver) => {
        driver.check();
      },
    },
  },
};

async function refuseIncompatible(
  tc: TestCase,
  hit: Hit<(typeof REFUSAL_LABELS)[number]>,
): Promise<void> {
  const shape = tc.draw(shapes, "saved shape");
  const next = tc.draw(shapes, "published shape");
  tc.assume(shape !== next);
  const enabled = tc.draw(arrays(booleans(), { minSize: 1, maxSize: 3 }), "enabled");

  await inDirectory(async (directory) => {
    const { path, store } = openIn(directory);
    assert.equal(outcome(await store.publishRule(draftOf("one", "a", shape))), "ok");
    const ids = MODELS.slice(0, enabled.length);

    for (const [index, id] of ids.entries()) {
      const body = { id, rule: "one", shape, enabled: enabled[index] === true, level: null };
      assert.equal(outcome(await store.createModel(requestOf(body))), "ok");
    }

    const before = readFileSync(path);
    const result = await store.publishRule(draftOf("one", "b", next));

    assert.equal(outcome(result), `routing_rule_config_incompatible: ${ids.join(",")}`);
    assert.ok(readFileSync(path).equals(before), "the file changed");
    assert.deepEqual(readdirSync(directory), ["pi-router.json"]);

    if (!enabled.includes(true)) {
      hit("only disabled models");
    }

    if (ids.length > 1) {
      hit("several models");
    }
  });
}

describe("store properties", () => {
  test(
    "every read and failure matches a simple model across random operations",
    async () => {
      const hits = await reachRun(propertySettings(), LABELS, async (tc, hit) => {
        await inDirectory(async (directory) => {
          const driver = new Driver(openIn(directory).store, hit);
          await stateful.runAsync(tc, machine, driver, { stepCount: STEPS });
        });
      });

      expect(hits.size).toBe(LABELS.length);
    },
    propertyTimeout(120_000),
  );

  test(
    "an incompatible publish names every affected model and leaves the file byte-identical",
    async () => {
      const hits = await reachRun(propertySettings(100), REFUSAL_LABELS, async (tc, hit) => {
        await refuseIncompatible(tc, hit);
      });

      expect(hits.size).toBe(REFUSAL_LABELS.length);
    },
    propertyTimeout(60_000, 100),
  );
});
