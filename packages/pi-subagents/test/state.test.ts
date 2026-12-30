import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TEXT } from "../contract.ts";
import { openStore } from "../state.ts";

const holder = fileURLToPath(new URL("fixtures/lock-holder.ts", import.meta.url));

describe("state lock", () => {
  let dir: string;
  let file: string;
  let folder: string;
  const store = (io?: Parameters<typeof openStore>[3]) =>
    openStore(file, "owner", () => undefined, io);

  function replaceLock() {
    rmSync(folder, { recursive: true });
    mkdirSync(folder);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "store-lock-"));
    file = join(dir, "owner.json");
    folder = `${file}.lock`;
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a lock the library gave up is not released again", () => {
    const unlock = vi.fn<() => void>();
    const warnings: Array<() => void> = [];
    const mine = store({
      lock(_file, compromised) {
        warnings.push(compromised);
        return unlock;
      },
    });
    mine.claim();
    warnings[0]?.();
    mine.release();
    expect(unlock).not.toHaveBeenCalled();
  });

  test("a parent whose lock was taken saves nothing and leaves its successor’s lock alone", () => {
    const mine = store();
    const successor = store();
    mine.claim();
    mine.commit(mine.get());
    rmSync(folder, { recursive: true });
    successor.claim();
    expect(() => {
      mine.commit(mine.get());
    }).toThrow(TEXT.takenOver);
    mine.release();
    expect(() => {
      store().claim();
    }).toThrow(TEXT.heldElsewhere);
    expect(successor.owns()).toBe(true);
    successor.release();
  });

  test("a former owner stops renewing once its folder is replaced, even with equal lock times", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const told = [vi.fn<() => void>(), vi.fn<() => void>()] as const;
    const mine = openStore(file, "owner", told[0]);
    const successor = openStore(file, "owner", told[1]);
    mine.claim();
    const { mtimeMs } = statSync(folder);
    rmSync(folder, { recursive: true });
    successor.claim();
    expect(statSync(folder).mtimeMs).toBe(mtimeMs);
    vi.advanceTimersByTime(20_000);
    expect(told[0]).toHaveBeenCalledOnce();
    expect(told[1]).not.toHaveBeenCalled();
    expect(successor.owns()).toBe(true);
    successor.release();
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a claim that was lost is not renewed when its own folder comes back", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const mine = store();
    mine.claim();
    renameSync(folder, `${folder}.aside`);
    expect(mine.owns()).toBe(false);
    renameSync(`${folder}.aside`, folder);
    mine.release();
    vi.advanceTimersByTime(20_000);
    expect(vi.getTimerCount()).toBe(0);
    const next = store();
    next.claim();
    next.release();
  });

  test("a claim whose folder has already gone is not treated as held", () => {
    const mine = openStore(file, "owner", () => undefined, { stat: () => undefined });
    mine.claim();
    expect(mine.owns()).toBe(false);
  });

  test("a former owner’s release leaves a successor in the same process renewing", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const mine = store();
    const successor = store();
    mine.claim();
    rmSync(folder, { recursive: true });
    successor.claim();
    mine.release();
    vi.advanceTimersByTime(20_000);
    expect(successor.owns()).toBe(true);
    expect(() => {
      store().claim();
    }).toThrow(TEXT.heldElsewhere);
    successor.release();
  });

  test("a failed check while releasing stops renewal, so the lock can go stale", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stat = vi.fn<(path: string) => Stats | undefined>((path) =>
      statSync(path, { throwIfNoEntry: false }),
    );
    const mine = store({ stat });
    mine.claim();
    expect(vi.getTimerCount()).toBe(1);
    stat.mockImplementationOnce(() => {
      throw new Error("synthetic EACCES");
    });
    expect(() => {
      mine.release();
    }).toThrow("synthetic EACCES");
    expect(vi.getTimerCount()).toBe(0);
    const old = new Date(Date.now() - 11_000);
    utimesSync(folder, old, old);
    const next = store();
    next.claim();
    expect(next.owns()).toBe(true);
    next.release();
  });

  test.each([
    ["its own lock is removed", () => undefined, false],
    ["a successor’s lock is kept", replaceLock, true],
  ])("when a process exits, %s", async (_name, before, kept) => {
    const child = spawn(process.execPath, [holder, file], { stdio: ["pipe", "pipe", "inherit"] });
    const exited = once(child, "exit");
    await once(child.stdout, "data");
    expect(existsSync(folder)).toBe(true);
    before();
    child.stdin.end();
    await expect(exited).resolves.toStrictEqual([0, null]);
    expect(existsSync(folder)).toBe(kept);
  });
});
