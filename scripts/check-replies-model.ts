import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = "formal/replies";
type Case = { readonly spec: string; readonly bug: string; readonly invariant: string | null };
const CASES: ReadonlyArray<Case> = [
  { spec: "Replies", bug: "none", invariant: null },
  { spec: "Replies", bug: "spendBeforeAdmission", invariant: "NoLeakOnRefusedReply" },
  { spec: "Replies", bug: "retryAfterUnknown", invariant: "UnknownClosesSlot" },
  { spec: "Replies", bug: "chargeRefusedUpdate", invariant: "ChargedUpdatesWereDelivered" },
  { spec: "Replies", bug: "dropOnDisconnect", invariant: "WindowSurvivesReconnect" },
  { spec: "Replies", bug: "disconnectKeepsPending", invariant: "DisconnectSettlesPending" },
  { spec: "Replies", bug: "expiryParkWithoutPrune", invariant: "ExpiryNoExpiredParked" },
  { spec: "Replies", bug: "expiryMutationAtDeadline", invariant: "ExpiryNoAnswerAfterDeadline" },
  { spec: "Replies", bug: "expiryMutationResendExtends", invariant: "ExpiryDeadlineStable" },
  { spec: "Replies", bug: "capParkWithoutPrune", invariant: "CapDisconnectPrunesExpired" },
  { spec: "Replies", bug: "capMutationOffByOne", invariant: "CapBound" },
  { spec: "Replies", bug: "capMutationExcludeClosed", invariant: "CapBound" },
  { spec: "Replies", bug: "capMutationNoPruneOnFull", invariant: "CapExpiredMakeRoom" },
  { spec: "Replies", bug: "capMutationNoRollback", invariant: "CapNoGrantWithoutSend" },
  { spec: "Replies", bug: "identBusySetupDrift", invariant: "IdentDriftRevokesLiveLink" },
  { spec: "Replies", bug: "identLateRefreshDrift", invariant: "IdentDriftDropsParked" },
  { spec: "Replies", bug: "identRefusalDriftLive", invariant: "IdentDriftRevokesLiveLink" },
  { spec: "Replies", bug: "identMutationRestoreOther", invariant: "IdentWindowBoundToOwner" },
  { spec: "Replies", bug: "revokeSkipParkedRefresh", invariant: "RevokeTableEmpty" },
  { spec: "Replies", bug: "revokeSkipSetupRefusal", invariant: "RevokeTableEmpty" },
];

const work = mkdtempSync(join(tmpdir(), "replies-tla-"));
const started = performance.now();
let failed = false;

for (const { spec, bug, invariant } of CASES) {
  const base = readFileSync(join(DIR, `${spec}.cfg`), "utf8");
  const name = `${spec}-${bug}`;
  const cfg = join(work, `${name}.cfg`);
  writeFileSync(cfg, base.replace(/Bug = "[^"]*"/u, `Bug = "${bug}"`));
  const t0 = performance.now();
  const run = spawnSync(
    "tlc",
    [
      "-deadlock",
      "-workers",
      "2",
      "-metadir",
      join(work, name),
      "-config",
      cfg,
      join(DIR, `${spec}.tla`),
    ],
    { encoding: "utf8" },
  );
  const seconds = ((performance.now() - t0) / 1000).toFixed(1);
  const out = run.stdout + run.stderr;
  const violated = /Invariant (?<name>\w+) is violated/u.exec(out)?.groups?.name ?? null;
  const states =
    [...out.matchAll(/(?<n>[\d,]+) distinct states found/gu)]
      .at(-1)
      ?.groups?.n?.replaceAll(",", "") ?? "?";
  const ok = invariant === null ? run.status === 0 && violated === null : violated === invariant;
  const outcome = violated ?? (run.status === 0 ? "no violation" : "error");
  process.stdout.write(
    `${ok ? "ok" : "NOT OK"}: ${spec} Bug=${bug} -> ${outcome} (${states} states, ${seconds}s)\n`,
  );
  if (!ok) {
    failed = true;
    process.stderr.write(out);
  }
}

process.stdout.write(`total ${((performance.now() - started) / 1000).toFixed(1)}s\n`);
if (failed) {
  process.exitCode = 1;
}
