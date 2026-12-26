import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { registerArtifacts } from "../artifacts.ts";
import type { ArtifactsRegistration } from "../artifacts.ts";
import { createClient } from "../client.ts";
import { configPath, writeConfig } from "../config.ts";
import type { Exec } from "../setup.ts";
import { fakeCloudflare } from "./fake-cloudflare.ts";
import { fakeUi } from "./fake-ui.ts";
import { startWorker } from "./local-worker.ts";

type Tool = Parameters<ArtifactsRegistration["registerTool"]>[0];
type Command = Parameters<ArtifactsRegistration["registerCommand"]>[1];

let worker: Awaited<ReturnType<typeof startWorker>>;
let root = "";

function load(exec: Exec = fakeCloudflare().exec) {
  const tools = new Map<string, Tool>();
  const commands = new Map<string, Command>();
  const copied: Array<string> = [];
  registerArtifacts(
    {
      registerTool: (tool) => {
        tools.set(tool.name, tool);
      },
      registerCommand: (name, options) => {
        commands.set(name, options);
      },
      exec,
    },
    {
      configFile: configPath(root),
      home: root,
      workerEntry: "/worker/index.ts",
      connect: () => createClient(worker.config),
      copy: async (text) => {
        copied.push(text);
      },
      readyRetryMs: 1,
    },
  );

  return {
    tools,
    copied,
    call: async (name: string, params: object) => {
      const tool = tools.get(name);
      const result = await tool?.execute("call", params, undefined, undefined, { cwd: root });
      expect(Value.Check(tool?.outputSchema ?? {}, result?.structuredContent)).toBe(true);

      return result?.content[0]?.text ?? "";
    },
    command: async (args: string, screen: ReturnType<typeof fakeUi>, hasUI = true) => {
      await commands.get("artifacts")?.handler(args, { hasUI, ui: screen.ui });

      return screen.notices;
    },
  };
}

function idIn(link: string): string {
  return /\/a\/(?<id>[\w-]+)\//u.exec(link)?.groups?.id ?? "";
}

function choosing(action: string) {
  return (_title: string, options: ReadonlyArray<string>) =>
    options.find((option) => option === action || option.startsWith("From the menu"));
}

function exportingSession(directory: string): Exec {
  return async (command, args) => {
    writeFileSync(args[2] ?? join(directory, "missing"), `${command} ${args[0] ?? ""}`);

    return { stdout: "", stderr: "", code: 0, killed: false, truncated: false };
  };
}

function linkIn(text: string): string {
  return /https?:\S+/u.exec(text)?.[0] ?? "";
}

describe("the artifacts extension", () => {
  beforeAll(async () => {
    worker = await startWorker();
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-artifacts-test-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    await worker.stop();
  });

  test("offers no tools until setup has run, then offers them at once", async () => {
    const pi = load();
    expect([...pi.tools.keys()]).toStrictEqual([]);
    await expect(pi.command("", fakeUi())).resolves.toStrictEqual([
      "info: Artifacts aren't set up. Run /artifacts setup.",
    ]);

    const notices = await pi.command("setup", fakeUi());

    expect(notices).toStrictEqual([
      "info: Artifacts are ready at https://pi-artifacts.mich.workers.dev. Ask Pi to publish a file.",
    ]);
    expect([...pi.tools.keys()]).toStrictEqual([
      "artifacts_publish",
      "artifacts_list",
      "artifacts_delete",
    ]);
    expect(statSync(configPath(root)).mode & 0o777).toBe(0o600);
    expect([...load().tools.keys()]).toHaveLength(3);
  });

  test("publishes, updates, lists and deletes through the tools", async () => {
    writeConfig(configPath(root), worker.config);
    writeFileSync(join(root, "plan.md"), "# Plan one\n");
    const pi = load();

    const link = linkIn(await pi.call("artifacts_publish", { path: "plan.md" }));
    const id = idIn(link);
    const first = await fetch(link);
    await expect(first.text()).resolves.toContain("Plan one</h1>");

    writeFileSync(join(root, "plan.md"), "# Plan two\n");
    const updated = await pi.call("artifacts_publish", { path: "~/plan.md", id });
    expect(linkIn(updated)).toBe(link);
    const second = await fetch(link);
    await expect(second.text()).resolves.toContain("Plan two</h1>");

    await expect(pi.call("artifacts_list", {})).resolves.toContain("Plan one (version 2, expires");
    const versions = await pi.call("artifacts_list", { id });
    expect(versions.split("\n").map((line) => linkIn(line).split("/").at(-2))).toStrictEqual([
      "2",
      "1",
    ]);

    await expect(pi.call("artifacts_delete", { id })).resolves.toBe(`Deleted ${id}.`);
    const gone = await fetch(link);
    expect(gone.status).toBe(404);
  });

  test("publishes a session as the page that Pi exports", async () => {
    writeConfig(configPath(root), worker.config);
    writeFileSync(join(root, "s.jsonl"), '{"type":"session"}\n');
    const pi = load(exportingSession(root));

    const page = await fetch(linkIn(await pi.call("artifacts_publish", { path: "s.jsonl" })));

    await expect(page.text()).resolves.toBe("pi --export");
  });

  test("reports a session that Pi cannot export", async () => {
    writeConfig(configPath(root), worker.config);
    writeFileSync(join(root, "s.jsonl"), '{"type":"session"}\n');
    const pi = load(async () => ({
      stdout: "",
      stderr: "Error: bad session",
      code: 1,
      killed: false,
      truncated: false,
    }));

    await expect(pi.call("artifacts_publish", { path: "s.jsonl" })).rejects.toThrow(
      "Pi could not export the session. Error: bad session",
    );
  });

  test("copies and deletes from the menu", async () => {
    writeConfig(configPath(root), worker.config);
    writeFileSync(join(root, "menu.md"), "# From the menu\n");
    const pi = load();
    const link = linkIn(await pi.call("artifacts_publish", { path: "menu.md" }));

    await pi.command("", fakeUi({ choose: choosing("Copy link") }));
    expect(pi.copied).toStrictEqual([link]);

    await pi.command("", fakeUi({ choose: choosing("Delete"), confirm: false }));
    const kept = await fetch(link);
    expect(kept.status).toBe(200);

    const notices = await pi.command("", fakeUi({ choose: choosing("Delete") }));
    const gone = await fetch(link);
    expect(notices).toStrictEqual(["info: Deleted From the menu."]);
    expect(gone.status).toBe(404);
  });

  test("leaves an invalid settings file alone and says how to fix it", async () => {
    writeFileSync(configPath(root), "{broken");
    const pi = load();
    const notices = await pi.command("setup", fakeUi());

    expect(notices[0]).toContain("is not valid. Fix it, or move it away");
    expect(readFileSync(configPath(root), "utf8")).toBe("{broken");
    await expect(pi.call("artifacts_list", {})).rejects.toThrow("is not valid");
  });

  test("rejects unknown arguments and a session without a UI", async () => {
    const pi = load();

    await expect(pi.command("what", fakeUi())).resolves.toStrictEqual([
      "warning: Usage: /artifacts [setup]",
    ]);
    await expect(pi.command("", fakeUi(), false)).rejects.toThrow("needs Pi's terminal UI");
  });
});
