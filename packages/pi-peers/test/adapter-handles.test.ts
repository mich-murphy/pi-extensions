import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import { Handles, sessionHandle } from "../adapter/handles.js";
import { composeLabel, connectLabel } from "../adapter/label.js";

const run = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];

function runtime(sessionId: string, nonce = "1", machineId = "beta") {
  return { machineId, sessionId, runtimeNonce: nonce.repeat(32) };
}

function colliding(): [string, string] {
  const seen = new Map<string, string>();

  for (let index = 0; ; index += 1) {
    const sessionId = `session-${index}`;
    const handle = sessionHandle("beta", sessionId);
    const earlier = seen.get(handle);

    if (earlier !== undefined) {
      return [earlier, sessionId];
    }

    seen.set(handle, sessionId);
  }
}

describe("session handles", () => {
  test("a colliding prefix lengthens and a handle is never reused for another session", () => {
    const [first, second] = colliding();
    const handles = new Handles();
    const [one] = handles.list([{ peer: runtime(first), scopeId: "team" }]);
    const [two] = handles.list([{ peer: runtime(second), scopeId: "team" }]);
    assert(one);
    assert(two);
    expect(one.handle).toBe(sessionHandle("beta", first));
    expect(two.handle).toMatch(/^s-[0-9a-f]{6}$/u);
    expect(two.handle.startsWith(one.handle)).toBe(true);
    const [again] = handles.list([{ peer: runtime(second), scopeId: "team" }]);
    const [back] = handles.list([{ peer: runtime(first, "2"), scopeId: "team" }]);
    expect(again?.handle).toBe(two.handle);
    expect(back?.handle).toBe(one.handle);
    expect(handles.resolve(one.handle)?.peer).toStrictEqual(runtime(first, "2"));
  });
  test("handles are not sequential: listing order does not choose them", () => {
    const left = new Handles().list([
      { peer: runtime("a"), scopeId: "team" },
      { peer: runtime("b"), scopeId: "team" },
    ]);

    const right = new Handles().list([
      { peer: runtime("b"), scopeId: "team" },
      { peer: runtime("a"), scopeId: "team" },
    ]);

    expect(left.map((entry) => entry.handle).toSorted()).toStrictEqual(
      right.map((entry) => entry.handle).toSorted(),
    );
  });
  test("a second live runtime of one session gets /2, the bare handle binds the first", () => {
    const handles = new Handles();

    const listed = handles.list([
      { peer: runtime("same", "1"), scopeId: "team" },
      { peer: runtime("same", "2"), scopeId: "team" },
      { peer: runtime("same", "3"), scopeId: "team" },
    ]);

    const base = sessionHandle("beta", "same");
    expect(listed.map((entry) => entry.handle)).toStrictEqual([base, `${base}/2`, `${base}/3`]);
    expect(handles.resolve(base)?.peer.runtimeNonce).toBe("1".repeat(32));
    expect(handles.resolve(`${base}/2`)?.peer.runtimeNonce).toBe("2".repeat(32));
  });
  test("a changed runtime nonce rebinds the handle and marks it restarted once", () => {
    const handles = new Handles();
    expect(handles.list([{ peer: runtime("x", "1"), scopeId: "team" }])[0]?.restarted).toBe(false);
    expect(handles.list([{ peer: runtime("x", "1"), scopeId: "team" }])[0]?.restarted).toBe(false);
    expect(handles.list([{ peer: runtime("x", "2"), scopeId: "team" }])[0]?.restarted).toBe(true);
    expect(handles.list([{ peer: runtime("x", "2"), scopeId: "team" }])[0]?.restarted).toBe(false);
    expect(handles.resolve(sessionHandle("beta", "x"))?.peer.runtimeNonce).toBe("2".repeat(32));
  });
  test("an unlisted sender gets its handle, and a different runtime of it gets /2", () => {
    const handles = new Handles();
    const base = sessionHandle("beta", "y");
    expect(handles.sender(runtime("y", "1"), "team")).toBe(base);
    expect(handles.sender(runtime("y", "1"), "team")).toBe(base);
    expect(handles.sender(runtime("y", "2"), "team")).toBe(`${base}/2`);
    expect(handles.resolve(base)?.peer.runtimeNonce).toBe("1".repeat(32));
  });
  test("remembered labels stay bound to exact runtimes, sanitize text, and evict oldest entries", () => {
    const handles = new Handles(2);
    const first = runtime("a", "1");
    const restarted = runtime("a", "2");
    const second = runtime("b", "1");
    const third = runtime("c", "1");
    const [listed] = handles.list([{ peer: first, scopeId: "team" }]);
    assert(listed);
    handles.rememberLabel(first, "  fix-peers\u001b[31m  ");
    expect(handles.labelFor(first)).toBe("fix-peers [31m");
    expect(handles.labelOf(listed.handle)).toBe("fix-peers [31m");
    expect(handles.labelFor(restarted)).toBeUndefined();
    handles.list([{ peer: restarted, scopeId: "team" }]);
    expect(handles.labelOf(listed.handle)).toBeUndefined();
    handles.rememberLabel(second, "   ");
    expect(handles.labelFor(second)).toBeUndefined();
    handles.rememberLabel(second, "worktree-b");
    handles.rememberLabel(third, "worktree-c");
    expect(handles.labelFor(first)).toBeUndefined();
    expect(handles.labelFor(second)).toBe("worktree-b");
    expect(handles.labelFor(third)).toBe("worktree-c");
  });
});

function sessions(cwd: string, sessionName?: string) {
  return { getCwd: () => cwd, getSessionName: () => sessionName, getHeader: () => null };
}

describe("own label at connect", () => {
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
  });
  const facts = { configured: "Pi", machineId: "alpha", cwd: "/work/pi-extensions" };
  test("parts in priority order put the worktree first and omit redundant configured labels", () => {
    expect(composeLabel(facts)).toBe("pi-extensions · Pi");
    expect(composeLabel({ ...facts, configured: "alpha" })).toBe("pi-extensions");
    expect(composeLabel({ ...facts, configured: "alpha", cwd: "/" })).toBe("alpha");
    expect(composeLabel({ ...facts, worktree: "fix-peers" })).toBe("fix-peers · Pi");
    expect(
      composeLabel({
        ...facts,
        sessionName: "fix pi peers",
        parentSession:
          "/home/u/.pi/agent/sessions/--work--/2026-11-16T07-14-25-782Z_parent-id.jsonl",
        branch: "feat/x",
      }),
    ).toBe(
      `pi-extensions · fix pi peers · Pi · derived from ${sessionHandle("alpha", "parent-id")} · branch feat/x at connect`,
    );
  });
  test("a name that contains the separator is kept as typed", () => {
    const unnamed = { ...facts, configured: "alpha", cwd: "/" };
    expect(composeLabel({ ...unnamed, sessionName: "· · ·" })).toBe("· · ·");
    expect(composeLabel({ ...facts, sessionName: "a · a" })).toBe("pi-extensions · a · a · Pi");
  });
  test("lineage names the parent handle, never its path", () => {
    expect(
      composeLabel({
        ...facts,
        parentSession: "/a/b/2026-11-16T07-14-25-782Z_01a1e335-0775.jsonl",
      }),
    ).toContain(`derived from ${sessionHandle("alpha", "01a1e335-0775")}`);
    expect(composeLabel({ ...facts, parentSession: "/a/b/no-separator.jsonl" })).not.toContain(
      "derived from",
    );
    expect(composeLabel({ ...facts, parentSession: "/a/b/trailing_.jsonl" })).not.toContain(
      "derived from",
    );
    const label = composeLabel({ ...facts, parentSession: "/secret/dir/t_abc.jsonl" });
    expect(label).toContain(`derived from ${sessionHandle("alpha", "abc")}`);
    expect(label).not.toContain("secret");
  });
  test("control and bidi characters are stripped", () => {
    const label = composeLabel({
      ...facts,
      sessionName: "a\u001b[31mb‮c\n\td\u009b",
    });

    expect(label).toBe("pi-extensions · a [31mb c d · Pi");
    expect(label).not.toMatch(/[\p{Cc}‪-‮⁦-⁩]/u);
  });
  test("lowest parts drop first to fit 128 bytes; the worktree name is cut last", () => {
    const long = composeLabel({ ...facts, sessionName: "n".repeat(100), branch: "b".repeat(20) });
    expect(long).toBe(`pi-extensions · ${"n".repeat(100)} · Pi`);
    const name = composeLabel({ ...facts, sessionName: "界".repeat(50) });
    expect(name).toBe("pi-extensions");
    const cut = composeLabel({ ...facts, worktree: "é".repeat(100) });
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(128);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.startsWith("é".repeat(60))).toBe(true);
  });
  test("uses the Git worktree root folder name from subdirectories and falls back outside Git", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pl-wt-")));
    cleanups.push(async () => {
      await rm(root, { recursive: true, force: true });
    });
    const repo = join(root, "main-repo");
    const nested = join(repo, "packages", "api");
    const linked = join(root, "feat-auth");
    const linkedNested = join(linked, "src");
    const outside = join(root, "plain-folder");
    await mkdir(nested, { recursive: true });
    await mkdir(outside, { recursive: true });
    await run("git", ["-C", repo, "init", "-q", "-b", "feat/labels"]);
    await run("git", [
      "-C",
      repo,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    ]);
    await run("git", ["-C", repo, "worktree", "add", "-q", "-b", "auth", linked]);
    await mkdir(linkedNested, { recursive: true });

    const config = {
      machineId: "alpha",
      socketPath: "/tmp/g.sock",
      scopeIds: ["team"],
      label: "alpha",
      policies: [],
    };

    await expect(connectLabel(config, sessions(nested))).resolves.toBe("main-repo");
    await expect(connectLabel(config, sessions(linkedNested, "review"))).resolves.toBe(
      "feat-auth · review",
    );
    await expect(connectLabel(config, sessions(outside))).resolves.toBe("plain-folder");
    await expect(connectLabel(config, sessions(repo))).resolves.not.toContain("branch");
    await expect(connectLabel({ ...config, shareBranch: true }, sessions(repo))).resolves.toMatch(
      / · branch feat\/labels at connect$/u,
    );
    await expect(
      connectLabel({ ...config, shareBranch: true }, sessions(outside)),
    ).resolves.not.toContain("branch");
  });
  test("an issued name survives label eviction, and an invented one never resolves", () => {
    const handles = new Handles(1);
    const peer = runtime("y", "1");
    handles.rememberLabel(peer, "fix-auth · Pi");
    const short = handles.sender(peer, "team");
    const issued = handles.readable(short);
    expect(issued).toBe(`fix-auth-${short.slice(2)}`);
    handles.rememberLabel(runtime("z", "1"), "fix-login · Pi");

    expect(handles.labelFor(peer)).toBeUndefined();
    expect(handles.resolve(issued)?.peer).toStrictEqual(peer);
    expect(handles.resolve(`made-up-${short.slice(2)}`)).toBeUndefined();
  });
});
