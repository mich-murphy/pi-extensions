import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stderr, stdout } from "node:process";
import { convert } from "./convert.ts";
import { readHistory } from "./history.ts";
import { replay } from "./replay.ts";
import { expectedSkips, selectSessions, skipDefects } from "./skips.ts";

const [only, scale, ...cli] = process.argv.slice(2);
if (
  only === undefined ||
  (scale !== undefined &&
    (!(Number(scale) > 0) || !Number.isFinite(Number(scale)) || cli.length === 0))
) {
  throw new Error("Usage: run.ts <all|session[,session...]> [scale pi-command...]");
}
const { selected, defects: selectionDefects } = selectSessions(
  readHistory(readFileSync(0, "utf8")).sessions,
  only,
);
for (const defect of selectionDefects) {
  stderr.write(`${defect}\n`);
}
const scratch = mkdtempSync(join(tmpdir(), "subagents-replay-"));
let failed = selectionDefects.length;
try {
  for (const history of selected) {
    const pi = scale === undefined ? undefined : { scale: Number(scale), cli };
    const plan = convert(history);
    const { defects, skips, ...metrics } = await replay(plan, scratch, pi);
    const problems = [...defects, ...skipDefects(skips, expectedSkips(plan))];
    failed += Number(problems.length > 0);
    stdout.write(`${JSON.stringify({ ...metrics, defects: problems.length })}\n`);
    for (const problem of problems) {
      stderr.write(`session ${metrics.session}: ${problem}\n`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = failed === 0 ? 0 : 1;
