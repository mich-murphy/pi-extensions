# Menu and navigation

After the doctor passes, run `.agents/skills/verify-pi-skills/scripts/verify.py drive --feature menu`. It runs at 120×45, then again after a resize to 60×28.

- `menu-normal.txt` and `menu-narrow.txt` show all four categories, On counts, **Always on** global instructions, and the auto-save note on the main menu only.
- `menu-*-global-readonly.txt` shows the global instruction unchanged after Enter and Space.
- `menu-*-verify-*.txt` show each state and quoted source text on the same row, with repository-relative instruction paths. Project headings say all worktrees.
- `menu-*-empty.txt` shows no matches, and Esc restores the list.
- `menu-*-escape-clears-search*.txt` shows Esc clearing a query without leaving the category.
- Each screen has exactly one accurate hint. At the root, it's Enter open and Esc close. In a category, it's Type to search, Enter toggle, and Esc back. While searching, it's Enter toggle and Esc clear.
- `menu-*-escape.txt` shows the editor after closing.
- State bytes stay unchanged throughout. An invalid argument shows usage.

Read `actions.json`, the captures, and `result.json` together, and require cleanup. Old scrollback can show stale menus, so trust current-pane captures. Truncated source text must never hide the On, Off, or Manual only state.
