import { lstat, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { isLabel } from "../adapter/config.js";
import { connectLabel } from "../adapter/label.js";
import { output, trackChildren } from "./onboarding/support.native.js";
import { config } from "./support/frames.js";
import { sandbox } from "./support/sandbox.js";

async function label(cwd: string, sessionName?: string, shareBranch?: boolean) {
  return connectLabel(
    config({ label: "alpha", ...(shareBranch === undefined ? null : { shareBranch }) }),
    {
      getCwd: () => cwd,
      getSessionName: () => sessionName,
      getHeader: () => null,
    },
  );
}

function prependPath(box: Awaited<ReturnType<typeof sandbox>>, bin: string) {
  box.setEnv("PATH", [bin, process.env.PATH ?? ""].join(delimiter));
}

describe("Labels at connect", () => {
  test("a session name with direction marks creates a valid registration label", async () => {
    const box = await sandbox();
    const cwd = join(box.root, "repo");
    await mkdir(cwd);
    const registrationLabel = await label(cwd, "مرحبا\u061creview\u200e界\u200fready");
    expect(registrationLabel).toBe("repo · مرحبا review 界 ready");
    expect(isLabel(registrationLabel)).toBe(true);
  });

  test("uses the actual Git worktree and shares a named branch only when opted in", async () => {
    const box = await sandbox();
    onTestFinished(async () => {
      await box.close();
      await expect(lstat(box.root)).rejects.toMatchObject({ code: "ENOENT" });
    });
    box.setEnv("GIT_CONFIG_NOSYSTEM", "1");
    box.setEnv("GIT_CONFIG_GLOBAL", join(box.home, "gitconfig"));
    const children = trackChildren(box);
    const main = join(box.root, "main-repo");
    const nested = join(main, "packages", "api");
    const linked = join(box.root, "feat-auth");
    const linkedNested = join(linked, "src");
    const plain = join(box.root, "plain-folder");
    const git = async (...args: Array<string>) =>
      output(
        children.spawn("git", args, {
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          cwd: box.root,
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
    await git("init", "--template=", "--initial-branch=feat/labels", main);
    await git(
      "-C",
      main,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    );
    await git("-C", main, "worktree", "add", "--detach", linked);
    await Promise.all([mkdir(nested, { recursive: true }), mkdir(linkedNested), mkdir(plain)]);
    const actual = await Promise.all([
      label(nested),
      label(nested, undefined, true),
      label(linkedNested, "review", true),
      label(plain, undefined, true),
    ]);
    expect(actual).toStrictEqual([
      "main-repo",
      "main-repo · branch feat/labels at connect",
      "feat-auth · review",
      "plain-folder",
    ]);
    const bin = join(box.root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    prependPath(box, bin);
    await expect(label(nested, undefined, true)).resolves.toBe("api");
  });
});
