# `pi-herdr`

Exposes [Herdr](https://herdr.dev) workspace, tab, pane, and agent controls to Pi's built-in `codemode` tool over Herdr's local socket API.

Outside Herdr (`HERDR_ENV` unset or missing `HERDR_SOCKET_PATH`), the extension returns immediately and registers zero tools, commands, or hooks.

## Tools

All 24 tools are registered with `exposure: "codemode"` under the `herdr` namespace and named `herdr__*`, so they stay out of the main tool list, are discoverable via `await api("herdr")` or `await api("herdr.snapshot")`, and are callable as `tools.herdr.<name>(...)` inside `codemode` scripts. Every tool declares an `outputSchema` and returns typed `structuredContent`.

| Tool | Purpose | Annotations |
| --- | --- | --- |
| `herdr__snapshot` | Reconciled caller IDs plus live workspaces, tabs, panes, layouts, and agents | Read-only |
| `herdr__workspace_create` | Create a workspace (defaults to session cwd, `focus: false`) | Mutating |
| `herdr__workspace_close` | Close a workspace | Destructive |
| `herdr__tab_create` | Create a tab (defaults to caller workspace, session cwd, `focus: false`) | Mutating |
| `herdr__tab_close` | Close a tab | Destructive |
| `herdr__pane_list` | List panes, optionally filtered by workspace ID | Read-only |
| `herdr__pane_layout` | Inspect pane rectangles and splits (defaults to caller pane) | Read-only |
| `herdr__pane_split` | Split a pane right or down (defaults to caller pane, session cwd, `focus: false`) | Mutating |
| `herdr__pane_run` | Queue a shell command and Enter in a pane | Destructive, open-world |
| `herdr__pane_send_text` | Send literal text to a pane | Destructive, open-world |
| `herdr__pane_send_keys` | Send logical keys (`ctrl+c`, `esc`, `enter`, etc.) to a pane | Destructive, open-world |
| `herdr__pane_read` | Read terminal output (defaults to `recent_unwrapped` text) | Read-only |
| `herdr__pane_wait_output` | Wait for literal substring (`match`) or Rust `regex` output | Read-only |
| `herdr__pane_focus` | Focus a pane | Idempotent |
| `herdr__pane_rename` | Set or clear a pane label | Idempotent |
| `herdr__pane_close` | Close a pane | Destructive |
| `herdr__agent_list` | List recognized coding agents | Read-only |
| `herdr__agent_get` | Inspect one agent by unique name or pane ID | Read-only |
| `herdr__agent_start` | Start a recognized agent (`pi`, `claude`, `codex`, etc.) in an idle shell pane | Destructive, open-world |
| `herdr__agent_prompt` | Submit a prompt to an agent, optionally waiting for settled state | Destructive, open-world |
| `herdr__agent_wait` | Wait for an agent to reach settled or explicit lifecycle states | Read-only |
| `herdr__agent_read` | Read output from an agent pane | Read-only |
| `herdr__agent_send_keys` | Send logical keys to an agent | Destructive, open-world |
| `herdr__agent_focus` | Focus an agent pane | Idempotent |

## Behaviour

- Speaks Herdr's local NDJSON socket protocol directly (`HERDR_SOCKET_PATH`, protocol 22 or newer), with no CLI subprocess per call.
- On `session_start`, activates Pi's built-in `codemode` tool when it is registered (including under `--no-builtin-tools`), unless `codemode.mode === "only"`.
- On `session_shutdown`, aborts any in-flight Herdr socket requests cleanly.
- Keeps background splits and creations non-focusing by default (`focus: false`), defaults `pane_id` / `workspace_id` / `cwd` from the caller pane environment and session working directory, and reconciles `herdr__snapshot` caller IDs against live panes.
- Truncates text summaries at 50 KiB while keeping structured `read.text` available to `codemode` scripts up to 512 KiB (capping with `truncated: true` above 512 KiB).
- Excludes server-lifecycle methods such as `server.stop`.
