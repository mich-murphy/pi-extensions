# Prompt caching and toggle notes

After the first request, the system prompt is frozen. Later toggles arrive as hidden `skills` notes after the user's message.

| Scenario | Plan | Expected |
| --- | --- | --- |
| `steady` | Five prompts, no toggles | Requests 2 to 5 reuse 100%, with no system patch. |
| `toggle-mid` | Before prompt 3, `research` off and `proj-deploy` on | Request 3 has one note and no patch. |
| `toggle-back` | The same change, reverted before prompt 5 | Two notes. The view matches launch again. |
| `toggle-twice` | `research` off before 3, `code-review` off before 4 | The request 4 note restates both. |
| `instruction-off` | Global `AGENTS.md` off before prompt 3 | In force at request 2, dropped at request 3. |

Run `"$M" drive --evidence "$E" --scenario <name> --model all`, then `"$M" report --strict --evidence "$E"`. The helper rewrites the state file between prompts, as another session would.

Require the offline `--strict` report for pinned Pi upgrades and frozen-prompt changes. For every frozen transition, both recorder models must keep the exact previous request up to its append boundary, with no patch. A toggle turn has exactly one expected note, and an unchanged turn has none. To compare builds, run `"$M" compare --evidence "$E" --baseline <earlier report.json>`.

- Offline numbers measure bytes Pi sends, not provider billing.
- Live mode uses subscription allowance. Follow `verify-pi-claude` and run one short scenario.
- Toggling back to what the model already sees sends no note.
