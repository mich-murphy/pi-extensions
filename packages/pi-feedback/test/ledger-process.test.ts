import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { appendEvent, ledgerPath, readLedger } from "../ledger.ts";
import { fakeClock, signal } from "./events.ts";

const workers = 4;
const appends = 16;
const errorText = `two lines\n${"界".repeat(1750)}\nend`;
const ledgerModule = JSON.stringify(new URL("../ledger.ts", import.meta.url).href);
const eventsModule = JSON.stringify(new URL("./events.ts", import.meta.url).href);
const signalDraft = {
  type: "signal",
  owner: "pi-claude",
  fingerprint: "read: ENOENT",
  tool: "read",
  session: "contender",
  error: "synthetic diagnostic",
} as const;
const worker = `
import { appendEvent } from ${ledgerModule};
import { fakeClock } from ${eventsModule};
import { once } from 'node:events';
const [file, start] = process.argv.slice(1);
const clock = fakeClock(Number(start));
const go = once(process, 'message');
process.send('ready');
await go;
for (let i = 0; i < ${appends}; i++) {
  await appendEvent(file, { type: 'signal', owner: 'pi-claude', fingerprint: 'read: ENOENT',
    tool: 'read', session: 'worker-' + (Number(start) + i), error: ${JSON.stringify(errorText)} }, clock);
}
process.disconnect();
`;

const holder = `
import { once } from 'node:events';
import { open } from 'node:fs/promises';
import { tryLock } from ${JSON.stringify(import.meta.resolve("fs-native-extensions"))};
const [file, fragment, suffix] = process.argv.slice(1);
const handle = await open(file, 'a+');
if (!tryLock(handle.fd)) throw new Error('Expected to acquire the ledger lock');
if (fragment !== '') await handle.appendFile(fragment);
const release = once(process, 'message');
process.send('locked');
await release;
if (suffix !== '') await handle.appendFile(suffix);
await handle.close();
process.disconnect();
`;

const noAddonWriter = `
import assert from 'node:assert/strict';
import { appendEvent, readLedger } from ${ledgerModule};
import { fakeClock } from ${eventsModule};
const file = process.argv[1];
assert.equal((await readLedger(file)).events.length, 1);
await assert.rejects(appendEvent(file, ${JSON.stringify(signalDraft)}, fakeClock(10)), {
  message: 'Could not load the feedback ledger lock; nothing was written.',
});
process.send('checked');
process.disconnect();
`;

function launch(root: string, args: ReadonlyArray<string>, deadline: AbortSignal) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: { HOME: root, PI_CODING_AGENT_DIR: root },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const ready: Promise<ReadonlyArray<unknown>> = once(child, "message", { signal: deadline });
  const closed: Promise<ReadonlyArray<unknown>> = once(child, "close", { signal: deadline });
  return { child, ready, closed, stderr: () => stderr };
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return;
  }
  const exited = once(child, "exit", { signal: AbortSignal.timeout(2000) });
  child.kill("SIGKILL");
  await exited;
}

type Writer = ReturnType<typeof launch>;

async function releaseWriters(processes: ReadonlyArray<Writer>): Promise<void> {
  const messages = await Promise.all(processes.map(async ({ ready }) => ready));
  const labels = messages.map(([message]: ReadonlyArray<unknown>) => message);
  expect(labels).toStrictEqual(processes.map(() => "ready"));
  for (const { child } of processes) {
    child.send("go");
  }
}

async function checkExit({ closed, stderr }: Writer): Promise<void> {
  const status = await closed;
  expect({ status, stderr: status[0] === 0 ? "" : stderr() }).toStrictEqual({
    status: [0, null],
    stderr: "",
  });
}

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pi-feedback-process-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runWriters(
  root: string,
  file: string,
  starts: ReadonlyArray<number>,
): Promise<void> {
  const deadline = AbortSignal.timeout(12_000);
  const processes = starts.map((start) =>
    launch(root, ["--input-type=module", "--eval", worker, file, String(start)], deadline),
  );
  try {
    await Promise.all([
      releaseWriters(processes),
      ...processes.map(async (writer) => checkExit(writer)),
    ]);
  } finally {
    await Promise.all(processes.map(async ({ child }) => stop(child)));
  }
}

const starts = Array.from({ length: workers }, (_, i) => 10 + i * appends);
const anchor = signal({ n: 1, session: "existing" });
const prefix = `${JSON.stringify(anchor)}\n`;
const expected = starts.flatMap((start) =>
  Array.from({ length: appends }, (_, i) => {
    const n = start + i;
    return signal({ n, session: `worker-${n}`, error: errorText });
  }),
);

const appendContender = async (file: string) => appendEvent(file, signalDraft, fakeClock(10));

async function withHolder(
  fragment: string,
  suffix: string,
  run: (file: string, process: Writer) => Promise<void>,
): Promise<void> {
  await withRoot(async (root) => {
    const file = join(root, "ledger.jsonl");
    await writeFile(file, prefix, { mode: 0o600 });
    const process = launch(
      root,
      ["--input-type=module", "--eval", holder, file, fragment, suffix],
      AbortSignal.timeout(4000),
    );
    try {
      const [message]: ReadonlyArray<unknown> = await Promise.race([process.ready, process.closed]);
      expect(message).toBe("locked");
      await run(file, process);
    } finally {
      await stop(process.child);
    }
  });
}

const fragment = '{"type":"signal",';

async function busyDeadline(): Promise<never> {
  return once(AbortSignal.timeout(2000), "abort").then(() => {
    throw new Error("The contender did not finish while the holder owned the lock.");
  });
}

describe.skipIf(process.platform === "win32")("concurrent POSIX ledger writers", () => {
  test(
    "preserves whole rows from independent concurrent POSIX writers",
    async () =>
      withRoot(async (root) => {
        const file = join(root, "ledger.jsonl");
        await writeFile(file, prefix);
        await runWriters(root, file, starts);

        const raw = await readFile(file, "utf8");
        expect(raw.startsWith(prefix)).toBe(true);
        expect(raw.endsWith("\n")).toBe(true);
        expect(raw.split("\n")).toHaveLength(2 + workers * appends);
        const { events, skipped } = await readLedger(file);
        expect(skipped).toBe(0);
        expect(events.toSorted((a, b) => a.id.localeCompare(b.id))).toStrictEqual([
          anchor,
          ...expected,
        ]);
      }),
    17_000,
  );

  test("creates a private ledger during concurrent first appends", async () =>
    withRoot(async (root) => {
      const file = ledgerPath(root);
      await runWriters(root, file, starts);
      const [directory, ledger, raw] = await Promise.all([
        stat(join(root, "harness-feedback")),
        stat(file),
        readFile(file, "utf8"),
      ]);
      expect(directory.mode & 0o777).toBe(0o700);
      expect(ledger.mode & 0o777).toBe(0o600);
      expect(raw.split("\n")).toHaveLength(1 + workers * appends);
      const { events, skipped } = await readLedger(file);
      expect({
        events: events.toSorted((a, b) => a.id.localeCompare(b.id)),
        skipped,
      }).toStrictEqual({
        events: expected,
        skipped: 0,
      });
    }));

  test.each([
    { tail: "clean", bytes: "", repair: "", skipped: 0 },
    { tail: "torn", bytes: fragment, repair: "\n", skipped: 1 },
  ])(
    "appends after SIGKILL releases the lock on a $tail tail",
    async ({ bytes, repair, skipped }) =>
      withHolder(bytes, "", async (file, { child, closed }) => {
        await expect(readFile(file, "utf8")).resolves.toBe(prefix + bytes);
        expect(child.kill("SIGKILL")).toBe(true);
        await expect(closed).resolves.toStrictEqual([null, "SIGKILL"]);
        const saved = await appendContender(file);
        await expect(readFile(file, "utf8")).resolves.toBe(
          `${prefix}${bytes}${repair}${JSON.stringify(saved)}\n`,
        );
        await expect(readLedger(file)).resolves.toStrictEqual({ events: [anchor, saved], skipped });
      }),
  );

  test("does not append while a live holder owns the lock or after reporting busy", async () => {
    const inFlight = signal({ n: 2, session: "holder" });
    const row = JSON.stringify(inFlight);
    return withHolder(row.slice(0, -1), "}\n", async (file, process) => {
      const pending = appendContender(file);
      try {
        await expect(Promise.race([pending, busyDeadline()])).rejects.toThrow(
          "The feedback ledger is busy; nothing was written.",
        );
        await expect(readFile(file, "utf8")).resolves.toBe(prefix + row.slice(0, -1));
      } finally {
        process.child.send("release");
        await checkExit(process);
        await pending.catch(() => undefined);
      }

      const completed = `${prefix}${row}\n`;
      await expect(readFile(file, "utf8")).resolves.toBe(completed);
      const saved = await appendContender(file);
      await expect(readFile(file, "utf8")).resolves.toBe(`${completed}${JSON.stringify(saved)}\n`);
      await expect(readLedger(file)).resolves.toStrictEqual({
        events: [anchor, inFlight, saved],
        skipped: 0,
      });
    });
  });

  test("keeps reads available and refuses writes when the native lock cannot load", async () =>
    withRoot(async (root) => {
      const file = join(root, "ledger.jsonl");
      await writeFile(file, prefix);
      const process = launch(
        root,
        ["--no-addons", "--input-type=module", "--eval", noAddonWriter, file],
        AbortSignal.timeout(4000),
      );
      try {
        const [, received] = await Promise.all([checkExit(process), process.ready]);
        const [message]: ReadonlyArray<unknown> = received;
        expect(message).toBe("checked");
        await expect(readFile(file, "utf8")).resolves.toBe(prefix);
      } finally {
        await stop(process.child);
      }
    }));
});
