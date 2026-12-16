import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { formatSkillsForPrompt, initTheme } from "@earendil-works/pi-coding-agent";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { afterEach, assert, describe, expect, test } from "vitest";
import { resolveToCwd } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js";
import { resolvePath } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/utils/paths.js";
import { testKeybindings, testTheme, testTui } from "../../../test-support/pi-tui";
import { disabledResourceMatcher, toolPaths } from "../guard";
import { registerPiSkills } from "../index";
import type { GuardContext, GuardedToolCall, ToggleHandlers } from "../index";
import { resourcePathId } from "../resource-path";
import { emptyOverrides, ResourcePolicy } from "../resources";
import type { ToggleOverrides, ToggleResource, ToggleValue } from "../resources";
import { ToggleStateFile, ToggleStateUnavailable } from "../state";
import type { ToggleStateStore } from "../state";

const temporaryDirectories: Array<string> = [];

function temporaryFileSystemIgnoresCase(): boolean {
  const directory = mkdtempSync(join(tmpdir(), "pi-skills-case-"));

  try {
    writeFileSync(join(directory, "probe"), "");

    return existsSync(join(directory, "PROBE"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const ignoresCase = temporaryFileSystemIgnoresCase();

function write(path: string, content = "content\n"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);

  return path;
}

function repository() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-skills-guard-")));
  temporaryDirectories.push(root);
  const main = join(root, "main");
  const worktree = join(main, ".worktrees", "worker3");
  const other = join(root, "other");
  mkdirSync(join(main, ".git", "worktrees", "worker3"), { recursive: true });
  write(join(main, ".git", "worktrees", "worker3", "commondir"), "../..\n");
  write(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "worker3")}\n`);
  mkdirSync(join(other, ".git"), { recursive: true });

  for (const checkout of [main, worktree, other]) {
    write(join(checkout, "AGENTS.md"));
    write(join(checkout, "web", "AGENTS.md"));
    write(join(checkout, ".agents", "skills", "deploy", "SKILL.md"));
    write(join(checkout, ".agents", "skills", "deploy", "references", "steps.md"));
  }

  return { main, worktree, other };
}

function instruction(path: string): ToggleResource {
  const id = resourcePathId(path, "/");

  return {
    id,
    kind: "instruction",
    origin: "project",
    label: "AGENTS.md",
    description: id,
    editability: "editable",
  };
}

function skillResource(path: string, name: string): ToggleResource {
  const id = resourcePathId(path, "/");

  return {
    id,
    kind: "skill",
    origin: "project",
    label: name,
    description: id,
    editability: "editable",
  };
}

function overrides(entries: Readonly<Record<string, ToggleValue>>): ToggleOverrides {
  const directory = mkdtempSync(join(tmpdir(), "pi-skill-policy-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "state.json");
  writeFileSync(path, JSON.stringify({ version: 6, overrides: entries }));
  const loaded = new ToggleStateFile(path).load();

  if (Result.isFailure(loaded)) {
    throw loaded.failure;
  }

  return loaded.success;
}

function headerFor(parentSession?: string | null): { readonly parentSession?: string } | null {
  if (parentSession === null) {
    return null;
  }

  return parentSession === undefined ? {} : { parentSession };
}

function guarded(stateStore: ToggleStateStore, cwd: string) {
  const handlers: Partial<ToggleHandlers> = {};
  const notifications: Array<string> = [];
  registerPiSkills(
    {
      on: <K extends keyof ToggleHandlers>(name: K, handler: ToggleHandlers[K]) => {
        handlers[name] = handler;
      },
      registerCommand: () => undefined,
      getCommands: () => [],
      exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false, truncated: false }),
    },
    stateStore,
  );

  const context = (parentSession?: string | null): GuardContext => ({
    cwd,
    ui: { notify: (message: string) => notifications.push(message) },
    sessionManager: { getHeader: () => headerFor(parentSession) },
  });

  const start = (skills: ReadonlyArray<Skill>, contextPaths: ReadonlyArray<string>) =>
    handlers.before_agent_start?.(
      {
        systemPrompt: `base${formatSkillsForPrompt([...skills])}`,
        systemPromptOptions: {
          cwd,
          skills: [...skills],
          contextFiles: contextPaths.map((path) => ({ path, content: "rules" })),
        },
      },
      {
        ...context(),
        model: undefined,
        sessionManager: {
          ...context().sessionManager,
          buildSessionProjection: () => ({ messages: [], entries: [] }),
          getSessionId: () => "session",
        },
      },
    );

  const call = (toolName: string, input: GuardedToolCall["input"], parentSession?: string | null) =>
    handlers.tool_call?.({ toolName, input }, context(parentSession));

  const type = (text: string, parentSession?: string) => {
    handlers.input?.({ text, source: "interactive" }, context(parentSession));
  };

  return { start, call, type, notifications, handlers };
}

function deploySkill(main: string): Skill {
  const path = join(main, ".agents/skills/deploy/SKILL.md");

  return {
    name: "deploy",
    description: "Deploy things",
    filePath: path,
    baseDir: dirname(path),
    sourceInfo: { path, source: "local", scope: "project", origin: "top-level" },
    disableModelInvocation: false,
  };
}

function storeWith(entries: Readonly<Record<string, ToggleValue>>): ToggleStateStore {
  return {
    load: () => Result.succeed(overrides(entries)),
    set: () => Result.succeed(overrides(entries)),
  };
}

function loadedState(store: ToggleStateStore) {
  const result = store.load();

  if (Result.isFailure(result)) {
    throw result.failure;
  }

  return result.success;
}

const subagent = "01a137ea-c2a1-7378-87e6-ab5374db4a3b";

function caseFixture() {
  const checkouts = repository();
  const { main } = checkouts;
  const rootAgents = instruction(join(main, "AGENTS.md"));
  const deploy = skillResource(join(main, ".agents/skills/deploy/SKILL.md"), "deploy");

  const matcher = disabledResourceMatcher(
    [rootAgents, deploy],
    overrides({ [rootAgents.id]: "disabled", [join(main, "web/AGENTS.md")]: "disabled" }),
    new Set(),
  );

  return { ...checkouts, matcher };
}

describe("pi-skills guard", () => {
  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  describe("disabledResourceMatcher", () => {
    test("returns the first loaded resource when duplicates share a repository location", () => {
      const { main, worktree } = repository();
      const first = skillResource(join(worktree, ".agents/skills/deploy/SKILL.md"), "first");
      const second = skillResource(join(main, ".agents/skills/deploy/SKILL.md"), "second");
      const matcher = disabledResourceMatcher([first, second], emptyOverrides(), new Set());

      expect(matcher.match(second.id)).toBe('skill "first"');
      expect(matcher.match(first.id)).toBe('skill "first"');
    });

    test("converts file:// URLs the way Pi's file tools do", () => {
      expect(toolPaths("file:///abs/AGENTS.md", "/repo")).toStrictEqual(["/abs/AGENTS.md"]);
      expect(toolPaths("@file:///abs/web/../AGENTS.md", "/repo")).toStrictEqual([
        "/repo/@file:/abs/AGENTS.md",
        "/abs/AGENTS.md",
      ]);
      expect(toolPaths("file:///a%20b/AGENTS.md", "/repo")).toStrictEqual(["/a b/AGENTS.md"]);
      expect(toolPaths("file://host/abs/AGENTS.md", "/repo")).toStrictEqual([
        "/repo/file:/host/abs/AGENTS.md",
      ]);
      expect(toolPaths("@foo/../AGENTS.md", "/repo")).toStrictEqual(["/repo/AGENTS.md"]);
    });

    test("toolPaths mirrors Pi's path resolution under both literal and stripped @ rules", () => {
      for (const input of [
        "@web/AGENTS.md",
        "@/abs/AGENTS.md",
        "./x/../AGENTS.md",
        "/abs/AGENTS.md",
        "~",
        "~/AGENTS.md",
        "@~/./proj/../AGENTS.md",
        "~user/AGENTS.md",
        "x/~/AGENTS.md",
        "file:///abs/AGENTS.md",
        "@file:///a%20b/AGENTS.md",
        "a\u00A0b\u3000c/AGENTS.md",
      ]) {
        const literal = resolvePath(input, "/repo", {
          normalizeUnicodeSpaces: true,
          stripAtPrefix: false,
        });
        const stripped = resolveToCwd(input, "/repo");

        expect({ input, paths: toolPaths(input, "/repo") }).toStrictEqual({
          input,
          paths: [...new Set([literal, stripped])],
        });
      }
    });
  });

  describe("on-disk path identity", () => {
    test("hard links to protected files are blocked by file identity", () => {
      const { main, other } = repository();
      const rootAgents = instruction(join(main, "AGENTS.md"));
      const deploy = skillResource(join(main, ".agents/skills/deploy/SKILL.md"), "deploy");

      const matcher = disabledResourceMatcher(
        [rootAgents, deploy],
        overrides({ [rootAgents.id]: "disabled", [join(main, "web/AGENTS.md")]: "disabled" }),
        new Set(),
      );

      const hardAgents = join(other, "notes.md");
      linkSync(rootAgents.id, hardAgents);
      const hardSkill = join(other, "skill-copy.md");
      linkSync(deploy.id, hardSkill);
      const hardWeb = join(other, "web-copy.md");
      linkSync(join(main, "web/AGENTS.md"), hardWeb);
      const unrelated = write(join(other, "plain.md"));
      linkSync(unrelated, join(other, "plain-copy.md"));

      expect(matcher.match(hardAgents)).toBe("AGENTS.md");
      expect(matcher.match(hardSkill)).toBe('skill "deploy"');
      expect(matcher.match(hardWeb)).toBe("web/AGENTS.md");
      expect(matcher.match(join(other, "plain-copy.md"))).toBeUndefined();
      expect(matcher.match(unrelated)).toBeUndefined();
    });

    test("hard links to enabled files stay readable", () => {
      const { main, other } = repository();
      const rootAgents = instruction(join(main, "AGENTS.md"));

      const matcher = disabledResourceMatcher(
        [rootAgents],
        overrides({ [rootAgents.id]: "enabled" }),
        new Set(),
      );

      const copy = join(other, "notes.md");
      linkSync(rootAgents.id, copy);
      expect(matcher.match(copy)).toBeUndefined();
    });

    test.runIf(ignoresCase)(
      "case-insensitive file systems: case variants of protected files are blocked",
      () => {
        const { main, worktree, other, matcher } = caseFixture();

        for (const checkout of [main, worktree]) {
          expect(matcher.match(join(checkout, "agents.md"))).toBe("AGENTS.md");
          expect(matcher.match(join(checkout, "Agents.Md"))).toBe("AGENTS.md");
          expect(matcher.match(join(checkout, "WEB/agents.md"))).toBe("web/AGENTS.md");
          expect(matcher.match(join(checkout, ".AGENTS/skills/DEPLOY/SKILL.md"))).toBe(
            'skill "deploy"',
          );
          expect(matcher.match(join(checkout, ".agents/skills/deploy/skill.md"))).toBe(
            'skill "deploy"',
          );
          expect(matcher.match(join(checkout, ".Agents/Skills/Deploy/References/STEPS.md"))).toBe(
            'skill "deploy"',
          );
        }

        expect(matcher.match(join(main, ".AGENTS/skills/DEPLOY/missing/notes.md"))).toBe(
          'skill "deploy"',
        );
        expect(matcher.match(join(main, "readme.md"))).toBeUndefined();
        expect(matcher.match(join(other, "agents.md"))).toBeUndefined();
        expect(matcher.match(join(other, ".AGENTS/skills/DEPLOY/SKILL.md"))).toBeUndefined();
      },
    );

    test("symlinks to protected files and skill directories are blocked", () => {
      const { main, other, matcher } = caseFixture();
      const fileLink = join(other, "linked-agents.md");
      const skillLink = join(other, "linked-skill");
      symlinkSync(join(main, "AGENTS.md"), fileLink);
      symlinkSync(join(main, ".agents/skills/deploy"), skillLink);
      expect(matcher.match(fileLink)).toBe("AGENTS.md");
      expect(matcher.match(join(skillLink, "SKILL.md"))).toBe('skill "deploy"');
      expect(matcher.match(join(skillLink, "references/steps.md"))).toBe('skill "deploy"');
      symlinkSync(join(main, "README.md"), join(other, "linked-readme.md"));
      expect(matcher.match(join(other, "linked-readme.md"))).toBeUndefined();
    });

    test.runIf(ignoresCase)("read and subagent bash refuse case variants", () => {
      const { main } = repository();
      const guard = guarded(storeWith({ [join(main, "AGENTS.md")]: "disabled" }), main);
      guard.start([deploySkill(main)], [join(main, "AGENTS.md")]);
      expect(guard.call("read", { path: "agents.md" })).toMatchObject({
        block: true,
        reason:
          "/skills blocked access to AGENTS.md. Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.",
      });
      expect(
        guard.call("bash", { command: "cat .AGENTS/skills/x/../deploy/SKILL.md" }, subagent),
      ).toMatchObject({ block: true });
      expect(
        guard.call("bash", { command: "cat .AGENTS/skills/DEPLOY/SKILL.md" }, subagent),
      ).toMatchObject({ block: true });
      expect(guard.call("read", { path: "readme.md" })).toBeUndefined();
    });
  });

  describe("session classification", () => {
    test("keeps main sessions, forks, and new sessions as main sessions", () => {
      const { main } = repository();
      const guard = guarded(storeWith({ [join(main, "AGENTS.md")]: "disabled" }), main);
      guard.start([deploySkill(main)], [join(main, "AGENTS.md")]);

      expect(guard.call("bash", { command: "cat AGENTS.md" })).toBeUndefined();
      expect(guard.call("bash", { command: "cat AGENTS.md" }, "")).toBeUndefined();
      expect(
        guard.call(
          "bash",
          { command: "cat AGENTS.md" },
          "/home/dev/.pi/agent/sessions/x/2026_abc.jsonl",
        ),
      ).toBeUndefined();
      expect(guard.call("bash", { command: "cat AGENTS.md" }, null)).toBeUndefined();
    });
  });

  describe("tool guard", () => {
    test("refuses read of disabled resources in every session", () => {
      const { main, worktree } = repository();
      const guard = guarded(storeWith({ [join(main, "AGENTS.md")]: "disabled" }), main);
      guard.start([deploySkill(main)], [join(main, "AGENTS.md")]);

      expect(guard.call("read", { path: "AGENTS.md" })).toMatchObject({ block: true });
      expect(guard.call("read", { path: ".worktrees/worker3/AGENTS.md" })).toMatchObject({
        block: true,
      });
      expect(
        guard.call("read", { path: join(worktree, ".agents/skills/deploy/SKILL.md") }),
      ).toMatchObject({
        block: true,
        reason:
          '/skills blocked access to skill "deploy". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.',
      });
      expect(guard.call("read", { path: "web/AGENTS.md" })).toBeUndefined();
      expect(guard.call("read", { path: "README.md" }, subagent)).toBeUndefined();
    });

    test("refuses @-prefixed reads under both stripped and literal @ interpretations", () => {
      const { main } = repository();
      const literalSkillPath = write(join(main, "@scoped/secret/SKILL.md"));
      write(join(main, "@scoped/secret/references/steps.md"));
      write(join(main, "@scoped/README.md"));
      const literalSkill: Skill = {
        name: "scoped-secret",
        description: "Scoped secret skill",
        filePath: literalSkillPath,
        baseDir: dirname(literalSkillPath),
        sourceInfo: {
          path: literalSkillPath,
          source: "local",
          scope: "project",
          origin: "top-level",
        },
        disableModelInvocation: false,
      };
      const deploy = deploySkill(main);
      const guard = guarded(storeWith({}), main);
      guard.start([deploy, literalSkill], []);

      const absBlocked = guard.call("read", { path: `@${deploy.filePath}` });
      expect(absBlocked?.block).toBe(true);
      expect(absBlocked?.reason).toContain('skill "deploy"');

      const relBlocked = guard.call("read", { path: "@.agents/skills/deploy/SKILL.md" });
      expect(relBlocked?.block).toBe(true);
      expect(relBlocked?.reason).toContain('skill "deploy"');

      const literalBlocked = guard.call("read", { path: "@scoped/secret/SKILL.md" });
      expect(literalBlocked?.block).toBe(true);
      expect(literalBlocked?.reason).toContain('skill "scoped-secret"');

      const nestedLiteralBlocked = guard.call("read", {
        path: "@scoped/secret/references/steps.md",
      });
      expect(nestedLiteralBlocked?.block).toBe(true);
      expect(nestedLiteralBlocked?.reason).toContain('skill "scoped-secret"');

      expect(guard.call("read", { path: "@scoped/README.md" })).toBeUndefined();
    });

    test("refuses subagent bash commands that print a disabled resource, and nothing else", () => {
      const { main } = repository();
      const guard = guarded(storeWith({ [join(main, "AGENTS.md")]: "disabled" }), main);
      guard.start([deploySkill(main)], [join(main, "AGENTS.md")]);

      expect(
        guard.call(
          "bash",
          { command: "cat AGENTS.md web/AGENTS.md .agents/skills/deploy/SKILL.md" },
          subagent,
        ),
      ).toStrictEqual({
        block: true,
        reason:
          '/skills blocked access to AGENTS.md, skill "deploy". This command did not run. Continue without them, do not retry them with any path or tool, and ask the user for access only if you need them.',
      });

      for (const command of [
        "cat web/AGENTS.md",
        "find . -name AGENTS.md",
        "git diff -- AGENTS.md",
        "sed -i 's/a/b/' .agents/skills/deploy/SKILL.md",
        "wc -l AGENTS.md",
      ]) {
        expect(guard.call("bash", { command }, subagent)).toBeUndefined();
      }
    });

    test("keeps a manually invoked skill readable in its own session only", () => {
      const { main } = repository();
      const guard = guarded(storeWith({}), main);
      guard.start([deploySkill(main)], []);
      const read = { path: ".agents/skills/deploy/references/steps.md" };

      expect(guard.call("read", read)).toMatchObject({ block: true });
      guard.type("/skill:deploy ship it");
      expect(guard.call("read", read)).toBeUndefined();
      expect(guard.call("read", read, subagent)).toMatchObject({ block: true });
    });

    test("changing the session ID on the same registration ends manual access", () => {
      const { main } = repository();
      const guard = guarded(storeWith({}), main);
      const skill = deploySkill(main);
      guard.start([skill], []);
      guard.type("/skill:deploy");
      const read = { path: skill.filePath };
      expect(guard.call("read", read)).toBeUndefined();
      guard.handlers.session_start?.(
        { type: "session_start", reason: "new" },
        { sessionManager: { getSessionId: () => "next", getHeader: () => null } },
      );
      expect(guard.call("read", read)?.block).toBe(true);
      guard.handlers.session_shutdown?.();
    });

    test("fails closed when state cannot be loaded", () => {
      const { main } = repository();

      const failing: ToggleStateStore = {
        load: () =>
          Result.fail(
            new ToggleStateUnavailable("load", "/state.json", "EACCES", new Error("EACCES")),
          ),
        set: () => Result.succeed(emptyOverrides()),
      };

      const guard = guarded(failing, main);
      guard.start([deploySkill(main)], [join(main, "AGENTS.md")]);

      expect(guard.call("read", { path: "AGENTS.md" })).toStrictEqual({
        block: true,
        reason:
          "pi-skills could not read its settings. /skills blocked access to AGENTS.md. Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.",
      });
      expect(
        guard.call("bash", { command: "cat AGENTS.md .agents/skills/deploy/SKILL.md" }, subagent),
      ).toStrictEqual({
        block: true,
        reason:
          'pi-skills could not read its settings. /skills blocked access to AGENTS.md, skill "deploy". This command did not run. Continue without them, do not retry them with any path or tool, and ask the user for access only if you need them.',
      });
      expect(guard.call("read", { path: "README.md" })).toBeUndefined();
      expect(guard.notifications).toHaveLength(1);
    });
  });

  describe("menu", () => {
    test("real saves refresh shared menu policy across repeated toggles, prompt and reads", async () => {
      const { main, worktree } = repository();
      const statePath = join(dirname(main), "roundtrip.json");
      const mainSkill = deploySkill(main);
      const childSkill = deploySkill(worktree);
      writeFileSync(
        statePath,
        JSON.stringify({
          version: 6,
          overrides: {
            [mainSkill.filePath]: "enabled",
            [childSkill.filePath]: "enabled",
          },
        }),
      );
      const store = new ToggleStateFile(statePath);
      let command: Parameters<ToggleRegistrationForTest["registerCommand"]>[1] | undefined;
      registerPiSkills(
        {
          on: () => undefined,
          registerCommand: (_name, options) => {
            command = options;
          },
          getCommands: () => [],
          exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false, truncated: false }),
        },
        store,
      );
      await command?.handler("", {
        cwd: worktree,
        mode: "tui",
        getSystemPromptOptions: () => ({ cwd: worktree, skills: [childSkill] }),
        ui: {
          notify: () => undefined,
          custom: async (factory) => {
            initTheme();
            let closed = false;

            const component = await factory(testTui(), testTheme(), testKeybindings(), () => {
              closed = true;
            });

            assert(component.handleInput !== undefined);
            const press = component.handleInput.bind(component);
            press("\u001b[B");
            press("\u001b[B");
            press("\u001b[B");
            press("\r");

            for (const { expected, label, other, expectedPrompt, read } of [
              {
                expected: "disabled",
                label: "Off",
                other: "On",
                expectedPrompt: { systemPrompt: "base" },
                read: true,
              },
              {
                expected: "enabled",
                label: "On",
                other: "Off",
                expectedPrompt: undefined,
                read: false,
              },
              {
                expected: "disabled",
                label: "Off",
                other: "On",
                expectedPrompt: { systemPrompt: "base" },
                read: true,
              },
              {
                expected: "enabled",
                label: "On",
                other: "Off",
                expectedPrompt: undefined,
                read: false,
              },
            ]) {
              component.handleInput?.(" ");
              const saved = loadedState(store);
              expect(JSON.parse(readFileSync(statePath, "utf8"))).toMatchObject({ version: 7 });
              expect(saved.files.size).toBe(0);

              for (const [checkout, skill] of [
                [main, mainSkill],
                [worktree, childSkill],
              ] as const) {
                const policy = new ResourcePolicy(saved);
                expect(policy.value(skillResource(skill.filePath, "deploy"))).toBe(expected);
                const guard = guarded(store, checkout);
                const prompt = guard.start([skill], []);
                expect(prompt).toStrictEqual(expectedPrompt);
                expect(Boolean(guard.call("read", { path: skill.filePath }))).toBe(read);
              }

              component.invalidate();
              const rendered = component.render(120).join("\n");
              expect(rendered).toContain(label);
              expect(rendered).not.toContain(other);

              for (const width of [1, 8, 20, 40, 60, 120]) {
                expect(() => component.render(width)).not.toThrow();
              }
            }

            component.handleInput?.("d");
            component.handleInput?.("\u001b");
            expect(closed).toBe(false);
            component.handleInput?.("\u001b");
            expect(closed).toBe(false);
            component.handleInput?.("\u001b");
            expect(closed).toBe(true);
          },
        },
      });
    });
  });
});

type ToggleRegistrationForTest = Parameters<typeof registerPiSkills>[0];
