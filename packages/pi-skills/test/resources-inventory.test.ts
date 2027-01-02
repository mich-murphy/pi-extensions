import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { resourcePathId } from "../resource-path.ts";
import { ResourcePolicy, toggleResources } from "../resources.ts";
import type { ToggleResource } from "../resources.ts";
import {
  linkedWorktree,
  mainCheckout,
  patchEnvironment,
  workspace,
  writeSkill,
} from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import { promptOptions, skill } from "./support/inputs.ts";
import { MemoryStore, overrides } from "./support/store.ts";

const editable = "editable";

function contents(rows: ReadonlyArray<ToggleResource>) {
  return rows.map(({ id, kind, origin, label, description, editability }) => [
    id,
    kind,
    origin,
    label,
    description,
    editability,
  ]);
}

describe("Managed resource inventory", () => {
  test("orders instructions by discovery and skills by trimmed name and path, keeping the first row for each path", () => {
    using w = workspace();
    const work = join(w.cwd, "work");
    const cwd = join(work, "project", "src");
    const repository = mainCheckout(work);
    const global = join(w.agentDir, "AGENTS.md");
    const outer = join(work, "AGENTS.md");
    const inner = join(work, "project", "CLAUDE.md");
    const alpha = join(w.agentDir, "skills", "alpha", "SKILL.md");
    const zeta = join(w.home, ".agents", "skills", "zeta", "SKILL.md");
    const deploy = join(cwd, "deploy", "SKILL.md");
    const another = join(cwd, "another", "SKILL.md");
    const outerInstruction = { path: "../../AGENTS.md", content: "# Work rules\n" };
    const globalInstruction = { path: global, content: "# Personal rules\n" };
    const innerInstruction = { path: "../CLAUDE.md", content: "## Project rules\n" };
    const rows = toggleResources(
      promptOptions(cwd, {
        contextFiles: [
          outerInstruction,
          globalInstruction,
          innerInstruction,
          { path: outer, content: "# Wrong duplicate heading\n" },
          { path: join(w.agentDir, "nested", "AGENTS.md"), content: "# Too deep\n" },
          { path: join(work, "sibling", "AGENTS.md"), content: "# Unrelated\n" },
        ],
        skills: [
          skill(deploy, { name: " deploy ", description: "Deploy safely" }),
          skill(zeta, { description: "Zeta from home", sourceInfo: { scope: "user" } }),
          skill(inner, { name: "aaa", description: "Not an instruction" }),
          skill(alpha, {
            name: " alpha ",
            description: "Alpha from Pi",
            sourceInfo: { scope: "user" },
          }),
          skill(another, {
            name: "deploy",
            description: "Manual deployment",
            disableModelInvocation: true,
          }),
        ],
      }),
      new Set(),
    );
    expect(contents(rows)).toStrictEqual([
      [global, "instruction", "global", "AGENTS.md", "Personal rules", editable],
      [alpha, "skill", "global", "alpha", "Alpha from Pi", editable],
      [zeta, "skill", "global", "zeta", "Zeta from home", editable],
      [outer, "instruction", "project", "AGENTS.md", "Work rules", editable],
      [inner, "instruction", "project", "project/CLAUDE.md", "Project rules", editable],
      [another, "skill", "project", "deploy", "Manual deployment", "manual-only"],
      [deploy, "skill", "project", "deploy", "Deploy safely", editable],
    ]);
    const reordered = toggleResources(
      promptOptions(cwd, {
        contextFiles: [innerInstruction, globalInstruction, outerInstruction],
      }),
      new Set(),
    );
    expect(reordered.map(({ id }) => id)).toStrictEqual([global, inner, outer]);
    const defaults = new ResourcePolicy(overrides());
    expect(rows.map((row) => defaults.value(row))).toStrictEqual([
      "enabled",
      "enabled",
      "enabled",
      "enabled",
      "enabled",
      "disabled",
      "disabled",
    ]);
    const policy = new ResourcePolicy(
      overrides(
        [[alpha, "disabled"]],
        new Map([
          [
            repository,
            new Map([
              ["AGENTS.md", "disabled"],
              ["project/src/deploy/SKILL.md", "enabled"],
            ]),
          ],
        ]),
      ),
    );
    expect(rows.map((row) => policy.value(row))).toStrictEqual([
      "enabled",
      "disabled",
      "enabled",
      "disabled",
      "enabled",
      "disabled",
      "enabled",
    ]);
  });

  test.each([
    [
      "forward",
      "slice",
      false,
      "editable",
      ["enabled", "enabled", "disabled", "disabled", "disabled", "disabled"],
      ["enabled", "enabled", "enabled", "enabled", "enabled", "enabled"],
    ],
    [
      "reverse",
      "toReversed",
      true,
      "manual-only",
      ["disabled", "enabled", "disabled", "disabled", "disabled", "disabled"],
      ["disabled", "enabled", "enabled", "enabled", "disabled", "enabled"],
    ],
  ] as const)(
    "manages only top-level owned skills in %s order and honors the invocation flag",
    (_order, method, manual, editability, defaults, enabled) => {
      using w = workspace();
      const research = join(w.agentDir, "skills", "research", "SKILL.md");
      const managed = join(w.home, ".agents", "skills", "managed", "SKILL.md");
      const businesscraft = join(w.cwd, ".claude", "skills", "businesscraft-design", "SKILL.md");
      const extra = join(w.cwd, ".codex", "skills", "extra", "SKILL.md");
      const manualProject = join(w.cwd, "manual", "SKILL.md");
      const native = join(w.cwd, "native", "SKILL.md");
      const skills = [
        skill(managed, { name: "shared", sourceInfo: { scope: "user" } }),
        skill(native, { name: "shared" }),
        skill(`${w.cwd}/native/ignored/../SKILL.md`, { name: "shared" }),
        skill(research, { disableModelInvocation: manual, sourceInfo: { scope: "user" } }),
        skill(businesscraft),
        skill(`${w.cwd}/.codex/skills/extra/ignored/../SKILL.md`, {
          name: "extra",
          sourceInfo: { scope: "temporary" },
        }),
        skill(manualProject, { disableModelInvocation: manual }),
        skill(join(w.cwd, "package", "SKILL.md"), {
          sourceInfo: { scope: "project", origin: "package" },
        }),
        skill(join(w.agentDir, "skills", "user-package", "SKILL.md"), {
          sourceInfo: { scope: "user", origin: "package" },
        }),
        skill(join(w.cwd, "foreign", "SKILL.md"), { sourceInfo: { scope: "temporary" } }),
        skill(join(w.cwd, "cli", "SKILL.md"), {
          sourceInfo: { source: "cli", scope: "temporary" },
        }),
        skill(join(w.agentDir, "extensions", "example", "skill", "SKILL.md"), {
          sourceInfo: { scope: "user" },
        }),
      ];
      const contributed = overrides([[extra, "enabled"]]);
      const rows = toggleResources(
        promptOptions(w.cwd, { skills: skills[method]() }),
        new Set(contributed.files.keys()),
      );
      expect(
        rows.map(({ id, origin, label, editability: flag }) => [id, origin, label, flag]),
      ).toStrictEqual([
        [research, "global", "research", editability],
        [managed, "global", "shared", editable],
        [businesscraft, "project", "businesscraft-design", editable],
        [extra, "project", "extra", editable],
        [manualProject, "project", "manual", editability],
        [native, "project", "shared", editable],
      ]);
      const baseline = new ResourcePolicy(overrides());
      const saved = new ResourcePolicy(
        overrides([
          [research, "enabled"],
          [managed, "enabled"],
          [businesscraft, "enabled"],
          [extra, "enabled"],
          [manualProject, "enabled"],
          [native, "enabled"],
        ]),
      );
      expect(rows.map((row) => baseline.value(row))).toStrictEqual(defaults);
      expect(rows.map((row) => saved.value(row))).toStrictEqual(enabled);
    },
  );

  test("keeps global instructions and only home skills independent of an enclosing Git repo", () => {
    using w = workspace();
    const repository = mainCheckout(w.home);
    const global = join(w.agentDir, "AGENTS.md");
    const homeSkill = join(w.home, ".agents/skills/tool/SKILL.md");
    const sibling = join(w.home, ".agents/extensions/tool/SKILL.md");
    const rows = toggleResources(
      promptOptions(w.cwd, {
        contextFiles: [{ path: global, content: "# Personal instructions" }],
        skills: [
          skill(homeSkill, { sourceInfo: { scope: "user" } }),
          skill(sibling, { sourceInfo: { scope: "user" } }),
        ],
      }),
      new Set(),
    );
    expect(rows.map(({ id, label }) => [id, label])).toStrictEqual([
      [global, "AGENTS.md"],
      [homeSkill, "tool"],
    ]);
    const policy = new ResourcePolicy(
      overrides(
        [[homeSkill, "disabled"]],
        new Map([[repository, new Map([[".agents/extensions/tool/SKILL.md", "disabled"]])]]),
      ),
    );
    expect(policy.override(resourcePathId(homeSkill, w.cwd))).toBe("disabled");
    expect(policy.override(resourcePathId(sibling, w.cwd))).toBe("disabled");
  });

  test("finds a user skill in a relative agent directory from a different session folder", () => {
    using w = workspace();
    using envScope = new DisposableStack();
    envScope.use(patchEnvironment({ PI_CODING_AGENT_DIR: "agent" }));
    const demo = resolve("agent/skills/demo/SKILL.md");
    const rows = toggleResources(
      promptOptions(w.cwd, {
        skills: [skill(demo, { description: "User demo", sourceInfo: { scope: "user" } })],
      }),
      new Set(),
    );
    expect(contents(rows)).toStrictEqual([
      [demo, "skill", "global", "demo", "User demo", editable],
    ]);
  });

  test("keeps a session instruction project-scoped when the agent directory is dot", () => {
    using w = workspace();
    using envScope = new DisposableStack();
    envScope.use(patchEnvironment({ PI_CODING_AGENT_DIR: "." }));
    const instruction = join(w.cwd, "AGENTS.md");
    const rows = toggleResources(
      promptOptions(w.cwd, {
        contextFiles: [{ path: instruction, content: "# Session rules" }],
      }),
      new Set(),
    );
    expect(contents(rows)).toStrictEqual([
      [instruction, "instruction", "project", "AGENTS.md", "Session rules", editable],
    ]);
  });

  test("refuses the linked manual skill by its project name without treating the main copy as global", async () => {
    using w = workspace();
    using envScope = new DisposableStack();
    envScope.use(patchEnvironment({ PI_CODING_AGENT_DIR: "agent" }));
    using hosts = fakeHosts();
    const main = join(w.cwd, "main");
    const child = join(w.cwd, "child");
    linkedWorktree(child, mainCheckout(main));
    const mainCopy = writeSkill(join(main, "agent/skills/demo/SKILL.md"), {
      sourceInfo: { scope: "user" },
    });
    const childCopy = writeSkill(join(child, "agent/skills/demo/SKILL.md"), {
      name: "project-demo",
      description: "Linked demo",
      disableModelInvocation: true,
    });
    const options = promptOptions(main, { skills: [mainCopy, childCopy] });
    expect(contents(toggleResources(options, new Set()))).toStrictEqual([
      [childCopy.filePath, "skill", "project", "project-demo", "Linked demo", "manual-only"],
    ]);
    const host = hosts.create(main, { store: new MemoryStore() });
    host.start();
    host.options = options;
    expect(host.prompt().options.skills).toStrictEqual([mainCopy]);
    await expect(host.read(childCopy.filePath)).resolves.toStrictEqual({
      block: true,
      reason:
        '/skills blocked access to skill "project-demo". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.',
    });
  });
});
