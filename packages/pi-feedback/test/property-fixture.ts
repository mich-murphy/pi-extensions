import { appendFile, chmod, mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import { registerFeedback } from "../feedback.ts";
import type { FeedbackParams } from "../feedback.ts";
import { ledgerPath } from "../ledger.ts";
import type { LedgerEvent } from "../ledger.ts";
import { fakeClock } from "./events.ts";
import { fakePi } from "./fake-pi.ts";

export const reportParams: FeedbackParams = {
  kind: "workaround",
  area: "pi-claude",
  component: "pi-claude",
  summary: "Synthetic report",
  expected: "Stable output",
  actual: "Output changed",
  impact: "slowed",
};

export type WriteFault = "landed" | "lost";

type BufferWrite = (
  this: FileHandle,
  buffer: Uint8Array,
) => Promise<{ bytesWritten: number; buffer: Uint8Array }>;

function hasWrite(prototype: unknown): prototype is { write: BufferWrite } {
  return (
    typeof prototype === "object" &&
    prototype !== null &&
    "write" in prototype &&
    typeof prototype.write === "function"
  );
}

async function fileWrites(write: (this: FileHandle, buffer: Uint8Array) => Promise<Uint8Array>) {
  const probe = await open(import.meta.filename, "r");
  const prototype = Reflect.getPrototypeOf(probe);
  await probe.close();

  if (!hasWrite(prototype)) {
    throw new Error("Expected FileHandle.write on the handle prototype.");
  }

  const original = prototype.write;
  const spy = vi.spyOn(prototype, "write").mockImplementation(async function (
    this: FileHandle,
    buffer: Uint8Array,
  ) {
    return original.call(this, await write.call(this, buffer));
  });
  return {
    original,
    restore: () => {
      spy.mockRestore();
    },
  };
}

export async function faultNextWrites(fault: WriteFault, times: number): Promise<() => number> {
  let left = times;
  const { original, restore } = await fileWrites(async function (buffer) {
    if (left <= 0) {
      return buffer;
    }
    left -= 1;
    if (fault === "landed") {
      await original.call(this, buffer);
    }
    throw new Error(`synthetic ${fault} write fault`);
  });
  return () => {
    restore();
    return times - left;
  };
}

export async function shortenWrites(): Promise<() => void> {
  const { restore } = await fileWrites(async (buffer) => buffer.subarray(0, -1));
  return restore;
}

export async function moveOnNextWrite(file: string, target: string): Promise<() => void> {
  let moved = false;
  const { restore } = await fileWrites(async (buffer) => {
    if (!moved) {
      moved = true;
      await rename(file, target);
    }
    return buffer;
  });
  return restore;
}

export async function holdNextCallWrite(fault?: WriteFault) {
  const entered = Promise.withResolvers<undefined>();
  const held = Promise.withResolvers<undefined>();
  let holding = true;
  const { original, restore } = await fileWrites(async function (buffer) {
    if (!holding || !Buffer.from(buffer).includes('"type":"calls"')) {
      return buffer;
    }
    holding = false;
    entered.resolve(undefined);
    await held.promise;
    if (fault === "landed") {
      await original.call(this, buffer);
    }
    if (fault !== undefined) {
      throw new Error(`synthetic ${fault} write fault`);
    }
    return buffer;
  });
  return {
    entered: entered.promise,
    release: () => {
      held.resolve(undefined);
    },
    restore,
  };
}

export function summedCalls(
  events: ReadonlyArray<LedgerEvent>,
): Map<string, { calls: number; failures: number }> {
  const sums = new Map<string, { calls: number; failures: number }>();
  for (const event of events) {
    if (event.type !== "calls") {
      continue;
    }
    for (const [tool, counts] of Object.entries(event.tools)) {
      const key = `${event.session} ${tool}`;
      const known = sums.get(key) ?? { calls: 0, failures: 0 };
      sums.set(key, {
        calls: known.calls + counts.calls,
        failures: known.failures + counts.failures,
      });
    }
  }
  return new Map([...sums].toSorted(([a], [b]) => a.localeCompare(b)));
}

export async function withBlockedAppend(file: string, action: () => Promise<void>) {
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, "", { mode: 0o600 });
  await chmod(file, 0o400);
  try {
    await action();
  } finally {
    await chmod(file, 0o600);
  }
}

export async function withFeedback<T>(
  check: (fixture: {
    readonly root: string;
    readonly ledger: string;
    readonly pi: ReturnType<typeof fakePi>;
    readonly settings: Parameters<typeof registerFeedback>[1];
  }) => Promise<T>,
  options?: Pick<Parameters<typeof registerFeedback>[1], "writeWarning" | "compact">,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "feedback-property-"));
  try {
    const agentDir = join(root, "agent");
    const ledger = ledgerPath(agentDir);
    const pi = fakePi(root, agentDir);
    const settings = {
      ledger,
      packagesDir: root,
      ownPackages: ["pi-claude", "pi-skills"],
      agentDir,
      home: root,
      piVersion: "test",
      clock: fakeClock(),
      ...options,
    };
    registerFeedback(pi.pi, settings);
    return await check({ root, ledger, pi, settings });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
