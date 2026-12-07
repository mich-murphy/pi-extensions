# Guard and manual invocation

After `model.py launch` and `doctor`, run `"$M" drive --evidence "$E" --scenario guard --model all`, then `"$M" report --strict --evidence "$E"`. At launch, `legacy-notes` is off, `proj-deploy` and `proj-review` are default off, and `research` is on.

The recorder scripts these calls, which Pi runs through the real `tool_call` hook:

1. Read `legacy-notes`, `proj-deploy`, and `research`.
2. Send `/skill:proj-review ...`.
3. Read `proj-review`.
4. Run `bash cat` on `legacy-notes`.
5. After the state file turns off `research`, read it again.

`toolOutcomes` must be blocked, blocked, allowed, allowed, allowed, blocked. Main-session `bash` isn't guarded. Each refusal names the skill and says `do not retry`. Expect nine requests and no system patch.

- The model is a scripted recorder. Never use a production model for this coverage.
- `@file` attachments and `!` commands aren't driven, because the guard never checks them.
- Only `@gotgenes/pi-subagents` children get the shell guard. See [subagent](subagent.md).
- Report defects. Never weaken the journey to hide them.
