# `pi-peers` design

A gateway only routes. Each Pi session's adapter owns its inbox and receipts, in memory.

## Receipts and idempotency

`message.id` is the idempotency key for one sender, recipient, and scope. The adapter creates one ID per `peers_send` call and keeps every authored field unchanged across at most three attempts within 15 seconds. Only the attempt ID, `rid`, changes.

| Receipt | Meaning |
| --- | --- |
| `admitted` | The receiver's in-memory inbox holds the message. It isn't read, accepted, or done. |
| `not_admitted` | The attempt is known not to have admitted it. |
| `unknown` | It may already be admitted. A later rejection doesn't erase that doubt. |

A repeat with the same ID and content returns the original receipt. It doesn't enqueue or wake again. The same ID with different content returns `id_conflict`. A receipt lives at least 10 minutes from first admission, and as long as its payload is in the inbox. After that, a late duplicate can be admitted again.

Wire v2 receipts carry `messageId`, the outcome, and, for `admitted`, `correlation` and `durable`. Each hop matches the receipt to its request by `rid`. `durable` is always `false` until the inbox is durable.

## Wire v1

Wire v2 refuses every v1 frame except a local `gateway.restart`. `--request-restart` always sends v1, so it stops 0.2.0 and later gateways. If a register gets no answer it can decode, the adapter reports that the gateway is older and points to Setup. The adapter never restarts the gateway itself.

## Time budgets

`send` and `deliver` carry `budgetMs` in the frame header, outside the message. Each hop waits the smaller of `budgetMs` and 15 seconds, minus 250 ms. It forwards that wait minus another 250 ms, so the next hop gives up first. A hop that can't forward a positive budget answers `not_admitted` with code `expired`. The gateway drops a forwarded frame if its budget expires in the queue, but budget expiry doesn't cancel a write in progress.

## Identity

A `PeerRef` is `machineId`, Pi's `sessionId`, and a random `runtimeNonce`. The nonce changes on reload, new session, fork, and resume. A send to an old nonce fails, so it never reaches the replacement. A gateway reconnect keeps the identity and state.

Models address peers by handle: `s-` and the first four hex digits of the SHA-256 of `machineId` and `sessionId`, longer if the prefix is taken. Each handle binds the runtime that `peers_list` last saw, and a send never goes to a newer runtime. A new runtime takes its session's handle only if the old runtime is no longer listed, marked `restarted`. Otherwise it gets the next `/n`. For a new tool send, `replyTo` accepts only the alias that `peers_take` shows after `id` and resolves the sender and scope from the last 256 taken messages. The index keys messages by sender, recipient, scope, and message ID. The tool refuses a different `scope` or a reply to a restarted sender. For bridge sends, the index tracks the 256 most recent distinct message IDs, and a raw ID taken under more than one key requires a matching sender and scope.

## Inbox, wake, and take

Message bodies never enter Pi's queue, because Pi can't report when a queued message was consumed.

- The adapter keeps messages in its own bounded inbox.
- A new admission asks for a wake: one notice that counts waiting messages and names senders by handle.
- `peers_take` moves up to 8 messages into the conversation. It keeps their receipts.
- `peers_take` with `waitSeconds` waits for the first admission. Only one waiter runs at a time.

Wake rules:

- **Idle**: one notice goes out with `triggerTurn`. At most one is outstanding, and only its own `message_end` clears it. A notice not seen after 5 seconds shows as `degraded_unobserved`.
- **Busy**: the adapter records one pending wake and sends it at the next `agent_before_settle`.
- **Settled**: pending wakes clear.
- **Compaction**: after a manual compaction, one check wakes the model if Pi is idle and a wake is pending.

Escape doesn't replay or cancel anything. Discovery, control traffic, and duplicates never wake the model.

While the gateway is unreachable, `peers_take` still returns admitted messages. After the automatic reconnect gives up, the runtime stays disconnected until a remote tool's recovery preflight or `/peers reconnect` succeeds.

## Remote link

Each gateway keeps a circuit breaker for its remote machine.

- **Closed**: after a lost link or failed handshake, up to 6 attempts within 60 seconds, backing off from 250 ms.
- **Open**: sends fail at once with `link_down`. One probe runs after a jittered delay between 30 seconds and 5 minutes.
- **Half-open**: one probe in flight. Success closes the breaker and refetches the roster.

Sessions see `up`, `probing`, or `down` through `link.state` frames.

On the link, `send` can name a peer by a number instead of its full `PeerRef`. Numbers are never reused, are capped at 1,024 for each direction, and end with the link.

The gateway writes JSON events to stderr, at most one per kind every 30 seconds, with a `suppressed` count: `link_state`, `forward_timeout`, `expired`, and `overloaded`. They carry no payload, path, or credential.

## Trust model

- Gateways speak plain TCP inside the tailnet. WireGuard encrypts and authenticates the path.
- Identity and remote permissions come only from the local `tailscaled`, through `tailscale whois --json <ip>`. The socket's local address must be this node's tailnet IP, and the peer must resolve to another node.
- The tailnet policy grants actions through the app capability `github.com/mich-murphy/cap/pi-peers`. Each entry grants its actions on its scopes only. Unknown actions are ignored, and `"*"` grants nothing.
- The destination enforces grants. `push` delivers requests, updates, and replies. Without `push`, `reply` admits one reply and up to 8 updates to a message this node sent, within 600 seconds. An admitted reply uses the allowance, but a refused reply doesn't. After an `unknown` outcome for a reply, the gateway refuses updates to the original message and allows a retry only with the same `message.id`. `discover` shares the roster.
- Capabilities are reread every 15 seconds.
- Whoever controls the tailnet's coordination server or policy file decides identity and permissions.
- Local `policies` cover sessions on this machine only.
- The local socket trusts the same user account, not individual processes.
