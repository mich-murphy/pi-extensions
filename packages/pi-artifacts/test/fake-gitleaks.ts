import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SCRIPT = `#!/bin/sh
[ "$1" = version ] && exit 0
for arg; do
  case "$arg" in
    --report-path=*) report="\${arg#--report-path=}" ;;
  esac
done
if grep -rq FAKE_TOKEN "$2"; then
  printf '[{"RuleID":"token","File":"%s/named/leak.md","StartLine":1}]' "$2" > "$report"
  exit 3
fi
printf '[]' > "$report"
`;

export function writeFakeGitleaks(directory: string): void {
  mkdirSync(directory);
  writeFileSync(join(directory, "gitleaks"), SCRIPT, { mode: 0o755 });
}
