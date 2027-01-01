import type { LedgerEvent } from "./ledger.ts";
import { selectCandidate } from "./triage-select.ts";

export function awaitsReview(events: ReadonlyArray<LedgerEvent>): boolean {
  return selectCandidate(events, undefined, { includeRates: false }) !== undefined;
}
