# Pi Durable mapping

pi-claude is a provider for the Pi coding agent, which does not use [Pi Durable][readme]. This page records which provider contracts hold unchanged if Durable drives it. Nothing on this page is implemented. It was checked against `@earendil-works/pi-durable` 1.7.0, [README][readme] and [spec][spec] at commit `267a1825`, and `@earendil-works/pi-ai` 1.7.0.

| pi-claude | Durable | Notes |
| --- | --- | --- |
| Registered with `pi.registerProvider` and `streamSimple` | Takes a pi-ai `models` object; pi-ai's `createProvider` accepts stream implementations keyed by API | Whether the current stream function fits `createProvider` unchanged is unverified. |
| Replays every system message into one preamble with pi-ai `getCurrentSystemPrompt` | Stores prompt and tool changes as positional `pi.system` messages, and pi-ai may fold them into one leading system message ([spec §7.4][spec-74]) | Holds unchanged: a prompt change still costs one prefix rewrite. |
| Keeps no SDK session; each turn is stateless | Forwards a persisted per-conversation UUIDv7 to pi-ai as `sessionId` ([Persist and Resume][persist]) | pi-claude does not read it. No change. |
| Error text is checked against pi-ai `isRetryableAssistantError()` (`test/retry-ownership.test.ts`) | Generation retries exactly the errors that classifier accepts, under `settings.retry` ([spec §8.3][spec-83]) | Retry ownership carries over. The internal-continuation error must stay unaccepted. |
| Claude Code's own retries follow Pi's `retry.provider.maxRetries` | `settings.retry.maxRetries` | The runner would need to be given that value. |
| `prompt_too_long` stays recognisable to Pi's overflow recovery | Compacts and retries once when pi-ai `isContextOverflow()` recognises the error | Holds unchanged. |
| SDK tool calls are deferred to Pi's tool-result loop | Each call runs as a `pi.tool` task owned by the generation | [Runner API](runner-api.md) already allows "an equivalent durable loop". |
| Publishes reset times on the `usage-limit` event channel | None | See the pi-retry [Pi Durable mapping](../../pi-retry/docs/pi-durable.md). |

[readme]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md
[persist]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md#persist-and-resume
[spec]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md
[spec-74]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md#74-system-prompt-and-dynamic-tools
[spec-83]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md#83-generation
