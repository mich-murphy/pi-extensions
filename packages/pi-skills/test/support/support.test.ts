import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "node:process";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { RepositoryLocator } from "../../repository.ts";
import { resourcePathId } from "../../resource-path.ts";
import { sessionPolicy } from "../../session-registry.ts";
import { ToggleStateUnavailable } from "../../state.ts";
import { linkedWorktree, mainCheckout, separateGitDir, workspace, writeSkill } from "./files.ts";
import { fakeHosts } from "./host.ts";
import { assistantMessage, projection, systemMessage, userMessage } from "./inputs.ts";
import { scriptedSdk } from "./sdk.ts";
import { MemoryStore } from "./store.ts";

function inWorkspace<T>(run: (fixture: ReturnType<typeof workspace>) => T): T {
  using fixture = workspace();
  return run(fixture);
}

describe("Shared pi-skills fixtures", () => {
  test("isolates and removes a filesystem with three Git layouts", () => {
    const before = [env.HOME, env.PI_CODING_AGENT_DIR];
    const removedRoot = inWorkspace(({ root, cwd, home, agentDir }) => {
      expect([env.HOME, getAgentDir()]).toStrictEqual([home, agentDir]);
      const main = join(cwd, "main");
      const separate = join(cwd, "separate");
      const child = join(cwd, "child");
      mainCheckout(main);
      separateGitDir(separate, join(root, "gitdir"));
      linkedWorktree(child, join(root, "gitdir"));
      const locate = new RepositoryLocator();
      expect(
        [main, separate, child].map((dir) => locate.locate(join(dir, "AGENTS.md"))),
      ).toStrictEqual([
        { repository: join(main, ".git"), main: true, path: "AGENTS.md" },
        { repository: join(root, "gitdir"), main: true, path: "AGENTS.md" },
        { repository: join(root, "gitdir"), main: false, path: "AGENTS.md" },
      ]);
      return root;
    });
    expect([env.HOME, env.PI_CODING_AGENT_DIR]).toStrictEqual(before);
    expect(existsSync(removedRoot)).toBe(false);
  });

  test("projects messages and model selections with the real branch builder", () => {
    const head = systemMessage({ skills: "<skills>Fixture listing</skills>" });
    const user = userMessage("Hello.");
    const assistant = assistantMessage();
    const result = projection(
      "/fixture",
      { type: "message", message: head },
      { type: "message", message: user },
      { type: "message", message: assistant },
      { type: "model_change", provider: "skills-e2e", modelId: "scripted-v2" },
    );
    expect(result.messages).toStrictEqual([head, user, assistant]);
    expect(result.model).toStrictEqual({ provider: "skills-e2e", modelId: "scripted-v2" });
  });

  test("drives live parent and child hooks and unregisters both sessions", async () => {
    using fixture = workspace();
    const ids = await (async () => {
      using hosts = fakeHosts();
      const item = writeSkill(join(fixture.cwd, "deploy", "SKILL.md"));
      const parent = hosts.create(fixture.cwd, { store: new MemoryStore() });
      const child = hosts.create(fixture.cwd, { store: new MemoryStore() });
      const parentSession = parent.start();
      const childSession = child.start({ parentSession });
      parent.options.skills = [item];
      child.options.skills = [item];
      expect(parent.prompt().options.skills).toStrictEqual([]);
      expect(child.prompt().options.skills).toStrictEqual([]);
      await expect(child.read(item.filePath)).resolves.toStrictEqual({
        block: true,
        reason:
          '/skills blocked access to skill "deploy". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.',
      });
      parent.input(" /skill:deploy ship it ", "rpc");
      await expect(child.read(item.filePath)).resolves.toBeUndefined();
      expect(child.prompt().options.skills.map(({ name }) => name)).toStrictEqual(["deploy"]);
      parent.record(userMessage("Ship it."));
      expect(parent.entries).toMatchObject([
        { type: "message", message: { role: "user", content: "Ship it." } },
      ]);
      return [parentSession, childSession];
    })();
    expect(ids.map((id) => sessionPolicy(id))).toStrictEqual([undefined, undefined]);
  });

  test("opens a menu without a clock and records both a rejected and a saved choice", async () => {
    vi.useFakeTimers();
    try {
      using fixture = workspace();
      using hosts = fakeHosts();
      const store = new MemoryStore();
      const host = hosts.create(fixture.cwd, { store });
      host.start();
      const item = writeSkill(join(fixture.cwd, "deploy", "SKILL.md"));
      host.options.skills = [item];
      const { menu, finished } = await host.command();
      expect(menu?.lines().map((line) => line.trim())).toContain("Context");
      menu?.press("\u001b[B", "\u001b[B", "\u001b[B", "\r");
      menu?.resize({ rows: 18, columns: 60 });
      expect(menu?.lines().some((line) => /deploy\s+Off/u.test(line))).toBe(true);
      store.updateError = new ToggleStateUnavailable("update", "/state.json", "EACCES", undefined);
      menu?.press("\r");
      expect(store.state.files.size).toBe(0);
      expect(host.notices).toStrictEqual([
        [
          "Could not update pi-skills state at /state.json: permission denied. Check the file and folder permissions.\nThe toggle was not saved.",
          "error",
        ],
      ]);
      store.updateError = undefined;
      menu?.press("\r");
      expect(menu?.lines().some((line) => /deploy\s+On/u.test(line))).toBe(true);
      menu?.press("\u001b", "\u001b");
      await finished;
      expect(menu?.closeCount).toBe(1);
      const id = resourcePathId(item.filePath, fixture.cwd);
      expect(store.writes).toStrictEqual([
        [id, "enabled"],
        [id, "enabled"],
      ]);
      expect(store.state.files).toStrictEqual(new Map([[id, "enabled"]]));
      expect(store.reads).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("captures a real offline SDK request and shuts down its extension", async () => {
    using fixture = workspace();
    const item = writeSkill(join(fixture.agentDir, "skills", "visible", "SKILL.md"));
    expect(readFileSync(item.filePath, "utf8")).toContain('name: "visible"');
    const id = await (async () => {
      await using sdk = await scriptedSdk(fixture, { tools: ["read"] });
      await sdk.session.prompt("Say hello.");
      expect(sdk.errors).toStrictEqual([]);
      expect(sdk.requests).toMatchObject([
        {
          tools: ["read"],
          model: { provider: "skills-e2e", id: "scripted" },
          messages: [
            { role: "system" },
            { role: "user", content: [{ type: "text", text: "Say hello." }] },
          ],
        },
      ]);
      expect(sessionPolicy(sdk.session.sessionId)).toBeDefined();
      return sdk.session.sessionId;
    })();
    expect(sessionPolicy(id)).toBeUndefined();
  });
});
