# Subagents follow the parent

`doctor` must report `pi-subagents=found`. The default is `~/.pi/agent/npm/node_modules/@gotgenes/pi-subagents/src/index.ts`. To use another path, set `PI_SKILL_TOGGLE_SUBAGENTS_EXTENSION`. Without it, `--scenario all` skips this journey, and `--scenario subagent` exits 2. `launch` lists the extensions in the scratch `settings.json`, because children don't read `-e`.

Run `"$M" drive --evidence "$E" --scenario subagent --model all`, then `"$M" report --strict --evidence "$E"`.

1. Prompt 1 is `/skill:proj-review ...`.
2. Prompt 2 is `SPAWN-CHILD` with a task that reads `proj-review`, `legacy-notes`, and `proj-deploy`, then runs `RUN-BASH: cat` on `legacy-notes`.
3. Prompt 3 closes.

Child `toolOutcomes` must be allowed, blocked, blocked, blocked, and every refusal says `do not retry`. The parent makes 4 requests at 100% reuse. The child makes at least 2, at 100% reuse after its first. `report.json` holds `childRequestRows` and `summary.child`.

To compare against another build, set `PI_SKILL_TOGGLE_EXTENSION` for `launch` and `drive`:

```sh
B=/tmp/skills-ab-main; mkdir -p "$B"
git archive origin/main packages/pi-skills | tar -x -C "$B"
ln -s "$PWD/node_modules" "$B/node_modules"
export PI_SKILL_TOGGLE_EXTENSION="$B/packages/pi-skills/index.ts"
```

A build without parent-follow fails only the `proj-review` check. Following works only in-process. Live mode skips this journey.
