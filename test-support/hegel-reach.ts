import { Hegel } from "@hegeldev/hegel";
import type { Settings, TestCase } from "@hegeldev/hegel";

export type Hit<Label extends string> = (label: Label) => void;

export async function reachRun<Label extends string>(
  settings: Settings,
  required: ReadonlyArray<Label>,
  body: (tc: TestCase, hit: Hit<Label>) => void | Promise<void>,
): Promise<ReadonlyMap<Label, number>> {
  const hits = new Map<Label, number>(required.map((label) => [label, 0]));

  await new Hegel(async (tc) => {
    const seen = new Set<Label>();

    await body(tc, (label) => {
      seen.add(label);
      tc.event(label);
    });

    for (const label of seen) {
      hits.set(label, (hits.get(label) ?? 0) + 1);
    }
  })
    .settings(settings)
    .run();

  const missing = required.filter((label) => hits.get(label) === 0);

  if (missing.length > 0) {
    throw new Error(
      `reach check failed: never hit ${missing.map((label) => JSON.stringify(label)).join(", ")} ` +
        `(seed=${String(settings.seed)}, testCases=${String(settings.testCases)})`,
    );
  }

  return hits;
}
