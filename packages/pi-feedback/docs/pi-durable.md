# Pi Durable mapping

pi-feedback runs in the Pi coding agent, which does not use [Pi Durable][readme]. This page records where its inputs would come from on Durable. Nothing on this page is implemented. It was checked against `@earendil-works/pi-durable` 1.7.0, [README][readme] and [spec][spec] at commit `267a1825`.

| pi-feedback | Durable | Notes |
| --- | --- | --- |
| Failed calls from `tool_execution_end` | An `afterTool` hook that returns the result unchanged ([Hooks][hooks]) | It sees every result a tool task writes, including the Harness's own error results (unavailable, invalid, blocked, interrupted, restart limit, aborted), told apart by diagnostic code. Past `settings.restartLimit` it no longer runs. |
| Error-text rules: outside services, Pi paths | None | Diagnostic codes cover the Harness's errors only. A tool's own error text still needs these rules. |
| Owner from Pi's `sourceInfo` | Tools belong to named extensions; a host's `onReport` names the extension for extension and task errors ([Failures and Recovery][failures]) | `onReport` is a host callback, not an extension hook. Whether an `afterTool` hook can see a tool's extension is unverified. |
| `harness_feedback` tool | A tool in the same extension | Unchanged. |
| Calls inside codemode | Nested calls through `executeTool()` run as tool tasks | Whether `afterTool` runs for nested calls is unverified. |
| Calls in the same batch | `settings.toolExecution` defaults to `parallel` | The `parallel-batch` rule holds. |
| Ledger shared across sessions | None | Durable documents are scoped to one session, so the ledger stays a file. |

[readme]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md
[failures]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md#failures-and-recovery
[hooks]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md#hooks
[spec]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md
