import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { compactLedger } from "../compact.ts";
import { readLedger } from "../ledger.ts";
import { signal } from "./events.ts";

const workers = 4;
const appends = 16;
const errorText = `two lines\n${"界".repeat(1750)}\nend`;
const worker = `
import { appendEvent } from ${JSON.stringify(new URL("../ledger.ts", import.meta.url).href)};
import { fakeClock } from ${JSON.stringify(new URL("./events.ts", import.meta.url).href)};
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

const killedCompaction = `
import { open } from 'node:fs/promises';
import { compactLedger } from ${JSON.stringify(new URL("../compact.ts", import.meta.url).href)};
const probe = await open(process.execPath, 'r');
const handles = Object.getPrototypeOf(probe);
await probe.close();
const write = handles.write;
handles.write = async function (bytes) {
  await write.call(this, bytes.subarray(0, Math.floor(bytes.length / 2)));
  await new Promise((resolve) => setTimeout(resolve, 200));
  process.kill(process.pid, 'SIGKILL');
  await new Promise(() => {});
};
await compactLedger(process.argv[1], new Date('2027-01-01T00:00:00.000Z'), true);
`;

function launch(root: string, file: string, start: number, deadline: AbortSignal) {
  const child = spawn(
    process.execPath,
    ["--input-type=module", "--eval", worker, file, String(start)],
    {
      cwd: root,
      env: { HOME: root, PI_CODING_AGENT_DIR: root },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const ready = once(child, "message", { signal: deadline });
  const closed = once(child, "close", { signal: deadline });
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

describe("concurrent POSIX ledger writers", () => {
  test.skipIf(process.platform === "win32").each([
    { tail: "", skipped: 0 },
    { tail: '{"type":"signal","error":"', skipped: 1 },
  ])(
    "preserves whole rows from independent concurrent POSIX writers (torn rows: $skipped)",
    async ({ tail, skipped: expectedSkipped }) => {
      const root = await mkdtemp(join(tmpdir(), "pi-feedback-process-"));
      const processes: Array<ReturnType<typeof launch>> = [];
      try {
        const file = join(root, "ledger.jsonl");
        const anchor = signal({ n: 1, session: "existing" });
        const prefix = `${JSON.stringify(anchor)}\n${tail}`;
        await writeFile(file, prefix);
        const deadline = AbortSignal.timeout(12_000);
        const starts = Array.from({ length: workers }, (_, i) => 10 + i * appends);
        processes.push(...starts.map((start) => launch(root, file, start, deadline)));
        await Promise.all([
          releaseWriters(processes),
          ...processes.map(async (process) => checkExit(process)),
        ]);

        const raw = await readFile(file, "utf8");
        expect(raw.startsWith(prefix)).toBe(true);
        expect(raw.endsWith("\n")).toBe(true);
        const lines = raw.split("\n");
        expect(lines.filter(Boolean)).toHaveLength(1 + expectedSkipped + workers * appends);
        expect(lines.length).toBeLessThanOrEqual(2 + workers * (appends + expectedSkipped));
        const { events, skipped } = await readLedger(file);
        const expected = starts.flatMap((start) =>
          Array.from({ length: appends }, (_, i) => {
            const n = start + i;
            return signal({ n, session: `worker-${n}`, error: errorText });
          }),
        );
        expect(skipped).toBe(expectedSkipped);
        expect(events.toSorted((a, b) => a.id.localeCompare(b.id))).toStrictEqual([
          anchor,
          ...expected,
        ]);
      } finally {
        try {
          await Promise.all(processes.map(async ({ child }) => stop(child)));
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    },
    17_000,
  );
});

describe("a compaction killed while it writes rows back", () => {
  test.skipIf(process.platform === "win32")(
    "loses no row, and a later compaction finishes the work",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "pi-feedback-killed-"));
      const file = join(root, "ledger.jsonl");
      const rows = [1, 2, 3].map((n) => signal({ n, session: `s${n}` }));
      await writeFile(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
      const child = spawn(
        process.execPath,
        ["--input-type=module", "--eval", killedCompaction, file],
        { cwd: root, env: { HOME: root, PI_CODING_AGENT_DIR: root }, stdio: "ignore" },
      );
      try {
        const status: unknown = await once(child, "close", { signal: AbortSignal.timeout(12_000) });
        expect(status).toStrictEqual([null, "SIGKILL"]);
        const leftover: unknown = expect.stringMatching(/^ledger\.jsonl\.compact-/u);
        const names = await readdir(root);
        expect(names.toSorted()).toStrictEqual(["ledger.jsonl", leftover]);
        await expect(readLedger(file)).resolves.toStrictEqual({ events: rows, skipped: 1 });

        await compactLedger(file, new Date("2027-01-02T00:00:00.000Z"));
        const after = await readdir(root);
        expect(after.toSorted()).toStrictEqual(["ledger.jsonl", "ledger.jsonl.compacted"]);
        await expect(readLedger(file)).resolves.toStrictEqual({ events: rows, skipped: 0 });
      } finally {
        await stop(child);
        await rm(root, { recursive: true, force: true });
      }
    },
    17_000,
  );
});
