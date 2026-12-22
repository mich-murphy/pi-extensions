import assert from "node:assert/strict";
import { copyFileSync, existsSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { createReadTool } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom, tuples } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { disabledResourceMatcher, pathOpenedByRead } from "../guard";
import type { ResourceMatcher } from "../guard";
import type { ToggleResource, ToggleValue } from "../resources";
import {
  fileChoices,
  fixtureResource,
  fixtureSkill,
  guardCall,
  policyHooks,
  withPolicyDirectory,
} from "./policy-property-fixture";

const values = sampledFrom<ToggleValue>(["enabled", "disabled"]);
const skillLabel = ({ label }: ToggleResource) => `skill "${label}"`;
const includesWhenDisabled = (value: ToggleValue, label: string) =>
  value === "disabled" ? label : undefined;

function drawTree(tc: TestCase, root: string) {
  const depth = tc.draw(integers({ minValue: 2, maxValue: 5 }), "nesting depth");
  const base = join(root, tc.draw(sampledFrom(["outer", "outer space", "outer-é"])));
  const sharedLabel = tc.draw(booleans(), "same display labels");
  const branches = Array.from({ length: depth }, (_, index) =>
    fixtureResource(
      join(base, ...Array.from({ length: index }, (_component, i) => `inner${i}`), "SKILL.md"),
      "skill",
      sharedLabel ? "shared" : `skill${index}`,
    ),
  );
  const statuses = branches.map((_, i) => tc.draw(values, `level ${i}`));
  const ordered = branches
    .map((resource) => ({ resource, rank: tc.draw(integers({ minValue: 0, maxValue: 20 })) }))
    .toSorted((a, b) => a.rank - b.rank)
    .map(({ resource }) => resource);
  const standalone = fixtureResource(join(base, "manual.md"), "skill", "manual");
  const instruction = fixtureResource(
    join(root, "instructions", "AGENTS.md"),
    "instruction",
    "instructions",
  );
  const persisted = join(`${base}-persisted`, "SKILL.md");
  return { base, branches, statuses, ordered, standalone, instruction, persisted };
}

function treeMatcher(tree: ReturnType<typeof drawTree>): ResourceMatcher {
  const choices = fileChoices([
    ...tree.branches.map(({ id }, i) => [id, tree.statuses[i] ?? "enabled"] as const),
    [tree.standalone.id, "enabled"],
    [tree.instruction.id, "disabled"],
    [tree.persisted, "disabled"],
  ]);
  return disabledResourceMatcher(
    [tree.standalone, tree.instruction, ...tree.ordered],
    choices,
    new Set(),
  );
}

const levelLabel = (statuses: ReadonlyArray<ToggleValue>, i: number, resource: ToggleResource) =>
  includesWhenDisabled(statuses[i] ?? "enabled", skillLabel(resource));

const treeLabels = [
  "inner-enabled-outer-disabled",
  "inner-disabled-outer-enabled",
  "standalone-in-disabled",
  "unloaded-persisted-owner",
  "sibling-same-prefix",
] as const;

describe("resource ownership", () => {
  test(
    "nearest loaded skill owns each subtree independently of order and display name",
    async () => {
      await withPolicyDirectory(async (root) =>
        reachRun(propertySettings(100), treeLabels, (tc, hit) => {
          const tree = drawTree(tc, root);
          const matcher = treeMatcher(tree);
          tc.note(`loaded order: ${tree.ordered.map(({ id }) => id).join(", ")}`);
          for (const [i, resource] of tree.branches.entries()) {
            const expected = levelLabel(tree.statuses, i, resource);
            expect(matcher.match(resource.id)).toBe(expected);
            expect(matcher.match(join(dirname(resource.id), "refs/page.md"))).toBe(expected);
          }
          expect(matcher.match(tree.standalone.id)).toBeUndefined();
          expect(matcher.match(`${tree.base}-sibling/refs/page.md`)).toBeUndefined();
          expect(matcher.match(tree.instruction.id)).toBe(tree.instruction.id);
          expect(
            matcher.match(join(dirname(tree.instruction.id), "nested/AGENTS.md")),
          ).toBeUndefined();
          expect(matcher.match(join(dirname(tree.persisted), "refs/page.md"))).toBe(
            `skill "${relative(root, dirname(tree.persisted))}"`,
          );
          hit("sibling-same-prefix");
          hit("unloaded-persisted-owner");
          markTreeReach(tree.statuses, hit);
        }),
      );
    },
    propertyTimeout(5000, 100),
  );
});

function markTreeReach(
  statuses: ReadonlyArray<ToggleValue>,
  hit: (label: (typeof treeLabels)[number]) => void,
) {
  if (statuses[0] === "disabled") {
    hit("standalone-in-disabled");
    if (statuses.slice(1).includes("enabled")) {
      hit("inner-enabled-outer-disabled");
    }
  } else if (statuses.slice(1).includes("disabled")) {
    hit("inner-disabled-outer-enabled");
  }
}

function write(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "fixture");
  return path;
}

function aliasFixture(root: string) {
  const target = fixtureResource(write(join(root, "target space-é/SKILL.md")), "skill", "target");
  const scoped = fixtureResource(write(join(root, "@scoped/SKILL.md")), "skill", "scoped");
  const other = fixtureResource(write(join(root, "other/SKILL.md")), "skill", "other");
  const ref = write(join(dirname(target.id), "refs/info.md"));
  const edge = join(dirname(other.id), "edge.md");
  const directory = join(root, "dir alias");
  const hard = join(root, "hard.md");
  const copy = join(root, "copy.md");
  symlinkSync(ref, edge);
  symlinkSync(dirname(target.id), directory);
  linkSync(target.id, hard);
  copyFileSync(target.id, copy);
  const caseAlias = target.id.replace(/SKILL\.md$/u, "skill.md");
  return {
    target,
    scoped,
    other,
    edge,
    ref,
    directory,
    hard,
    copy,
    caseAlias: existsSync(caseAlias) ? caseAlias : undefined,
  };
}

const aliasLabels = ["symlink-ref", "hardlink-primary", "enabled-alias", "encoded-url"] as const;
const caseLabel = "case-alias";
const unicodeSpace = sampledFrom(["\u00a0", "\u2003", "\u3000"]);

async function matchRead(
  matcher: ResourceMatcher,
  path: string,
  root: string,
): Promise<string | undefined> {
  const opened = await pathOpenedByRead(path, root);

  return opened === undefined ? undefined : matcher.match(opened);
}

function drawSpelling(tc: TestCase, root: string, path: string): string {
  const relativePath = relative(root, path);
  const forms = [
    path,
    pathToFileURL(path).href,
    `./${relativePath}`,
    relativePath.replaceAll(" ", tc.draw(unicodeSpace)),
  ];
  return tc.draw(sampledFrom(forms), "read spelling");
}

function aliasReachLabels(path: string | undefined) {
  return path === undefined ? aliasLabels : ([...aliasLabels, caseLabel] as const);
}

function checkAliasReach(
  path: string | undefined,
  matcher: ResourceMatcher,
  value: ToggleValue,
  expected: string | undefined,
  hit: (label: "enabled-alias" | typeof caseLabel) => void,
) {
  if (value === "enabled") {
    hit("enabled-alias");
  }
  if (path !== undefined) {
    assert.equal(matcher.match(path), expected);
    hit(caseLabel);
  }
}

describe("path aliases", () => {
  test(
    "aliases retain target protection even from inside another enabled skill",
    async () => {
      await withPolicyDirectory(async (root) => {
        const f = aliasFixture(root);
        return reachRun<(typeof aliasLabels)[number] | typeof caseLabel>(
          propertySettings(100),
          aliasReachLabels(f.caseAlias),
          async (tc, hit) => {
            const value = tc.draw(values, "target choice");
            const matcher = disabledResourceMatcher(
              [f.target, f.scoped, f.other],
              fileChoices([
                [f.target.id, value],
                [f.scoped.id, value],
                [f.other.id, "enabled"],
              ]),
              new Set(),
            );
            const expected = includesWhenDisabled(value, skillLabel(f.target));
            const expectedScoped = includesWhenDisabled(value, skillLabel(f.scoped));
            for (const path of [
              f.target.id,
              f.ref,
              f.edge,
              join(f.directory, "refs/info.md"),
              f.hard,
            ]) {
              const spelling = drawSpelling(tc, root, path);
              assert.equal(await matchRead(matcher, spelling, root), expected, path);
            }
            const url = pathToFileURL(f.target.id).href;
            await expect(matchRead(matcher, url, root)).resolves.toBe(expected);
            await expect(matchRead(matcher, "@scoped/SKILL.md", root)).resolves.toBe(
              expectedScoped,
            );
            expect(matcher.match(f.copy)).toBeUndefined();
            hit("encoded-url");
            hit("symlink-ref");
            hit("hardlink-primary");
            checkAliasReach(f.caseAlias, matcher, value, expected, hit);
          },
        );
      });
    },
    propertyTimeout(5000, 100),
  );
});

function routingFixture(root: string) {
  const enabled = fixtureResource(write(join(root, "allow/SKILL.md")), "skill", "allowed-resource");
  const first = fixtureResource(write(join(root, "one/SKILL.md")), "skill", "first-disabled");
  const second = fixtureResource(write(join(root, "two/SKILL.md")), "skill", "second-disabled");
  const alias = join(root, "alias.md");
  symlinkSync(first.id, alias);
  return { enabled, first, second, alias };
}

function drawRoute(tc: TestCase, root: string, f: ReturnType<typeof routingFixture>) {
  const paths = [f.enabled.id, f.first.id, f.second.id, f.alias, join(root, "unrelated")];
  const slots = tc.draw(
    arrays(integers({ minValue: 0, maxValue: 4 }), { maxSize: 6 }),
    "operand slots (enabled, first, second, alias, unknown)",
  );
  const [withBlocks, firstTarget] = tc.draw(
    tuples(booleans(), integers({ minValue: 0, maxValue: 1 })),
  );
  const selected = withBlocks
    ? [0, 1 + firstTarget, 2 - firstTarget, 3, ...slots]
    : [0, 4, ...slots];
  const reader = tc.draw(sampledFrom(["cat", "head -n 2", "sort"]));
  const command = `${reader} ${selected.map((slot) => relative(root, paths[slot] ?? paths[0] ?? root)).join(" ")}`;
  const labels: ReadonlyArray<string | undefined> = [
    undefined,
    skillLabel(f.first),
    skillLabel(f.second),
    skillLabel(f.first),
  ];
  const blocked = [...new Set(selected.flatMap((slot) => labels[slot] ?? []))];
  return { command, blocked };
}

const routeLabels = [
  "main-bash-real-reader",
  "fork-is-main",
  "child-multiple-targets",
  "child-single-target",
  "guarded-read",
  "unrelated-command",
] as const;

function checkShellRoute(
  response: Awaited<ReturnType<ReturnType<typeof guardCall>>>,
  blocked: ReadonlyArray<string>,
  hit: (label: (typeof routeLabels)[number]) => void,
) {
  if (blocked.length === 0) {
    assert.equal(response, undefined);
    return;
  }
  assert.equal(response?.block, true);
  const subject = blocked.length === 1 ? "it" : "them";
  assert.equal(
    response.reason,
    `/skills blocked access to ${blocked.join(", ")}. This command did not run. Continue without ${subject}, do not retry ${subject} with any path or tool, and ask the user for access only if you need ${subject}.`,
  );
  hit(blocked.length === 1 ? "child-single-target" : "child-multiple-targets");
  hit("main-bash-real-reader");
  hit("fork-is-main");
}

describe("tool routing", () => {
  test(
    "only child shell reads and read-tool calls consult policy for their operands",
    async () => {
      await withPolicyDirectory(async (root) => {
        const f = routingFixture(root);
        return reachRun(propertySettings(100), routeLabels, async (tc, hit) => {
          let loads = 0;
          const result = Result.succeed(fileChoices([[f.enabled.id, "enabled"]]));
          const hooks = policyHooks({
            load: () => {
              loads += 1;
              return result;
            },
            set: () => result,
          });
          hooks.prompt(
            {
              systemPrompt: "base",
              systemPromptOptions: {
                cwd: root,
                sections: {},
                skills: [f.enabled, f.first, f.second].map((resource) => fixtureSkill(resource)),
              },
            },
            {
              model: undefined,
              ui: { notify: () => undefined },
              sessionManager: {
                getSessionId: () => "property-routing",
                buildSessionProjection: () => ({ messages: [], entries: [] }),
              },
            },
          );
          try {
            const call = guardCall(root, hooks.tool);
            const child = { parentSession: "offline-parent" };
            const { command, blocked } = drawRoute(tc, root, f);
            const bash = { toolName: "bash", input: { command } };
            const prior = loads;
            await expect(call(bash, null)).resolves.toBeUndefined();
            await expect(
              call(bash, { parentSession: join(root, "fork.jsonl") }),
            ).resolves.toBeUndefined();
            await expect(
              call({ toolName: "bash", input: { command: `wc -l ${f.first.id}` } }, child),
            ).resolves.toBeUndefined();
            const toolName = tc.draw(sampledFrom(["edit", "write", "grep", "find", "ls"]));
            await expect(
              call({ toolName, input: { path: f.alias, command } }, child),
            ).resolves.toBeUndefined();
            expect(loads).toBe(prior);
            const response = await call(bash, child);
            checkShellRoute(response, blocked, hit);
            const read = { toolName: "read", input: { path: f.alias } };
            await expect(call(read, null)).resolves.toMatchObject({ block: true });
            await expect(call(read, child)).resolves.toMatchObject({ block: true });
            hit("guarded-read");
            hit("unrelated-command");
          } finally {
            hooks.close();
          }
        });
      });
    },
    propertyTimeout(5000, 100),
  );
});

const confusables = [
  [" ", "\u00A0", "\u2003", "\u202F", "\u3000"],
  ["'", "\u2019"],
  ["\u00E9", "e\u0301"],
  ["@"],
  ["%20"],
  ["#"],
  ["a"],
  [" AM.", "\u202FAM."],
] as const;

const spelledName = arrays(
  tuples(
    integers({ minValue: 0, maxValue: confusables.length - 1 }),
    integers({ minValue: 0, maxValue: 4 }),
    integers({ minValue: 0, maxValue: 4 }),
  ),
  { minSize: 1, maxSize: 5 },
);

type Spelled = ReadonlyArray<readonly [number, number, number]>;

function spell(name: Spelled, column: 1 | 2): string {
  const text = name
    .map((part) => {
      const forms = confusables[part[0]] ?? ["a"];
      return forms[part[column] % forms.length] ?? "a";
    })
    .join("");
  return `${text}z`;
}

const readForms = ["relative", "dotted", "absolute", "url", "at-prefixed"] as const;

function readInput(root: string, name: string, form: (typeof readForms)[number]): string {
  const path = join(root, name, "SKILL.md");
  return {
    relative: `${name}/SKILL.md`,
    dotted: `./${name}/SKILL.md`,
    absolute: path,
    url: pathToFileURL(path).href,
    "at-prefixed": `@${path}`,
  }[form];
}

async function contentPiReads(root: string, path: string): Promise<string | undefined> {
  try {
    const { content } = await createReadTool(root).execute("oracle", { path });
    return content.map((part) => (part.type === "text" ? part.text : "")).join("");
  } catch {
    return undefined;
  }
}

const readLabels = [
  "opened-as-written",
  "opened-by-another-spelling",
  "disabled-file-refused",
  "enabled-file-opened",
  "enabled-lookalike-beside-disabled",
  "enabled-file-opened-past-a-removed-disabled-one",
  "nothing-opened",
  "removed-disabled-file-refused",
] as const;

type ReadLabel = (typeof readLabels)[number];

function drawReadCase(tc: TestCase, root: string) {
  const name = tc.draw(spelledName, "folder name parts (kind, on disk, as typed)");
  const form = tc.draw(sampledFrom(readForms), "path form");
  const asTyped = tc.draw(
    sampledFrom(["absent", "present", "removed but still disabled"]),
    "folder spelled as typed",
  );
  const typedFile = join(root, spell(name, 2), "SKILL.md");
  const files = [join(root, spell(name, 1), "SKILL.md")];
  if (asTyped === "present") {
    files.push(typedFile);
  }
  const resources: Array<ToggleResource> = [];
  for (const [index, file] of files.entries()) {
    if (!existsSync(file)) {
      write(file);
      writeFileSync(file, `skill-${index}`);
      resources.push(fixtureResource(file, "skill", `skill-${index}`));
    }
  }
  const choices = resources.map(({ id }) => [id, tc.draw(values, "choice")] as const);
  const removed = asTyped === "removed but still disabled" && !existsSync(typedFile);
  const path = readInput(root, spell(name, 2), form);
  tc.note(`read ${JSON.stringify(path)} beside ${JSON.stringify(files)}`);
  return { path, form, typedFile, resources, choices, removed };
}

type ReadCase = ReturnType<typeof drawReadCase>;

function readCaseHooks(root: string, { resources, choices, typedFile, removed }: ReadCase) {
  const state = Result.succeed(
    fileChoices(removed ? [...choices, [typedFile, "disabled"]] : choices),
  );
  const hooks = policyHooks({ load: () => state, set: () => state });
  hooks.prompt(
    {
      systemPrompt: "base",
      systemPromptOptions: {
        cwd: root,
        sections: {},
        skills: resources.map((resource) => fixtureSkill(resource)),
      },
    },
    {
      model: undefined,
      ui: { notify: () => undefined },
      sessionManager: {
        getSessionId: () => "property-read-agreement",
        buildSessionProjection: () => ({ messages: [], entries: [] }),
      },
    },
  );
  return hooks;
}

function shouldRefuse(readCase: ReadCase, opened: string | undefined): boolean {
  const { resources, choices, removed, form } = readCase;
  if (opened === undefined) {
    return removed && form !== "at-prefixed";
  }
  const owner = resources.findIndex(({ label }) => label === opened);
  return choices[owner]?.[1] === "disabled";
}

function readOutcomeLabels(
  { resources, choices, typedFile, removed }: ReadCase,
  opened: string | undefined,
  refused: boolean,
): Array<ReadLabel> {
  if (opened === undefined) {
    return [refused ? "removed-disabled-file-refused" : "nothing-opened"];
  }
  const asWritten = resources.some(({ id, label }) => label === opened && id === typedFile);
  const besideDisabled = choices.some(([, value]) => value === "disabled");
  const outcomes: ReadonlyArray<readonly [ReadLabel, boolean]> = [
    ["disabled-file-refused", refused],
    ["enabled-file-opened", !refused],
    ["opened-as-written", asWritten],
    ["opened-by-another-spelling", !asWritten],
    ["enabled-lookalike-beside-disabled", !refused && besideDisabled],
    ["enabled-file-opened-past-a-removed-disabled-one", !refused && removed],
  ];
  return outcomes.flatMap(([label, reached]) => (reached ? [label] : []));
}

async function driveReadAgreement(root: string, readCase: ReadCase) {
  const hooks = readCaseHooks(root, readCase);
  try {
    const { path } = readCase;
    const opened = await contentPiReads(root, path);
    const refusal = await guardCall(root, hooks.tool)({ toolName: "read", input: { path } }, null);
    return { opened, blocked: refusal?.block ?? false };
  } finally {
    hooks.close();
  }
}

describe("agreement with Pi's read tool", () => {
  test(
    "a read is refused exactly when the file Pi would open is disabled",
    async () => {
      await withPolicyDirectory(async (base) => {
        let run = 0;
        await reachRun(propertySettings(300), readLabels, async (tc, hit) => {
          const root = join(base, `run-${run++}`);
          const readCase = drawReadCase(tc, root);
          const { opened, blocked } = await driveReadAgreement(root, readCase);
          const refused = shouldRefuse(readCase, opened);
          expect(blocked).toBe(refused);
          for (const label of readOutcomeLabels(readCase, opened, refused)) {
            hit(label);
          }
        });
      });
    },
    propertyTimeout(5000, 300),
  );
});
