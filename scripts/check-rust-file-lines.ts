import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const LIMIT = 1000;
const ROOTS = ["packages/pi-peers/gateway/src", "packages/pi-peers/gateway/tests"];

function rustFiles(dir: string): Array<string> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return rustFiles(path);
    }
    return entry.name.endsWith(".rs") ? [path] : [];
  });
}

function lineCount(path: string): number {
  const text = readFileSync(path, "utf8");
  if (text === "") {
    return 0;
  }
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

const oversized = ROOTS.flatMap((root) => rustFiles(root))
  .flatMap((path) => {
    const lines = lineCount(path);
    return lines > LIMIT ? [{ path: relative(process.cwd(), path), lines }] : [];
  })
  .toSorted((a, b) => b.lines - a.lines);

for (const file of oversized) {
  process.stderr.write(
    `${file.path} has ${file.lines} lines, over the ${LIMIT}-line limit. ` +
      "Split it into a module file (see daemon_remote.rs or daemon_reply_tests.rs for the #[path] pattern).\n",
  );
}

if (oversized.length > 0) {
  process.exitCode = 1;
}
