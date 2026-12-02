# Pi Durable mapping

pi-retry runs in the Pi coding agent, which does not use [Pi Durable][readme]. This page records what Durable already does for failed runs and what pi-retry would still add on top. Nothing on this page is implemented. It was checked against `@earendil-works/pi-durable` 1.7.0, [README][readme] and [spec][spec] at commit `267a1825`, and `@earendil-works/pi-ai` 1.7.0.

| pi-retry | Durable | Notes |
| --- | --- | --- |
| Acts only after Pi core's own retries fail | Generation retries an error that pi-ai `isRetryableAssistantError()` accepts, under `settings.retry` (default `{ enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000 }`) ([spec §8.3][spec-83]) | The same layering: Durable's retry plays the part of Pi core's. |
| Transient wait of 1 to 15 minutes, in memory | None after the retry policy is spent: the run's inputs settle `unanswered` with `model_error` | A Durable task sleep is stored and survives restarts ([Sleeping and Waking Up][sleep]), which would remove the limitation that the wait ends with the Pi process. |
| Usage-limit wait until the provider's reset time | None | pi-ai classes quota exhaustion as non-retryable. The Durable README and spec name no usage-limit reset time, and Durable has no counterpart of the `usage-limit` event channel. The reset time would need its own path. |
| A marker message starts a new turn | `submit({ type: "continue" })` starts a run on the context as it is, without a user message ([Busy Conversations][busy]) | A continue is refused while a run is working, matching pi-retry resuming only when Pi is idle. |
| `maxAttempts` and `windowMinutes` bound the loop | Each continue gets a fresh turn budget, so "a host or tool that continues automatically … must bound that itself" ([Per-Conversation Agent][agent]) | The bounds stay. |
| The failed attempt is left out of model context | Failed and aborted assistant messages are excluded from later requests ([spec §2.1][spec-21], rule 9) | Already the same. |
| New prompt, tree navigation or `/retry off` cancels the wait | `settings.afterFailedRun` decides what happens to inputs queued behind a failed run (default `keep`) | Not equivalent. Whether an extension, rather than the host, can react to `pi.live.runFailure` is unverified. |

Print and JSON mode behaviour has no Durable counterpart, because Durable has no command-line modes.

[readme]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md
[sleep]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md#sleeping-and-waking-up
[busy]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md#busy-conversations
[agent]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md#per-conversation-agent
[spec]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md
[spec-21]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md#21-entries-and-context
[spec-83]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md#83-generation
