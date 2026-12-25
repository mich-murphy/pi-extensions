#!/usr/bin/env bash
set -euo pipefail

report_dir=$1
label=$2
suites=(
  packages/pi-peers/test/adapter-native.test.ts
  packages/pi-peers/test/onboarding-managed.test.ts
  packages/pi-peers/test/onboarding-runtime.test.ts
  packages/pi-peers/test/onboarding-tailscale.test.ts
  packages/pi-peers/test/onboarding-generation.test.ts
  packages/pi-peers/test/onboarding-repair.test.ts
)

PI_SESSION_GATEWAY_BINARY="$PWD/$CONSUMER_BINARY" nix develop -c npx vitest run \
  --coverage.enabled=false --maxWorkers=2 \
  --reporter=default --reporter=json "--outputFile.json=$report_dir/vitest.json" \
  "${suites[@]}" 2>&1 | tee "$report_dir/vitest.log"

python3 - "$report_dir/vitest.json" "$label" "${suites[@]}" <<'PY'
import json, pathlib, sys

path, label, *suites = sys.argv[1:]
report = json.loads(pathlib.Path(path).read_text())
root = pathlib.Path.cwd().resolve()
files = [pathlib.Path(item["name"]).resolve().relative_to(root).as_posix() for item in report["testResults"]]
assert len(files) == 6 and set(files) == set(suites), files
assert report["success"] is True, report["success"]
assert all(item["status"] == "passed" for item in report["testResults"])
assert report["numFailedTests"] == report["numPendingTests"] == report["numTodoTests"] == 0, report
assert report["numFailedTestSuites"] == report["numPendingTestSuites"] == 0, report
assert report["numPassedTests"] == report["numTotalTests"] >= 46, report["numTotalTests"]
statuses = [test["status"] for item in report["testResults"] for test in item["assertionResults"]]
assert len(statuses) == report["numTotalTests"] and set(statuses) == {"passed"}, set(statuses)
print(f"{label}: 6 files, {report['numPassedTests']} passed, 0 skipped/todo/failed")
PY
