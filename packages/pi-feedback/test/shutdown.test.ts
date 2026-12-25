import { readFile } from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { parseLedger, readLedger } from "../ledger.ts";
import {
  faultNextWrites,
  holdNextCallWrite,
  summedCalls,
  withFeedback,
} from "./property-fixture.ts";

const WARN = "tool-call count batch";

function beginShutdown(
  pi: Parameters<Parameters<typeof withFeedback>[0]>[0]["pi"],
  entered: Promise<undefined>,
  stage: string,
) {
  if (stage === "agent_end") {
    return { running: pi.runEnd(), shutdown: entered.then(pi.shutdown) };
  }
  return { running: undefined, shutdown: pi.shutdown() };
}

describe("feedback shutdown", () => {
  test("persists a nested result that finishes during a shutdown write", async () => {
    await withFeedback(async ({ pi, ledger }) => {
      await pi.end("read", false, "OK");
      pi.nestedStart("parent", "late", "bash", {});
      const hold = await holdNextCallWrite();
      const shutdown = pi.shutdown();
      try {
        await hold.entered;
        await pi.nestedEnd("parent", "late", "bash", false, "OK");
      } finally {
        hold.release();
        await shutdown;
        hold.restore();
      }
      const { events } = await readLedger(ledger);
      expect(summedCalls(events)).toStrictEqual(
        new Map([
          ["session-a bash", { calls: 1, failures: 0 }],
          ["session-a read", { calls: 1, failures: 0 }],
        ]),
      );
    });
  });

  test("persists a nested result that finishes while shutdown waits for compaction", async () => {
    const compacting = Promise.withResolvers<undefined>();
    await withFeedback(
      async ({ pi, ledger }) => {
        pi.start("startup");
        await pi.ready();
        pi.nestedStart("parent", "late", "bash", {});
        const shutdown = pi.shutdown();
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        await pi.nestedEnd("parent", "late", "bash", false, "OK");
        compacting.resolve(undefined);
        await shutdown;
        const { events } = await readLedger(ledger);
        expect(summedCalls(events)).toStrictEqual(
          new Map([["session-a bash", { calls: 1, failures: 0 }]]),
        );
      },
      {
        compact: async () => {
          await compacting.promise;
        },
      },
    );
  });

  test("overlapping shutdowns share two attempts and one warning", async () => {
    const warn = vi.fn<(text: string) => void>();
    await withFeedback(
      async ({ pi, ledger }) => {
        await pi.end("read", false, "OK");
        const restore = await faultNextWrites("landed", 4);
        try {
          await Promise.all([pi.shutdown(), pi.shutdown()]);
          const raw = parseLedger(await readFile(ledger, "utf8")).events;
          expect({
            raw: raw.length,
            ids: new Set(raw.map(({ id }) => id)).size,
            warnings: warn.mock.calls.length,
          }).toStrictEqual({ raw: 2, ids: 1, warnings: 1 });
        } finally {
          restore();
        }
      },
      { writeWarning: warn },
    );
  });

  test.each(["shutdown", "agent_end"])(
    "reports a stalled %s append before the Pi deadline",
    async (stage) => {
      const warn = vi.fn<(text: string) => void>();
      await withFeedback(
        async ({ pi }) => {
          await pi.end("read", false, "OK");
          const hold = await holdNextCallWrite();
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const { running, shutdown } = beginShutdown(pi, hold.entered, stage);
          let completed = false;
          const settled = shutdown.then(() => {
            completed = true;
            return completed;
          });
          try {
            await hold.entered;
            await pi.nestedEnd("parent", "late", "bash", false, "OK");
            await vi.advanceTimersByTimeAsync(2000);
            expect({ completed, warnings: warn.mock.calls.map(([text]) => text) }).toStrictEqual({
              completed: true,
              warnings: [
                expect.stringContaining("2 tool-call count batches could not be confirmed"),
              ],
            });
          } finally {
            hold.release();
            await Promise.all([running, settled]);
            vi.useRealTimers();
            hold.restore();
          }
        },
        { writeWarning: warn },
      );
    },
  );

  test("a stalled agent_end lets Pi reach shutdown and warn within its deadline", async () => {
    const warn = vi.fn<(text: string) => void>();
    await withFeedback(
      async ({ pi }) => {
        await pi.end("read", false, "OK");
        const hold = await holdNextCallWrite();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const running = pi.runEnd().then(pi.shutdown);
        try {
          await hold.entered;
          await vi.advanceTimersByTimeAsync(3000);
          expect(warn.mock.calls).toStrictEqual([[expect.stringContaining(WARN)]]);
        } finally {
          hold.release();
          await running;
          vi.useRealTimers();
          hold.restore();
        }
      },
      { writeWarning: warn },
    );
  });

  test("broken stderr cannot reject shutdown", async () => {
    const pipeError = Object.assign(new Error("broken stderr"), { code: "EPIPE" });
    const warn = vi.fn<(text: string) => void>().mockImplementation(() => {
      throw pipeError;
    });
    await withFeedback(
      async ({ pi }) => {
        await pi.end("read", false, "OK");
        const restore = await faultNextWrites("lost", 2);
        const stream = vi.spyOn(process.stderr, "write").mockImplementation(() => {
          throw pipeError;
        });
        try {
          await expect(pi.shutdown()).resolves.toBeUndefined();
          expect(warn).toHaveBeenCalledOnce();
        } finally {
          restore();
          stream.mockRestore();
        }
      },
      { writeWarning: warn },
    );
  });

  test("preserves tool names permitted by Pi and still decodes old calls rows", async () => {
    await withFeedback(async ({ pi, ledger }) => {
      await pi.end("read", false, "OK");
      await pi.runEnd();
      const names = ["_lookup", "__proto__", "constructor", "", "工具🔎", "x".repeat(129)];
      await Promise.all(names.map(async (name) => pi.end(name, false, "OK")));
      await pi.shutdown();
      const { events, skipped } = await readLedger(ledger);
      const tools = events
        .filter((event) => event.type === "calls")
        .map((event) => Object.entries(event.tools));
      expect({ tools, skipped }).toStrictEqual({
        tools: [
          [["read", { calls: 1, failures: 0 }]],
          names.toSorted().map((name) => [name, { calls: 1, failures: 0 }]),
        ],
        skipped: 0,
      });
    });
  });
});
