import { isDeepStrictEqual } from "node:util";
import { Schema } from "effect";
import { RUN_ENTRY, RUN_RECORD } from "../../contract.ts";
import { childBranch, transcriptEntry } from "../fixtures/delivery-oracle.ts";
import type { Received } from "../fixtures/delivery-oracle.ts";

const readRecord = Schema.decodeUnknownOption(RUN_RECORD);

export function identifiedInputs(file: string, firstIds: ReadonlyMap<string, { first: string }>) {
  let first: string | undefined;
  return childBranch(file).flatMap((row) => {
    if (row.type === "custom" && row.customType === RUN_ENTRY) {
      const decoded = readRecord(row.data);
      if (decoded._tag === "Some" && decoded.value.state === "started") {
        first = firstIds.get(decoded.value.run)?.first;
      }
    }
    return transcriptEntry(row).map((item): Received => {
      if (item.user !== true || first === undefined) {
        return item;
      }
      const input = { ...item, id: first, first: true } as const;
      first = undefined;
      return input;
    });
  });
}

export const differs = (description: string, actual: unknown, expected: unknown) =>
  isDeepStrictEqual(actual, expected)
    ? []
    : [`${description}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];

export function reportLoopDefects(entries: ReadonlyArray<Received>) {
  const ids = entries.flatMap(({ id }) => (id?.startsWith("report:") === true ? [id] : []));
  return [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))].map(
    (id) => `${id}: duplicate report delivery including first prompts`,
  );
}

export function progressDefects(
  conversation: string,
  observed: { reserved: number; relocated: number; started: number },
  budget: number,
) {
  const attempts = Math.max(observed.reserved, observed.relocated, observed.started);
  return attempts > budget
    ? [
        `${conversation}: no progress: ${attempts} runs for a budget of ${budget} (reserved ${observed.reserved}, relocated ${observed.relocated}, started ${observed.started})`,
      ]
    : [];
}

export function pendingDefects(
  questions: ReadonlyArray<{ text: string; pending: boolean; held: boolean }>,
) {
  return questions.flatMap(({ text, pending, held }) =>
    pending && !held ? [`${text}: caller stranded without a legal hold`] : [],
  );
}

export function heldTranscriptDefects(entries: ReadonlyArray<Received>) {
  return entries.flatMap(({ id }) =>
    id?.startsWith("report:") === true
      ? [`${id}: held report entered transcript without a wake`]
      : [],
  );
}

export function exitedSteerDefects(offers: ReadonlyArray<{ id: string }>) {
  return offers.map(({ id }) => `${id}: steered to a child that already exited`);
}

export function stopPolicyDefects(
  policy: "quiet" | "user",
  expected: Received,
  actual: ReadonlyArray<Received> | undefined,
) {
  return differs("first stop policy decides report", actual, policy === "user" ? [expected] : []);
}
