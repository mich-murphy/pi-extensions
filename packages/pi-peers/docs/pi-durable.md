# Pi Durable mapping

pi-peers runs in the Pi coding agent, which does not use [Pi Durable][readme]: `@earendil-works/pi-coding-agent` 1.7.0 has no dependency on `@earendil-works/pi-durable`. This page records how a pi-peers message would map onto a Durable submission if a receiving session ran on Durable. Nothing on this page is implemented. It was checked against `@earendil-works/pi-durable` 1.7.0, [README][readme] and [spec][spec] at commit `267a1825`.

## Message to submission

| pi-peers | Durable | Notes |
| --- | --- | --- |
| `message.id`, keyed by sender, recipient and scope | `requestId`, keyed by conversation | Derive the `requestId` from sender, scope and `message.id`, since the conversation is already the recipient. |
| `id_conflict` for the same id with changed content | None | A repeated `requestId` returns the existing submission ([spec §6][spec-6]). The spec describes no content comparison, so the fingerprint check stays in the adapter. |
| `content` | `content` | The model sees it as a user message. |
| `kind`, `format`, `status`, `refs`, `replyTo` and the sender | `entry: { kind: "peers.message", data }` | An entry kind must not start with `pi.` ([Busy Conversations][busy]). |
| `request` and `reply` | `whenBusy: "followUp"` | Placed when the current run answers. |
| `update` | `whenBusy: "steer"` | Placed after the current tool round. This is a choice; Durable does not dictate it. |
| Escape leaves the inbox alone | `onAbort: "keep"` | The spec gives this case: "input its sender cannot take back, such as another agent's message, which a person's Stop must not drop" ([spec §6][spec-6]). |
| `admitted` receipt, `durable: false` | `submit()` resolves after durable admission | Admission is not consumption in both. A Durable inbox makes `durable: true` accurate. |

## What does not carry over

- **Sender authentication.** Durable checks nothing about a submitter or signal sender: "authenticating the sender is the host's job" ([spec §2.2][spec-22]). The gateway, `PeerRef`, Tailscale identity and grants stay.
- **Trust level.** A Durable input becomes a user message. pi-peers treats peer messages as untrusted and keeps their bodies out of Pi's queue until `peers_take`. To keep that on Durable, admit the body as a display-only write (`kind` and `data` only, which changes no model context) and submit a separate short notice input in place of the wake notice. `peers_take` then reads the write.
- **Settlement.** Durable settles an input `done` or `unanswered` with a reason. pi-peers receipts stop at `admitted`, and `status` is whatever the sending model writes. On Durable the receiving adapter could report the settlement. That would be a protocol change.
- **Runtime identity.** A send to an old `runtimeNonce` fails because the inbox and receipts die with the runtime. A Durable conversation survives restarts, so this rule would need revisiting with a durable inbox. That would also be a protocol change.

[readme]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md
[busy]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/README.md#busy-conversations
[spec]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md
[spec-22]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md#22-public-harness-surface
[spec-6]: https://github.com/earendil-works/pi/blob/267a1825f46c9178019fb2bb1e748350c9bf040c/packages/durable/docs/spec.md#6-submissions-and-inbox
