import type { CliIo } from "./commands.ts";
import { readLedger } from "./ledger.ts";
import type { EventDraft } from "./ledger.ts";
import { searchBuild, add, emptyCounts } from "./search-build.ts";
import type { Counts } from "./search-build.ts";

export const OUTCOMES_USAGE =
  "  pi-feedback outcomes [ledger.jsonl | --fingerprint /absolute/path/to/pi-search/index.ts]";

type Draft = Extract<EventDraft, { type: "search-outcome" }>;

function report(events: Awaited<ReturnType<typeof readLedger>>["events"]) {
  const groups = new Map<string, Pick<Draft, "build" | "piVersion"> & Counts>();

  for (const event of events) {
    if (event.type === "search-outcome") {
      const { build, piVersion } = event;
      const key = `${build}:${piVersion}`;
      groups.set(key, {
        build,
        piVersion,
        ...add(groups.get(key) ?? emptyCounts(), event),
      });
    }
  }

  const cohorts = [...groups]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([, group]) => {
      const opportunities = group.failures + group.successes + group.unknown;

      return {
        ...group,
        opportunities,
        status: opportunities === 0 ? "unobserved" : "observed",
        failureRate:
          opportunities === 0 || group.unknown > 0 ? null : group.failures / opportunities,
      };
    });

  return {
    symptom: "search_history returns its own tool-call entry",
    scope:
      "Post-hook incidence per completed, unambiguous direct search on the active branch, excluding query errors; not conditional on matching its own arguments",
    provenance:
      "Verified stable installed source bytes at recording start and flush; not proof of in-memory identity or Git revision",
    status: cohorts.some((cohort) => cohort.opportunities > 0) ? "observed" : "unobserved",
    cohorts,
  };
}

export async function outcomesCommand(args: ReadonlyArray<string>, io: CliIo): Promise<number> {
  const [first, path] = args;

  if (first === "--fingerprint" && path !== undefined && args.length === 2) {
    const build = await searchBuild(path);

    if (build !== undefined) {
      io.out(`${build}\n`);

      return 0;
    }

    io.err("Could not fingerprint installed pi-search sources.\n");

    return 2;
  }

  if (args.length > 1 || first?.startsWith("--") === true) {
    io.err(`Usage:\n${OUTCOMES_USAGE}\n`);

    return 2;
  }

  const { events, skipped } = await readLedger(first ?? io.ledger);

  if (skipped > 0) {
    io.err(`Skipped ${skipped} unreadable ledger lines.\n`);
  }

  io.out(`${JSON.stringify(report(events), null, 2)}\n`);

  return 0;
}
