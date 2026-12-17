# `pi-gateway`

Routes messages between Pi sessions on one machine, and optionally to one gateway on another machine over a tailnet. It keeps no messages and never installs a service.

## Build

```sh
cargo build --locked --release
```

The binary is `target/release/pi-gateway`. For two machines, see [Connect two machines](../docs/remote-setup.md).

## Command line

| Command | Effect |
| --- | --- |
| `--config <path>` | Runs until stopped. Prints one `ready` line on stdout once bound. |
| `--managed --config <path>` | Runs while local sessions are registered. |
| `--version [--json]` | Prints the version, and with `--json` the wire versions and capabilities. |
| `--diagnose <path>` | Read-only snapshot of the configuration and Tailscale identity. It isn't evidence of a running gateway or live link. |
| `--setup-lock <path>` | Holds the setup lock while stdin stays open. Never delete this lock file. |
| `--request-restart <path>` | Sends one managed restart request. An unknown outcome isn't retried. |

All paths are absolute. `--managed` is valid only before `--config`.

### Managed lifetime

Managed mode waits 10 seconds for the first registration. When the last registered session disconnects, it waits 750 ms for a reconnect, then exits and removes its socket.

Managed mode holds a permanent `<socketPath>.managed.lock` that records the socket, so the next managed start can remove that exact stale socket after a crash. If startup reports `managed-ownership-ambiguous`, stop participating sessions and choose a new socket path. Never delete an unverified socket or the lock to make startup succeed.

## Configuration

The configuration is strict JSON, 32 KiB or smaller, with no unknown fields.

| Field | Constraint |
| --- | --- |
| `machineId` | `^[a-z][a-z0-9-]{0,31}$` |
| `socketPath` | Absolute and at most 100 bytes. The parent must be yours with mode `0700`. |
| `scopeIds` | 1 to 64 unique values matching `^[A-Za-z0-9_-]{1,64}$` |
| `policies` | Up to 64 local grants, one for each scope. `machineId` must be your own, and `scopeId` must be in `scopeIds`. |
| `policies[].permissions` | 1 to 4 unique of `discover`, `push`, `read`, and `interest`. `read` and `interest` are retired and grant nothing. |
| `policies[].direction` | Optional, only `outgoing`, which is ignored. `incoming` is refused. |
| `remote.endpoint` | `{"mode":"listen"\|"connect","address":"IP:port"}`. A listener uses its own tailnet IP, and can use port `0`. |
| `remote.tailscale` | Optional absolute path to the `tailscale` command. |
| `remote.replyWindowSeconds` | Optional integer from `60` to `86400`. Defaults to `7200` (2 hours) from the original send. Omit it for gateways that don't recognise it. |
| `remote.refreshMilliseconds` | Optional integer from `250` to `3600000`. Defaults to `15000` (15 seconds). Sets how often the gateway asks Tailscale again who a linked peer is and what it can do, so a revocation takes effect within one interval. Lower values are mainly for tests and add `tailscale` command calls. Leave the field unset if the gateway doesn't recognise it. |

Without `remote.tailscale`, the gateway tries `/usr/local/bin/tailscale`, `/opt/homebrew/bin/tailscale`, `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, `/usr/bin/tailscale`, `/run/current-system/sw/bin/tailscale`, and `/nix/var/nix/profiles/default/bin/tailscale`. It never searches `PATH`.

A configuration from before 0.4.0 doesn't start, and `--diagnose` reports `{"state":"retired-certificates"}`.

## Tailscale identity

The remote link uses capability `tailscale-identity-v1`. The peer's identity and permissions come only from `tailscale whois --json <ip>` and `tailscale status --json --peers=false`.

The `tailscale` command, every symlink to it, and a `#!` wrapper's interpreter must belong to root or you and not be group- or world-writable. Any failure refuses the link.

Before any byte moves, both sides check the following:

- The local address is this node's tailnet IP, and the peer's isn't.
- `whois` names another unexpired node that owns the peer IP.
- The node's MagicDNS name is in this tailnet. Its first label is the peer's `machineId`.
- On the listening side, the peer holds at least one `github.com/mich-murphy/cap/pi-peers` grant toward this node.

Each grant entry is `{"scopes":[…],"allow":[…]}` and grants its actions on its scopes only. `push` implies `reply`. `*`, invalid scopes, and unknown actions grant nothing. Over 64 entries, 64 scopes in one entry, or 16 KiB of JSON refuses the link.

- `discover`: the peer receives roster entries for your sessions in those scopes.
- `push`: the peer delivers `request`, `update`, and `reply`.
- `reply`: the peer can answer a message your session sent it, with one reply and up to 8 updates within the receiving gateway's reply window (2 hours by default). The gateway records local sends to the linked peer, including peers with `push`. Answered entries count towards the 4,096-entry limit until their window ends. When the table is full, new sends to that peer fail with `overloaded`.

Only the last linked peer's reply windows survive a disconnect. To recover them, the peer must reconnect with the same Tailscale StableID and machine name. A link to another peer discards the previous peer's windows. A gateway restart forgets all entries. A link revocation discards them, including an identity change, a vanished node, an expired key, two failed identity refreshes, or a listener losing all grants for the peer. A transport drop alone doesn't revoke the link. Each answer still needs a current grant.

The destination decides. The gateway rereads `whois` every 15 seconds by default. A changed or expired node, or two failed refreshes, closes the link. Only one remote link is active at a time.

`--diagnose` reports `{"state":"configured","trust":"tailscale",…}`, and in connect mode the peer and its grants. Otherwise it reports `{"state":"degraded","reason":…}` with `tailscale-missing`, `tailscale-not-running`, `tailscale-error`, `not-tailnet-address`, or `own-name`. The `own-name` report includes the configured `machineId` and the current MagicDNS label in `remote.self.name`. A remote failure, including `remote-listen-unavailable`, leaves the local gateway running.

## Timers and limits

| Item | Value |
| --- | --- |
| Link setup | 5 seconds, and 2 seconds for each `tailscale` call |
| Identity refresh | 15 seconds by default, closing after 2 failures |
| Ping, close after silence | 30 seconds, 90 seconds |
| Reconnect | 6 attempts in 60 seconds from 250 ms, then the breaker opens |
| Breaker probe | 30 seconds to 5 minutes with jitter, forever |
| Forwarded operation timeout | The smaller of `budgetMs` and 15 seconds, minus 250 ms for each hop |
| Local connections | 30 |
| Remote sessions imported | 30 |
| Buffers | 8 MiB total, 256 KiB for each local connection, 1 MiB for the remote link |

## Signals and restart

`SIGTERM` and `SIGINT` stop the gateway and remove its socket. Configuration changes apply only after a restart. Update the configuration under the setup lock, then request a managed restart. A restart acknowledgement doesn't claim remote connectivity.

## Output

Stdout has one line: `{"event":"ready","socketPath":"…","machineId":"…"}`. A listener adds `"remoteListenAddress":"IP:port"`, which is the only way to learn a port chosen by `0`.

Stderr has JSON events, at most one per kind every 30 seconds, with a `suppressed` count. Each line has an integer `ts` field with the UTC wall-clock time in milliseconds since the Unix epoch. To display it as a UTC date and time, pass the JSON lines to `jq '.ts |= (. / 1000 | todate)'`. The events never contain payloads, labels, paths, or credentials.

## Troubleshoot

A failed start prints one `pi-gateway: <reason>` line and exits 1.

| Message | Fix |
| --- | --- |
| `invalid gateway configuration` | Remove unknown fields, duplicates, over-limit arrays, policies for other machines, and pre-0.4.0 `remote` fields. |
| `a folder above the socket or lock is a link, or others can write to it` | Use a private path with no links. |
| `the socket folder must be yours with mode 0700 and no links` | Run `chmod 700` on it, or choose another `socketPath`. |
| `socket path is longer than 100 bytes` | Shorten `socketPath`. |
| `another gateway already runs for this socket` | None. Sessions that start together run one gateway. |
| `socket path is already in use` | Stop the other listener, or choose another `socketPath`. |
| `… lock file is not a private file you own` | Give the lock your ownership and mode `0600`. Never delete it. |
| `the recorded socket did not refuse a connection` | Stop the program using it, or choose another `socketPath`. |
| `socketPath names something that is not a socket` | Choose another `socketPath`. |
| `the outcome is uncertain` | Reconnect and check before you try again. |
| `remote degraded: tailscale-missing` | Set `remote.tailscale`, or fix the command's ownership and permissions. |
| `link_refused` | Run `--diagnose`. The peer may be unknown, expired, outside your tailnet, or without a grant. |
| `ready` but no link, or `link_state` `down` repeats | Check the address, port, and both grants with `--diagnose`. Exactly one side must listen. |

## Wire v2

Every frame has `"v":2`. A v1 frame closes the connection, except a local `gateway.restart`, which is acknowledged in v1. `send` and `deliver` require `budgetMs` from 0 to 60000. Results carry `messageId`, and `admitted` adds `durable`.

Each registered session gets `{"v":2,"op":"link.state","machineId":…,"state":"up"|"down"|"probing","since":…}` after registering and on each change. `nextProbe` appears only while `down`. While no link is up, sends to that machine fail with `link_down`.

## Configuration generation guard

Capability `config-generation-v1` adds the optional local register field `expectedConfigSha256`, 64 lowercase hex characters. The gateway admits the session only if it runs in managed mode and loaded a file with that exact SHA-256. Otherwise it returns `config_mismatch` before any effect. Without the field, registration works as before.

The digest covers the exact bytes read at startup. It proves only which configuration loaded. It says nothing about grants or links. Clients must never retry registration without the guard.
