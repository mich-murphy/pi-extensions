#!/usr/bin/env bash
set -euo pipefail

image=pi-extensions-mutation
volume=${MUTATION_SANDBOX_VOLUME:-$image}

if [[ "${1:-}" == "--inside" ]]; then
  shift
  if ((EUID == 0)); then
    if [[ $(stat -c %U /sandbox) != node ]]; then
      chown -R node:node /sandbox
    fi
    exec setpriv --reuid=node --regid=node --init-groups env HOME=/home/node USER=node \
      bash "$0" --inside "$@"
  fi
  exec 9>/sandbox/.lock
  flock 9
  rsync -a --delete --exclude node_modules --exclude .git --exclude coverage --exclude .fallow \
    --exclude packages/pi-peers/gateway/target /src/ /sandbox/repo/
  cd /sandbox/repo
  export npm_config_cache=/sandbox/npm
  if [[ ! -d "$npm_config_cache" ]] || ! cmp -s package-lock.json node_modules/.sandbox-lock; then
    npm ci --no-audit --no-fund >&2
    cp package-lock.json node_modules/.sandbox-lock
  fi
  (cd packages/pi-peers/gateway && cargo build --locked >&2)
  args=()
  slim() {
    node -e 'const fs = require("node:fs");
      const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      for (const mutant of report.mutants) delete mutant.covering_tests;
      fs.writeFileSync(process.argv[2], JSON.stringify(report));' "$1" /sandbox/compare.json
  }
  while (($# > 0)); do
    case "$1" in
      --compare) slim "$2"; args+=(--compare /sandbox/compare.json); shift 2 ;;
      --compare=*) slim "${1#--compare=}"; args+=(--compare=/sandbox/compare.json); shift ;;
      *) args+=("$1"); shift ;;
    esac
  done
  rm -rf .git
  git init -q && git add -A && git commit -qm sandbox
  exec node_modules/.bin/fallow mutation -c config/fallow-mutation.jsonc --allow-side-effects "${args[@]}"
fi

root=$(git rev-parse --show-toplevel)
mkdir -p "$root/.fallow/reports"
docker build -q -t "$image" -f "$root/config/mutation-sandbox.Dockerfile" "$root/config" >/dev/null
exec docker run --rm --init -v "$root:/src:ro" -v "$volume:/sandbox" -v "$root/.fallow/reports:/reports" \
  "$image" bash /src/scripts/mutation-sandbox.sh --inside "$@"
