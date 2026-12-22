import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Result } from "effect";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { disabledResourceMatcher } from "../guard";
import { RepositoryLocator } from "../repository";
import { resourcePathId } from "../resource-path";
import { emptyOverrides, ResourcePolicy, toggleResources } from "../resources";
import type { ToggleOverrides, ToggleResource } from "../resources";
import { ToggleStateFile } from "../state";
import type { ToggleStateResult } from "../state";
import { timeoutOverTenfold } from "./test-timeouts";

const directories: Array<string> = [];

function value(result: ToggleStateResult) {
  if (Result.isFailure(result)) {
    throw result.failure;
  }

  return result.success;
}

function git(...args: Array<string>): string {
  return execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  ).trim();
}

function write(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "rules\n");
}

function resource(path: string, origin: "global" | "project" = "project"): ToggleResource {
  return {
    id: resourcePathId(path, "/"),
    kind: "instruction",
    origin,
    label: "AGENTS.md",
    description: path,
    editability: "editable",
  };
}

function skill(path: string, scope: "user" | "project", disableModelInvocation = false) {
  return {
    name: `${scope}-demo`,
    description: "Demo",
    filePath: path,
    baseDir: dirname(path),
    disableModelInvocation,
    sourceInfo: { path, source: "local", scope, origin: "top-level" as const },
  };
}

type Checkouts = { root: string; main: string; common: string; child: string; second: string };

function checkouts(separate: boolean): Checkouts {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-skill-real-git-")));
  const main = join(root, "main");
  const common = separate ? join(root, "git-data") : join(main, ".git");
  const child = join(root, "child");
  const second = join(root, "second");
  git("init", "-q", ...(separate ? ["--separate-git-dir", common] : []), main);

  for (const path of ["AGENTS.md", "nested/AGENTS.md", "custom-skills/deploy/SKILL.md"]) {
    write(join(main, path));
  }

  git("-C", main, "add", ".");
  git(
    "-C",
    main,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "initial",
  );
  git("-C", main, "worktree", "add", "-q", "--detach", child);
  git("-C", main, "worktree", "add", "-q", "--detach", second);

  return { root, main, common, child, second };
}

function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-skill-real-git-")));
  directories.push(root);
  const statePath = join(root, "state.json");

  return { root, statePath, store: new ToggleStateFile(statePath) };
}

function ownRepository(separate = false) {
  const layout = checkouts(separate);
  directories.push(layout.root);

  return { ...layout, ...scratch() };
}

const shared = new Map<boolean, Checkouts>();

function readOnlySharedRepository(separate = false) {
  let layout = shared.get(separate);

  if (layout === undefined) {
    layout = checkouts(separate);
    shared.set(separate, layout);
  }

  return { ...layout, ...scratch() };
}

describe(
  "repository-wide policy with real Git",
  { timeout: timeoutOverTenfold(90_000, 6400) },
  () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();

      for (const path of directories.splice(0)) {
        rmSync(path, { recursive: true, force: true });
      }
    });
    afterAll(() => {
      for (const layout of shared.values()) {
        rmSync(layout.root, { recursive: true, force: true });
      }

      shared.clear();
    });

    test("migrates stale-worktree choices to file entries that never win as a main checkout", () => {
      const repo = ownRepository();
      const stale = join(repo.root, "moved");
      renameSync(repo.child, stale);
      git("-C", repo.main, "worktree", "prune");
      const stalePath = resourcePathId(join(stale, "AGENTS.md"), "/");
      const secondPath = resourcePathId(join(repo.second, "AGENTS.md"), "/");
      writeFileSync(
        repo.statePath,
        JSON.stringify({
          version: 6,
          overrides: { [stalePath]: "disabled", [secondPath]: "enabled" },
        }),
      );
      const loaded = value(repo.store.load());
      expect([...loaded.files]).toStrictEqual([[stalePath, "disabled"]]);
      expect([...loaded.repositories]).toStrictEqual([
        [repo.common, new Map([["AGENTS.md", "enabled"]])],
      ]);

      for (const checkout of [repo.main, repo.second]) {
        expect(new ResourcePolicy(loaded).value(resource(join(checkout, "AGENTS.md")))).toBe(
          "enabled",
        );
      }

      expect(new ResourcePolicy(loaded).value(resource(stalePath))).toBe("disabled");
      value(repo.store.set(resourcePathId(join(repo.main, "nested/AGENTS.md"), "/"), "disabled"));
      expect(JSON.parse(readFileSync(repo.statePath, "utf8"))).toStrictEqual({
        version: 7,
        files: { [stalePath]: "disabled" },
        repositories: {
          [repo.common]: { "AGENTS.md": "enabled", "nested/AGENTS.md": "disabled" },
        },
      });
    });

    test("memoizes locations only within one policy evaluation", () => {
      const repo = scratch();
      const path = resourcePathId(join(repo.root, "new-repo/AGENTS.md"), "/");

      const choices: ToggleOverrides = {
        files: new Map(),
        repositories: new Map([
          [join(dirname(path), ".git"), new Map([["AGENTS.md", "disabled"]])],
        ]),
      };

      const locate = vi.spyOn(RepositoryLocator.prototype, "locate");
      const policy = new ResourcePolicy(choices);
      expect(policy.override(path)).toBeUndefined();
      expect(policy.override(path)).toBeUndefined();
      expect(locate).toHaveBeenCalledTimes(1);
      git("init", "-q", dirname(path));
      const refreshed = new ResourcePolicy(choices);
      expect(refreshed.override(path)).toBe("disabled");
      expect(refreshed.override(path)).toBe("disabled");
      expect(locate).toHaveBeenCalledTimes(2);
    });

    describe("a relative agent folder, which Pi resolves against the process folder", () => {
      test("manages the global skills Pi discovers there", () => {
        vi.stubEnv("PI_CODING_AGENT_DIR", "agent");
        const { root } = scratch();
        const path = resolve("agent/skills/demo/SKILL.md");

        expect(
          toggleResources(
            { cwd: root, contextFiles: [], skills: [skill(path, "user")] },
            new Set(),
          ),
        ).toMatchObject([{ id: path, origin: "global" }]);
      });

      test("keeps the session folder's instructions in the project", () => {
        vi.stubEnv("PI_CODING_AGENT_DIR", ".");
        const { root } = scratch();
        const path = join(root, "AGENTS.md");

        expect(
          toggleResources({ cwd: root, contextFiles: [{ path, content: "" }] }, new Set()),
        ).toMatchObject([{ id: path, origin: "project" }]);
      });

      test("blocks a manual-only project skill in another worktree", () => {
        vi.stubEnv("PI_CODING_AGENT_DIR", "agent");
        const repo = ownRepository();
        const user = join(repo.main, "agent/skills/demo/SKILL.md");
        const manual = join(repo.child, "agent/skills/demo/SKILL.md");
        write(user);
        write(manual);
        const resources = toggleResources(
          {
            cwd: repo.main,
            contextFiles: [],
            skills: [skill(user, "user"), skill(manual, "project", true)],
          },
          new Set(),
        );

        expect(
          disabledResourceMatcher(resources, emptyOverrides(), new Set()).match(manual),
        ).toContain("project-demo");
      });
    });

    test("migrates v4 conflicts read-only, with main checkout winning", () => {
      const repo = readOnlySharedRepository(true);
      const mainPath = join(repo.main, "nested/AGENTS.md");
      const childPath = join(repo.child, "nested/AGENTS.md");
      const state = {
        version: 4,
        resources: {
          [childPath]: { enabled: false, kind: "instruction", origin: "project" },
          [mainPath]: { enabled: true, kind: "instruction", origin: "project" },
        },
      };
      writeFileSync(repo.statePath, JSON.stringify(state));
      const before = readFileSync(repo.statePath, "utf8");
      const loaded = value(repo.store.load());
      const policy = new ResourcePolicy(loaded);

      for (const checkout of [repo.main, repo.child, repo.second]) {
        expect(policy.value(resource(join(checkout, "nested/AGENTS.md")))).toBe("enabled");
        expect(
          disabledResourceMatcher([], loaded, new Set()).match(join(checkout, "nested/AGENTS.md")),
        ).toBeUndefined();
      }

      expect(readFileSync(repo.statePath, "utf8")).toBe(before);
      value(repo.store.set(resourcePathId(join(repo.child, "AGENTS.md"), "/"), "disabled"));
      expect(JSON.parse(readFileSync(repo.statePath, "utf8"))).toStrictEqual({
        version: 7,
        files: {},
        repositories: {
          [repo.common]: {
            "AGENTS.md": "disabled",
            "nested/AGENTS.md": "enabled",
          },
        },
      });
    });

    test("child-only legacy conflicts are deterministic regardless of JSON entry order", () => {
      const repo = readOnlySharedRepository();
      const first = join(repo.child, "AGENTS.md");
      const second = join(repo.second, "AGENTS.md");

      const orders: Array<Record<string, string>> = [
        { [second]: "enabled", [first]: "disabled" },
        { [first]: "disabled", [second]: "enabled" },
      ];

      for (const entries of orders) {
        writeFileSync(repo.statePath, JSON.stringify({ version: 6, overrides: entries }));
        expect(
          new ResourcePolicy(value(repo.store.load())).value(
            resource(join(repo.main, "AGENTS.md")),
          ),
        ).toBe("disabled");
      }
    });

    test.each([["agent-dir", ".pi/agent/AGENTS.md"]])(
      "keeps %s globals absolute even inside a Git checkout",
      (_kind, suffix) => {
        const repo = readOnlySharedRepository();
        vi.stubEnv("PI_CODING_AGENT_DIR", join(repo.main, ".pi/agent"));
        vi.stubEnv("HOME", repo.main);
        const mainPath = resourcePathId(join(repo.main, suffix), "/");
        const childPath = resourcePathId(join(repo.child, suffix), "/");
        write(mainPath);
        write(childPath);
        writeFileSync(
          repo.statePath,
          JSON.stringify({ version: 6, overrides: { [mainPath]: "disabled" } }),
        );
        const loaded = value(repo.store.load());
        expect(loaded.files.get(mainPath)).toBe("disabled");
        expect(loaded.repositories.size).toBe(0);
        const policy = new ResourcePolicy(value(repo.store.set(mainPath, "disabled")));
        expect(policy.override(mainPath)).toBe("disabled");
        expect(policy.override(childPath)).toBeUndefined();
      },
    );
  },
);
