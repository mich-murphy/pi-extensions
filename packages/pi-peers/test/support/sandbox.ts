import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { mkdtempSocket } from "../../../../test-support/socket-temp-dir.js";

export type Cleanup = () => Promise<void>;

export type Sandbox = {
  readonly root: string;
  readonly home: string;
  readonly agentDir: string;
  readonly signal: AbortSignal;
  readonly setEnv: (name: string, value: string | undefined) => void;
  readonly cleanup: (run: Cleanup) => void;
  readonly close: Cleanup;
};

function changeEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, name);
  } else {
    process.env[name] = value;
  }
}

export async function sandbox(): Promise<Sandbox> {
  const root = await mkdtempSocket("po-", {
    suffixBytes: "h/.pi/pi-peers/0123456789abcdef/s".length,
  });
  const home = join(root, "h");
  const agentDir = join(root, "a");
  const original = new Map<string, string | undefined>();
  const cleanups: Array<Cleanup> = [];
  const lifetime = new AbortController();
  const close = async (): Promise<void> => {
    if (lifetime.signal.aborted) {
      return;
    }
    lifetime.abort();
    const failures: Array<unknown> = [];
    let done = Promise.resolve();
    for (const run of cleanups.toReversed()) {
      done = done.then(run).catch((error: unknown) => {
        failures.push(error);
      });
    }
    await done;
    for (const [name, value] of original) {
      changeEnv(name, value);
    }
    const retired = `${root}-retired`;
    await rename(root, retired);
    await rm(retired, { force: true, recursive: true });
    if (failures.length !== 0) {
      throw new AggregateError(failures, "Onboarding sandbox cleanup failed");
    }
  };
  onTestFinished(close);
  await mkdir(home, { mode: 0o700 });
  const setEnv = (name: string, value: string | undefined): void => {
    if (!original.has(name)) {
      original.set(name, process.env[name]);
    }
    changeEnv(name, value);
  };
  setEnv("HOME", home);
  setEnv("PI_CODING_AGENT_DIR", agentDir);

  return {
    root,
    home,
    agentDir,
    signal: lifetime.signal,
    setEnv,
    close,
    cleanup: (run) => {
      cleanups.push(run);
    },
  };
}
