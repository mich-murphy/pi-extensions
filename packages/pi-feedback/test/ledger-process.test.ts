import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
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
