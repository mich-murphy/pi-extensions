# Updating Pi and related dependencies

When updating Pi, its TUI, or the Claude SDK, check the installed version’s public APIs, changelog, and source before keeping a workaround. Prefer native behavior when it meets the contract. Review these locally; don't pursue upstream changes.

- **Skills:** Compare manual grants with Pi's actual `/skill:` expansion, including raw RPC whitespace. Recheck `SettingsList` with long names at 41 columns, search after a toggle, hardware cursor placement, and a resize from 28 to 17 rows. Keep state and actions visible.
- **Herdr:** Check whether Pi can truncate long tool output efficiently with the same byte and line limits. When Pi or Effect changes, compare generated schemas with codemode discovery, named types, and accepted values.
- **Scrollback and Vim:** Look for native sticky transcript headers and modal editing. An editor widget or replacement hook alone doesn't provide either behavior.
- **Claude:** Recheck SDK startup and query lifecycle support. Compare complete request frames and startup costs, not import counts alone. Preserve subscription and billing safeguards, tools, and automatic continuation.

Run the affected integration tests and follow [the dependency and terminal checks](CONTRIBUTING.md#terminal-properties). Keep a replacement only if it preserves the required behavior and measurably reduces work or maintained code.
