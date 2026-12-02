# Pi Durable mapping

pi-skills runs in the Pi coding agent, which does not use [Pi Durable][readme]. Durable has no skills concept: its README does not mention skills, and the prompt comes only from the selected extensions' sections and the conversation's `instructions` ([spec §7.4][spec-74]). This page records where pi-skills' parts would land on Durable. Nothing on this page is implemented. It was checked against `@earendil-works/pi-durable` 1.7.0, [README][readme] and [spec][spec] at commit `267a1825`.

| pi-skills | Durable | Notes |
| --- | --- | --- |
| Prompt filter | A `section()` whose render leaves out disabled resources | A section that returns `undefined` is omitted. |
| Prompt freezing and toggle notes | A changed section is stored as a positional `pi.system` delta, and only what changed is sent again ([System Prompt][prompt]) | pi-ai decides whether to send these positionally or fold them into one leading system message ([spec §7.4][spec-74]). A folding provider, such as `pi-claude`, still rewrites its prefix, so the appended note stays useful there. |
| Read guard | A `beforeTool` hook returning `{ block: "<message>" }` ([Hooks][hooks]) | The same refusal, without the shell heuristics changing. |
| Subagents follow the parent through a `globalThis` registry | A task-owned conversation "starts as a copy of its owner's conversation's agent" ([Per-Conversation Agent][agent]) | Live following would read the parent conversation's document from the section and the hook. Trusted code may read any conversation it holds the ID of ([spec §7.3][spec-73]). |
| `/skill:name` keeps a skill readable for the session | A conversation document | Forks choose `initial` or `current` per document. |
| State file shared across sessions and worktrees | None | Durable documents are scoped to a session, conversation or task. Choices shared across sessions stay in a file, or in host `settings`, which are read at every use and never stored. |

[readme]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md
[prompt]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md#system-prompt
[agent]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md#per-conversation-agent
[hooks]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md#hooks
[spec]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md
[spec-73]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md#73-tools
[spec-74]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md#74-system-prompt-and-dynamic-tools
