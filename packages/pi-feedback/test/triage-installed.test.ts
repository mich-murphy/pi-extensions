import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { ledgerPath, readLedger } from "../ledger.ts";
import { signal } from "./events.ts";

const checkout = fileURLToPath(new URL("../../..", import.meta.url));
const fixture = fileURLToPath(new URL("fixtures/scripted-model.ts", import.meta.url));
const PACKAGE = "packages/pi-feedback";

function git(cwd: string, ...args: Array<string>): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

describe("triage from a Pi git install", () => {
  test("triage starts in a runtime-only Pi install and runs the worktree model", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-feedback-installed-triage-"));

    try {
      const remote = join(root, "origin.git");
      const installed = join(root, "installed");
      const agentDir = join(root, "agent");
      const ledger = ledgerPath(agentDir);
      const scratch = join(root, "tmp");
      const script = join(root, "script.json");
      const verdict = { decision: "not-ours", belongsTo: "pi-core", reason: "Pi's read tool" };
      const env = {
        ...process.env,
        TMPDIR: scratch,
        PI_CODING_AGENT_DIR: agentDir,
        PI_OFFLINE: "1",
        npm_config_offline: "true",
        PI_FEEDBACK_TRIAGE_EXTENSIONS: fixture,
        PI_FEEDBACK_SCRIPT: script,
        PI_FEEDBACK_SCRIPT_DEFAULT: "1",
        NODE_ENV: "production",
      };
      await mkdir(scratch);
      await mkdir(dirname(ledger), { recursive: true });
      await writeFile(script, JSON.stringify([[{ name: "triage_verdict", arguments: verdict }]]));
      await writeFile(
        ledger,
        [signal({ n: 1, session: "a" }), signal({ n: 2, session: "b" })]
          .map((row) => `${JSON.stringify(row)}\n`)
          .join(""),
      );
      git(root, "init", "-q", "--bare", "-b", "main", remote);
      git(remote, "fetch", "-q", "--depth=1", checkout, "HEAD:refs/heads/main");
      git(root, "clone", "-q", remote, installed);
      await cp(join(checkout, PACKAGE), join(installed, PACKAGE), { recursive: true });
      await cp(join(checkout, "packages/shared"), join(installed, "packages/shared"), {
        recursive: true,
      });
      execFileSync(
        "npm",
        ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"],
        {
          cwd: installed,
          env,
          timeout: 45_000,
        },
      );
      const modules = await readdir(join(installed, "node_modules"));
      expect(modules).toContain("effect");
      expect(modules).not.toContain("@earendil-works");

      const cli = (args: Array<string>) =>
        spawnSync(
          process.execPath,
          ["--experimental-strip-types", join(PACKAGE, "cli.ts"), "triage", ...args],
          {
            cwd: installed,
            env: {
              ...env,
              NPM_CONFIG_DRY_RUN: "true",
              NPM_CONFIG_OMIT: "optional",
              NPM_CONFIG_PACKAGE_LOCK_ONLY: "true",
            },
            encoding: "utf8",
            timeout: 60_000,
          },
        );
      const sync = cli(["sync"]);
      expect({ code: sync.status, stderr: sync.stderr }).toStrictEqual({ code: 0, stderr: "" });
      expect(sync.stdout).toBe("0 merged.\n");
      const ran = cli(["--dry-run"]);
      expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
      expect(ran.stdout).toMatch(/Triage [0-9a-f]+: dry-run/u);

      const { events } = await readLedger(ledger);
      const rows = events.filter((event) => event.type === "triage");
      expect(rows).toMatchObject([{ outcome: "dry-run", model: "openai/gpt-9999-sol", verdict }]);
      const trace = String(rows[0]?.trace);
      const setup = await readFile(join(trace, "run.json"), "utf8");
      expect(JSON.parse(setup)).toMatchObject({
        extensions: [
          fixture,
          expect.stringMatching(
            /pi-feedback-triage-[^/]+\/triage-[^/]+\/packages\/pi-feedback\/index\.ts$/u,
          ),
        ],
      });
      await expect(readFile(join(trace, "install.log"), "utf8")).resolves.toContain("exit 0\n");
      await expect(readdir(trace)).resolves.not.toContain("workspace.json");
      const skipped = cli(["--group", "absent", "--dry-run"]);
      expect({ code: skipped.status, stderr: skipped.stderr }).toStrictEqual({
        code: 0,
        stderr: "",
      });
      expect(skipped.stdout).toBe("Group absent isn't ready, or has an active verdict.\n");
      await expect(readdir(dirname(trace))).resolves.toStrictEqual([basename(trace)]);
      expect(git(installed, "worktree", "list").trim().split("\n")).toHaveLength(1);
      expect(git(installed, "branch", "--list", "feedback-triage/*")).toBe("");
      expect(git(remote, "branch", "--list", "feedback-triage/*")).toBe("");
      const temps = await readdir(scratch);
      expect(temps.filter((name) => name.startsWith("pi-feedback-triage-"))).toStrictEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
