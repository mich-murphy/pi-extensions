import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TEXT } from "../contract.ts";
import { transcriptEntry } from "./fixtures/delivery-oracle.ts";
import { fixture } from "./fixtures/run-store.ts";

const size = 611;
const lanes = 31;
const name = (n: number) => `worker-${n % lanes}`;
const message = (n: number) => `request-${n};`;
const tail = (text: string) => text.split("\n").at(-1) ?? "";
const byText = (left: string, right: string) => left.localeCompare(right);
const failure = (text: string) => TEXT.failed(TEXT.childNotReady, text);
const resumed = { state: "failed", text: "Failed: follow-up run ended." } as const;
let f: ReturnType<typeof fixture>;

async function expectRuns(count: number) {
  await vi.waitFor(() => {
    expect(f.runs).toHaveLength(count);
  });
}

describe("too many slow or never-ready children", () => {
  beforeEach(() => {
    f = fixture();
  });
  afterEach(async () => f.close());

  test("tells each caller whose start failed and gives the rest to the next run", async () => {
    const p = await f.open();
    const requests = Array.from({ length: size }, (_, id) => id);
    const first = requests.slice(0, lanes);
    const queued = requests.slice(lanes);
    await Promise.all(
      first.map(async (id) => p.call("spawn", { name: name(id), task: message(id) })),
    );
    const waited = queued.filter((id) => id % 2 === 0);
    const background = queued.filter((id) => id % 2 === 1);
    const answers = Promise.all(
      waited.map(async (id) => p.call("send", { to: name(id), message: message(id), wait: true })),
    );
    await Promise.all(
      background.map(async (id) => p.call("send", { to: name(id), message: message(id) })),
    );
    await expectRuns(lanes);
    const reportIds = f
      .read()
      .messages.filter(({ answer }) => answer === "report")
      .map(({ id }) => `report:${id}`);
    expect(reportIds).toHaveLength(first.length + background.length);
    for (const child of f.runs) {
      child.exit(failure(tail(child.input.first)));
    }
    await expectRuns(2 * lanes);
    for (const child of f.runs.slice(lanes)) {
      child.start();
      child.take();
      child.end(resumed);
    }
    await expect(answers).resolves.toStrictEqual(waited.map(() => ({ error: resumed.text })));
    await p.settle(false);
    const reports = f.s.entries
      .flatMap(transcriptEntry)
      .filter(({ id }) => id?.startsWith("report:") === true);
    expect(reports.map(({ id }) => String(id)).toSorted(byText)).toStrictEqual(
      reportIds.toSorted(byText),
    );
    expect(reports.map(({ text }) => tail(text)).toSorted(byText)).toStrictEqual(
      [...first.map((id) => failure(message(id))), ...background.map(() => resumed.text)].toSorted(
        byText,
      ),
    );
    await p.settle(false);
    expect(f.read().messages).toStrictEqual([]);
    expect(f.runs).toHaveLength(2 * lanes);
  }, 30_000);
});
