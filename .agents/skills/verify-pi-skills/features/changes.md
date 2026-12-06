# Changes and persistence

Users change editable values immediately, cannot change source-authored manual
skills, and see their saved choices after reload and a fresh Pi process.

## Sub-features

- `changes-enter`: Enter enables a filtered ordinary project skill.
- `changes-space`: Space disables the selected global skill with empty search.
- `changes-instruction`: a nested instruction can be disabled independently.
- `changes-manual`: Enter and Space cannot change manual-only rows or state.
- `changes-save`: file persistence occurs while the menu is still open.
- `changes-restart`: reopening, reloading, and restarting retain choices.

## How to get to it (user POV)

- Open `/skills`, enter a category, search a resource, and press Enter.
- Clear search, navigate with arrow keys, and press Space.
- Escape clears search, returns to Context, then closes. Run `/reload` or quit
  and start Pi again in the same project.

## Driving it with verify.py

Preconditions:

- Read-only doctor passes; helper starts fresh disposable fixtures and profile.
- Global skill is enabled; project skill is disabled; nested instruction is enabled.

- **Run.** From the checkout root, execute `.agents/skills/verify-pi-skills/scripts/verify.py drive --feature changes`.
  Require a passing run when accepting a pinned Pi upgrade or a change to menu
  persistence. If an isolated tmux server is unavailable, report the journey as
  blocked; unit tests do not substitute for it.
- **Read-only.** The driver selects `verify-manual` and presses Enter and Space.
  `changes-manual-*.txt` show manual-only unchanged; state bytes remain identical.
- **Enter.** Search `verify-project`, press Enter. `changes-project-enter.txt`
  shows enabled; `changes-project-immediate.state.json` records its actual saved
  repository choice before closing the menu.
- **Space.** Clear the query, navigate to `verify-global`, press Space.
  `changes-global-space.txt` shows disabled and
  `changes-global-immediate.state.json` records the absolute global file choice.
- **Instructions.** Search `web/agent/AGENTS.md`, press Enter.
  `changes-instruction-enter.txt` and `changes-instruction-immediate.state.json`
  prove disabled state persisted independently of skills.
- **Escape.** With the instruction query still active, one Escape clears the
  search and stays in its category (`changes-escape-clears-search*.txt`); backing
  out to Context and closing returns to the editor (`changes-escape.txt`).
- **Reopen, reload and restart.** Reopen the menu without reloading, repeat
  after `/reload`, then quit and launch a fresh Pi process. All three stages
  check the exact rows and unchanged saved bytes. `changes-processes.json`
  records the shared original/reloaded pane PID and the distinct restarted PID.
- **Proof.** `side-effects.json` confirms instruction/skill contents were not
  edited; `result.json` proves cleanup. Menu-only layout/search and scope journeys
  are not executed in this mode; guard is not executed either.

## Gotchas

- Escape clears search, backs out, then closes; closing is not rollback,
  so saving must precede it.
- Read actual state, not a notification or list callback. The driver never seeds
  or changes policy except through the real menu.
- `manual only` is a source-authored restriction, not a third editable value.
- Reload and restart do not prove prompt filtering or read blocking without a
  model turn; those paths remain explicitly unverified here.
