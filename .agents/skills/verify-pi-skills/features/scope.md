# Repository-wide scope

Run `.agents/skills/verify-pi-skills/scripts/verify.py drive --feature scope`. It first runs `changes` to turn on the project skill and turn off the global skill and nested instruction.

1. **Linked**: a new process in the linked worktree shows the three saved values (`scope-linked-verify-*.txt`).
2. **Reset**: pressing Enter on `verify-project` and `web/agent/AGENTS.md` restores the defaults. `scope-linked-*-immediate.state.json` shows the repository entries gone, with no worktree override. Esc clears the search before closing.
3. **Main**: `scope-main-verify-*.txt` shows the defaults, and the global skill stays off.
4. **Other repository**: `scope-other-project.txt` starts at defaults. Turning on its `verify-project` records only that repository's choice, and `scope-final-project.txt` shows main still off.

Check `fixture.json` for the common Git directory and every `*.state.json` for v7 `files` and `repositories`.

- Linked worktrees must be real Git worktrees.
- Repository identity is the canonical common Git directory.
- A per-worktree override is a defect.
- Simultaneous writers and live refresh of an open menu aren't covered.
