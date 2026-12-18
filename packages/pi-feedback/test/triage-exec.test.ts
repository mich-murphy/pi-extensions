import { spawnSync } from "node:child_process";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { run } from "../triage-exec.ts";

const runner = fileURLToPath(new URL("../triage-exec.ts", import.meta.url));
const NO_DESCRIPTORS = `
import { closeSync, openSync, writeSync } from "node:fs";
const { run } = await import(process.argv[1]);
const descriptors = [];
try {
  while (true) descriptors.push(openSync("/dev/null", "r"));
} catch (error) {
  if (error.code !== "EMFILE") throw error;
}
try {
  await run(process.execPath, ["-e", ""]);
} catch (error) {
  writeSync(1, String(error.code) + "\\n");
} finally {
  for (const fd of descriptors) closeSync(fd);
}
`;

function denySignal(denied: string) {
  const kill = process.kill.bind(process);

  return vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal === denied) {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    }

    return kill(pid, signal);
  });
}

describe("triage process execution", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("a spawn error with no pipes rejects with EMFILE, not an unhandled exception", () => {
    const child = spawnSync(
      "sh",
      [
        "-c",
        'ulimit -n 64 && exec "$@"',
        "fixture",
        process.execPath,
        "--input-type=module",
        "-e",
        NO_DESCRIPTORS,
        runner,
      ],
      { encoding: "utf8", timeout: 3000 },
    );
    expect({ code: child.status, stdout: child.stdout, stderr: child.stderr }).toStrictEqual({
      code: 0,
      stdout: "EMFILE\n",
      stderr: "",
    });
  });

  test("a synchronous pipe setup error rejects and stops the run", async () => {
    const error = new Error("fixture capture setup failed");
    vi.spyOn(Socket.prototype, "setEncoding").mockImplementationOnce(() => {
      throw error;
    });

    const kill = vi.spyOn(process, "kill");
    await expect(run(process.execPath, ["-e", "setTimeout(() => {}, 1000)"])).rejects.toBe(error);
    expect(kill).toHaveBeenCalledWith(expect.any(Number), "SIGKILL");
  });

  test.each(["SIGTERM", "SIGKILL"])("a denied %s still allows bounded shutdown", async (denied) => {
    vi.useFakeTimers();
    const kill = denySignal(denied);
    const { promise: ready, resolve } = Promise.withResolvers<undefined>();
    const ran = run(process.execPath, ["-e", 'console.log("ready"); setTimeout(() => {}, 1000)'], {
      timeout: 10,
      onStdout: () => {
        resolve(undefined);
      },
    });
    await ready;
    await vi.runAllTimersAsync();
    await expect(ran).resolves.toStrictEqual({
      code: 1,
      stdout: "ready\n",
      stderr: "",
      timedOut: true,
    });
    expect(kill).toHaveBeenCalledWith(expect.any(Number), denied);
  });
});
