# Changes and persistence

After the doctor passes, run `.agents/skills/verify-pi-skills/scripts/verify.py drive --feature changes`. Require a pass for a pinned Pi upgrade or a persistence change. If tmux isn't available, report it blocked. Unit tests don't replace it.

1. **Manual only**: pressing Enter and Space on `verify-manual` changes nothing (`changes-manual-*.txt`), and state bytes stay identical.
2. **Enter key**: search `verify-project` and press Enter. `changes-project-immediate.state.json` records the repository choice before the menu closes.
3. **Space**: clear the query, select `verify-global`, and press Space. `changes-global-immediate.state.json` records the absolute path choice.
4. **Instruction**: search `web/agent/AGENTS.md` and press Enter. `changes-instruction-immediate.state.json` records it.
5. **Esc**: one Esc clears the search and stays in the category. More presses close the menu (`changes-escape.txt`).
6. **Reopen, reload, restart**: reopen, then `/reload`, then start a new process. Each shows the same rows and unchanged saved bytes. `changes-processes.json` records the pane PIDs.

`side-effects.json` must show unchanged instruction and skill contents. Read real state, never a notification. The driver changes state only through the menu. This journey doesn't prove prompt filtering or read blocking.
