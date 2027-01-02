import { constants } from "node:fs";
import {
  copyFile,
  cp,
  mkdir,
  open as openFile,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { G, signal } from "./support/index.ts";
import { sandbox } from "./support/process.native.ts";
import type { Sandbox } from "./support/process.native.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const row = (value: unknown) => `${JSON.stringify(value)}\n`;

async function write(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function runCli(box: Sandbox, name: string, ...args: Array<string>) {
  const agent = await box.directory(`${name}/private agent`);
  await symlink(join(box.agent, "harness-feedback"), join(agent, "harness-feedback"), "junction");
  return box.run(name, process.execPath, [cli, ...args], { agent });
}

const parse = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const stamped: unknown = expect.any(String);
const group = {
  id: G,
  owner: "pi-claude",
  fingerprint: "read: ENOENT",
  records: 1,
  sessions: 1,
  excluded: 0,
};

describe("feedback CLI and Search entry points", () => {
  test("writes an unconfirmed shutdown warning to the child's stderr by default", async () => {
    const box = await sandbox();
    const ledger = { dir: box.root, agentDir: box.agent, file: join(box.agent, "blocked") };
    await mkdir(ledger.file);
    const hostModule = new URL("./support/host.ts", import.meta.url).href;
    const feedbackModule = new URL("../feedback.ts", import.meta.url).href;
    const code = `
      import {createHost} from ${JSON.stringify(hostModule)};
      import {registerFeedback} from ${JSON.stringify(feedbackModule)};
      const host = createHost(${JSON.stringify(ledger)}, {
        register: (pi, {writeWarning, ...dependencies}) => registerFeedback(pi, dependencies),
      });
      await host.start();
      await host.success("read", "read-1");
      await host.shutdown();
    `;
    const child = await box.run("shutdown-warning", process.execPath, [
      "--input-type=module",
      "--eval",
      code,
    ]);
    await expect(child.result()).resolves.toStrictEqual({
      exit: [0, null],
      stdout: "",
      stderr: `pi-feedback: 1 tool-call count batch could not be confirmed in ${ledger.file}.\n`,
    });
  });

  test.skipIf(process.platform === "win32")(
    "queue exits successfully when a consumer closes its stdout pipe",
    async () => {
      const box = await sandbox();
      const ledger = join(box.agent, "harness-feedback", "ledger.jsonl");
      const lines = Array.from({ length: 8192 }, (_, i) =>
        row(
          signal(i + 1, "bulk", {
            fingerprint: `read: ${i}`,
            error: "界".repeat(80),
          }),
        ),
      );
      await write(ledger, lines.join(""));
      const open = await runCli(box, "open-reader", "queue", "--all");
      const broken = await runCli(box, "closed-reader", "queue", "--all");
      broken.child.stdout?.once("data", () => broken.child.stdout?.destroy());
      const [complete, closed] = await Promise.all([open.result(), broken.result()]);
      expect(complete).toMatchObject({ exit: [0, null], stderr: "" });
      expect(complete.stdout).toMatch(/^READY\s+RANK/u);
      expect(complete.stdout.split("\n")).toHaveLength(8194);
      expect(closed).toMatchObject({ exit: [0, null], stderr: "" });
      expect(closed.stdout).toMatch(/^READY\s+RANK/u);
      expect(closed.stdout.length).toBeLessThan(complete.stdout.length);
    },
  );

  test.skipIf(process.platform === "win32")(
    "queue fails when stdout is a read-only file descriptor",
    async () => {
      const box = await sandbox();
      await write(join(box.agent, "harness-feedback", "ledger.jsonl"), row(signal(1, "selected")));
      const sinkPath = join(box.root, "stdout.txt");
      await writeFile(sinkPath, "");
      const sink = await openFile(sinkPath, "r");
      try {
        const queue = await box.run("read-only-stdout", process.execPath, [cli, "queue", "--all"], {
          agent: box.agent,
          stdout: sink.fd,
        });
        const failed = await queue.result();
        expect(failed.exit).toStrictEqual([1, null]);
        expect(failed.stderr).toContain("EBADF: bad file descriptor, write");
      } finally {
        await sink.close();
      }
    },
  );

  test("the Node entry forwards argv, both streams and exit statuses across independent ledger invocations", async () => {
    const box = await sandbox();
    const ledger = join(box.agent, "harness-feedback", "ledger.jsonl");
    const explicitPath = join(box.root, "explicit ledger with spaces.jsonl");
    const copiedPath = join(box.root, "another ledger with spaces.jsonl");
    const seed = row(signal(1, "selected"));
    const decoy = row(signal(2, "explicit", { owner: "pi-skills", fingerprint: "read: EACCES" }));
    const copy = `${decoy}{broken\n`;
    await Promise.all([write(ledger, seed), write(explicitPath, decoy), write(copiedPath, copy)]);
    const [unknownProcess, malformedProcess, defaultProcess] = await Promise.all([
      runCli(box, "unknown", "resolve", "0123456789ab", "abc1234", "types"),
      runCli(box, "malformed", "resolve", G, "not-a-commit", "types"),
      runCli(box, "default-queue", "queue", "--all", "--json"),
    ]);
    const [unknown, malformed, defaultQueue] = await Promise.all([
      unknownProcess.result(),
      malformedProcess.result(),
      defaultProcess.result(),
    ]);
    expect(defaultQueue).toMatchObject({ exit: [0, null], stderr: "" });
    expect(defaultQueue.stdout).toMatch(/^\s*\[/u);
    expect(parse(defaultQueue.stdout)).toMatchObject([{ ...group, status: "open" }]);
    const unknownLedger = join(box.root, "unknown/private agent/harness-feedback/ledger.jsonl");
    expect(unknown).toStrictEqual({
      exit: [1, null],
      stdout: "",
      stderr: `No group 0123456789ab in ${unknownLedger}.\n`,
    });
    expect(malformed).toStrictEqual({
      exit: [2, null],
      stdout: "",
      stderr: "Not a valid resolve event for the feedback ledger.\n",
    });
    await expect(readFile(ledger, "utf8")).resolves.toBe(seed);

    const resolved = await runCli(box, "resolve", "resolve", G, "abc1234", "types");
    await expect(resolved.result()).resolves.toStrictEqual({
      exit: [0, null],
      stdout: `Resolved ${G} with abc1234 (types).\n`,
      stderr: "",
    });
    const afterResolve = await readFile(ledger, "utf8");
    expect(afterResolve.startsWith(seed)).toBe(true);
    expect(afterResolve.endsWith("\n")).toBe(true);
    expect(parse(afterResolve.slice(seed.length))).toStrictEqual({
      type: "resolve",
      group: G,
      commit: "abc1234",
      layer: "types",
      id: stamped,
      at: stamped,
    });
    const reader = await runCli(
      box,
      "read-resolved-explicitly",
      "queue",
      "--all",
      "--json",
      explicitPath,
      copiedPath,
      ledger,
    );
    const explicit = await reader.result();
    expect(explicit).toMatchObject({
      exit: [0, null],
      stderr: "Skipped 1 unreadable ledger lines.\n",
    });
    expect(parse(explicit.stdout)).toMatchObject([
      { owner: "pi-skills", fingerprint: "read: EACCES", records: 1, sessions: 1, excluded: 0 },
      { ...group, status: "resolved", fixedIn: "repo", records: 0, sessions: 0, ready: false },
    ]);

    const reopened = await runCli(box, "reopen", "reopen", G, "still  happens after restart");
    await expect(reopened.result()).resolves.toStrictEqual({
      exit: [0, null],
      stdout: `Reopened ${G}.\n`,
      stderr: "",
    });
    const afterReopen = await readFile(ledger, "utf8");
    expect(afterReopen.startsWith(afterResolve)).toBe(true);
    expect(afterReopen.endsWith("\n")).toBe(true);
    expect(parse(afterReopen.slice(afterResolve.length))).toStrictEqual({
      type: "reopen",
      group: G,
      reason: "still  happens after restart",
      id: stamped,
      at: stamped,
    });
    const fresh = await runCli(box, "read-reopened", "queue", "--all", "--json");
    const open = await fresh.result();
    expect(open).toMatchObject({ exit: [0, null], stderr: "" });
    expect(parse(open.stdout)).toMatchObject([
      { ...group, status: "reopened", records: 0, sessions: 0 },
    ]);
    await expect(readFile(explicitPath, "utf8")).resolves.toBe(decoy);
    await expect(readFile(copiedPath, "utf8")).resolves.toBe(copy);
  });

  test("Node loads Search from only the six deployment sources and installed dependencies", async () => {
    const box = await sandbox();
    const deployed = await box.directory("deployment");
    await Promise.all(
      [
        "pi-search/index.ts",
        "pi-search/search.ts",
        "pi-search/history.ts",
        "shared/on-off-command.ts",
        "shared/session-setting.ts",
        "shared/session-toggle.ts",
      ].map(async (relative) => {
        const target = join(deployed, relative);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(join(workspace, "packages", relative), target);
      }),
    );
    await Promise.all(
      Object.entries({ effect: "dist", typebox: "build" }).map(async ([name, runtime]) => {
        const source = join(workspace, "node_modules", name);
        const target = join(deployed, "node_modules", name);
        await mkdir(target, { recursive: true });
        await Promise.all([
          copyFile(join(source, "package.json"), join(target, "package.json")),
          cp(join(source, runtime), join(target, runtime), {
            recursive: true,
            mode: constants.COPYFILE_FICLONE,
            filter: (path) => !/\.(?:map|d\.[cm]?ts)$/u.test(path),
          }),
        ]);
      }),
    );
    const entry = pathToFileURL(join(deployed, "pi-search", "index.ts")).href;
    const loader = await box.run("search", process.execPath, [
      "--experimental-strip-types",
      "--experimental-import-meta-resolve",
      "--input-type=module",
      "--eval",
      `import { throws } from "node:assert/strict";
const entry = ${JSON.stringify(entry)};
throws(() => import.meta.resolve("pi-feedback/package.json", entry), { code: "ERR_MODULE_NOT_FOUND" });
await import(entry);
process.stdout.write("loaded\\n");`,
    ]);
    await expect(loader.result()).resolves.toStrictEqual({
      exit: [0, null],
      stdout: "loaded\n",
      stderr: "",
    });
  });
});
