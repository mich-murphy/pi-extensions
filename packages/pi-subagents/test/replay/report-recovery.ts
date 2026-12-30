import { differs, reportLoopDefects } from "./run-observation.ts";
import { answer, nextTimer } from "./section15-harness.ts";
import type { Board } from "./section15-harness.ts";

export type ReportRecovery = {
  kind: "report-recovery";
  first: boolean;
  boundary: "retry" | "close" | "crash" | "save-close" | "save-crash";
  retryFailures: number;
};

async function takeOne(b: Board, first: boolean) {
  await b.spawn("A");
  await b.spawn("B");
  await b.spawn("C");
  b.begin("A");
  const earlier = await b.send("B", false, "A");
  const later = await b.send("C", false, "A");
  if (first) {
    await b.end("A", answer("become idle"));
  }
  await b.end("B", answer("earlier report"));
  b.begin("A")?.take();
  await b.end("C", answer("later report"));
  return { taken: `report:${earlier.id}`, unread: `report:${later.id}` };
}

function received(b: Board) {
  return b.inspect("A").filter(({ id }) => id?.startsWith("report:") === true);
}

export function recoveredDeliveryDefects(
  taken: string,
  unread: string,
  after: ReturnType<typeof received>,
  owed: ReadonlyArray<string>,
) {
  return [
    ...differs("read reports do not become owed again after wake", owed, []),
    ...differs(
      "both report IDs delivered once, in order",
      after.map(({ id }) => id),
      [taken, unread],
    ),
    ...reportLoopDefects(after),
  ];
}

export async function recoverTakenReport(b: Board, config: ReportRecovery) {
  const { taken, unread } = await takeOne(b, config.first);
  const before = received(b);
  const failed = config.boundary.startsWith("save-") || config.boundary === "retry";
  const reopens = config.boundary !== "retry";
  if (failed) {
    b.f.rejectSaves(1 + config.retryFailures);
    await b.end("A", answer("taken report run ended"), false);
    for (let index = 0; index < config.retryFailures; index += 1) {
      await nextTimer();
    }
  }
  if (reopens) {
    await b.f.reopen(config.boundary.endsWith("crash"));
  } else {
    await nextTimer();
    await b.end("A", answer("second report after retry"));
  }
  const outstanding = b.f.saved().messages.filter(({ id }) => id === taken || id === unread);
  await b.send("A");
  await b.end("A", answer("after new wake"));
  const after = received(b);
  return {
    defects: [
      ...differs(
        "first report taken by the requested path",
        before.map(({ id, first }) => [id, first === true]),
        [[taken, config.first]],
      ),
      ...recoveredDeliveryDefects(
        taken,
        unread,
        after,
        b.f
          .saved()
          .messages.filter(({ id }) => id === taken || id === unread)
          .map(({ id }) => id),
      ),
    ],
    policy: differs(
      "only an unread report can remain owed after retry or reopen",
      outstanding.map(({ id, held }) => [id, held]),
      reopens ? [[unread, true]] : [],
    ),
    operations: {
      takenAsFirst: Number(config.first),
      reopened: Number(reopens),
      rejectedEndingSaves: b.f.stats().rejected,
    },
  };
}
