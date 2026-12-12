import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = "formal/replies";
const CASES: ReadonlyArray<{ readonly bug: string; readonly invariant: string | null }> = [
  { bug: "none", invariant: null },
  { bug: "spendBeforeAdmission", invariant: "NoLeakOnRefusedReply" },
  { bug: "retryAfterUnknown", invariant: "UnknownClosesSlot" },
  { bug: "chargeRefusedUpdate", invariant: "ChargedUpdatesWereDelivered" },
  { bug: "dropOnDisconnect", invariant: "WindowSurvivesReconnect" },
];

const base = readFileSync(join(DIR, "Replies.cfg"), "utf8");
const work = mkdtempSync(join(tmpdir(), "replies-tla-"));
let failed = false;

for (const { bug, invariant } of CASES) {
  const cfg = join(work, `${bug}.cfg`);
  writeFileSync(cfg, base.replace(/Bug = "[^"]*"/u, `Bug = "${bug}"`));
  const run = spawnSync(
    "tlc",
    [
      "-deadlock",
      "-workers",
      "2",
      "-metadir",
      join(work, bug),
      "-config",
      cfg,
      join(DIR, "Replies.tla"),
    ],
    { encoding: "utf8" },
  );
  const out = run.stdout + run.stderr;
  const violated = /Invariant (?<name>\w+) is violated/u.exec(out)?.groups?.name ?? null;
  const ok = invariant === null ? run.status === 0 && violated === null : violated === invariant;
  const outcome = violated ?? (run.status === 0 ? "no violation" : "error");
  process.stdout.write(`${ok ? "ok" : "NOT OK"}: Bug=${bug} -> ${outcome}\n`);
  if (!ok) {
    failed = true;
    process.stderr.write(out);
  }
}

if (failed) {
  process.exitCode = 1;
}
