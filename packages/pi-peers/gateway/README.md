# `pi-gateway`

`pi-gateway` routes messages between Pi sessions on one computer and can link to one gateway on another computer over a Tailscale network. It doesn't persist messages or install a service.

This page is a reference. For guided setup, start with [Set up peers](../README.md#set-up-peers).

## Build

To build the gateway, run this command from the gateway source directory:

```sh
cargo build --locked --release
```

The build writes the executable to `target/release/pi-gateway`. To use it on two computers, see [remote setup and Tailscale grants](../docs/remote-setup.md).

## Command line

The following table lists the arguments to `pi-gateway`. Replace `PATH` with the absolute path to the gateway configuration file, or to the setup lock file for `--setup-lock`. If you use `--managed`, put it immediately before `--config`.

| Arguments | Effect |
| --- | --- |
| `--config PATH` | Starts a foreground gateway that runs until stopped. It prints one `ready` line to stdout after binding its socket. |
| `--managed --config PATH` | Starts a gateway that tracks local registrations to determine when to exit. |
| `--version [--json]` | Prints the version. If you include `--json`, the output also includes the supported wire versions and capabilities. |
| `--diagnose PATH` | Reports a read-only snapshot of the configuration and Tailscale identity. It doesn't verify that a gateway or link is running. |
| `--setup-lock PATH` | Holds the setup lock while stdin stays open. Don't delete the lock file. |
| `--request-restart PATH` | Sends one managed restart request. It doesn't retry an uncertain outcome. |

### Managed lifetime

In managed mode, the gateway waits up to 10 seconds for the first registration. When the last registered session disconnects, the gateway waits 750 milliseconds for a new registration, then exits and removes its socket if none arrives.

The managed gateway holds a permanent lock file named by appending `.managed.lock` to `socketPath`. The lock records the socket's identity so the next managed gateway can remove that exact stale socket after a crash. If startup reports `managed-ownership-ambiguous`, stop participating sessions and choose a new socket path. Don't delete an unverified socket or the lock to make startup succeed.

## Configuration

The gateway reads strict JSON up to 32 KiB and rejects unknown fields. The following table describes the supported fields:

| Field | Constraint |
| --- | --- |
| `machineId` | Matches `^[a-z][a-z0-9-]{0,31}$`. |
| `socketPath` | An absolute path of at most 100 bytes that ends in a filename. You must own the parent directory. Use mode `0700` so group and other users have no access. |
| `scopeIds` | 1 to 64 unique values matching `^[A-Za-z0-9_-]{1,64}$`. |
| `policies` | Up to 64 local grants, at most one per scope. Each grant uses the local `machineId` and a `scopeId` from `scopeIds`. |
| `policies[].permissions` | One to four unique values from `discover`, `push`, `read`, and `interest`. The gateway accepts the retired `read` and `interest` values, but they grant nothing. |
| `policies[].direction` | Optional. The gateway accepts and ignores `outgoing` and rejects `incoming`. |
| `remote.endpoint` | Required if you configure `remote`. Set `mode` to `listen` or `connect`. Set `address` in `IP_ADDRESS:PORT` format, where `IP_ADDRESS` is the tailnet IP (in brackets for IPv6) and `PORT` is the TCP port. In `listen` mode, use your own tailnet IP. Only `listen` mode accepts port `0`. |
| `remote.tailscale` | Optional absolute path to the `tailscale` command. |
| `remote.replyWindowSeconds` | Optional integer from 60 to 86,400. The default is 7,200 seconds (2 hours), starting at the original send. |
| `remote.refreshMilliseconds` | Optional integer from 250 to 3,600,000. The default is 15,000 milliseconds (15 seconds). This interval controls how often the gateway rechecks the linked peer's identity and permissions. |

If your gateway version doesn't recognize `remote.replyWindowSeconds` or `remote.refreshMilliseconds`, omit those fields. Revoked permissions stop working at the next successful identity check. Shorter refresh intervals are mainly for testing and increase the number of `tailscale` calls.

If you omit `remote.tailscale`, the gateway uses the first path it finds in the following search order. It doesn't search `PATH`.

- `/usr/local/bin/tailscale`
- `/opt/homebrew/bin/tailscale`
- `/Applications/Tailscale.app/Contents/MacOS/Tailscale`
- `/usr/bin/tailscale`
- `/run/current-system/sw/bin/tailscale`
- `/nix/var/nix/profiles/default/bin/tailscale`

## Tailscale identity

The remote link uses the `tailscale-identity-v1` capability. The gateway gets the peer's identity and permissions only from `tailscale whois --json PEER_IP` and `tailscale status --json --peers=false`. `PEER_IP` is the peer's tailnet IP address.

Root or your OS account must own the `tailscale` executable and any symlinks the gateway follows to it. The executable must not be group- or world-writable. For a `#!` wrapper, the gateway also checks its interpreter and any existing regular files the script references by absolute path. If a check fails, the gateway refuses the link.

Before exchanging gateway data, both sides check these conditions:

- The socket's local address belongs to this node on the tailnet. The peer's address doesn't belong to this node.
- `whois` identifies a different, unexpired node that owns the peer IP.
- The peer's MagicDNS name belongs to this tailnet. The first label of that name is the peer's `machineId`.
- On the listening side, the peer has at least one effective `github.com/mich-murphy/cap/pi-peers` grant toward this node.

The destination gateway enforces the [Tailscale grants and their allowed actions](../docs/remote-setup.md#grants). Each gateway checks identity and grants every 15 seconds by default. Only one remote link can be active at a time.

### Reply windows

The gateway records local sends to the linked peer, even if the peer has `push`. Answered entries count toward the 4,096-entry reply table limit until their windows expire. If the table is full, new sends to that peer fail with `overloaded`. Each answer still needs a current grant.

A transport drop alone doesn't revoke the link. Only the last linked peer's reply windows survive a disconnect, and the peer must reconnect with the same Tailscale StableID and machine name to use them. A link to another peer or a gateway restart discards these windows.

The gateway also discards the reply windows when it revokes the link. It revokes the link if the peer's identity changes, the node disappears, the peer's key expires, or the peer loses all grants toward the listener. Two consecutive transient identity check failures also revoke the link.

### Identity diagnostics

If the checks pass, `--diagnose` reports `"state":"configured"` and `"trust":"tailscale"` in `remote`. In connect mode, it also reports the peer and the grants that peer holds toward the local node. Without a remote configuration, it reports `"state":"disabled"`. If validation succeeds only after ignoring retired remote fields or grants, it reports `"state":"retired-certificates"`.

If a Tailscale check fails, `remote.state` is `degraded`, and `remote.reason` is `tailscale-missing`, `tailscale-not-running`, `tailscale-error`, `not-tailnet-address`, or `own-name`. For `own-name`, compare the top-level `machineId` with the current MagicDNS label in `remote.self.name`. A remote failure, including `remote-listen-unavailable` during startup, leaves the local gateway running.

## Timers and limits

The following table lists gateway timeouts and resource limits:

| Item | Value |
| --- | --- |
| Link setup | Up to 5 seconds total. Each `tailscale` call has a 2-second timeout. |
| Link liveness | The gateway sends a ping after 30 seconds of silence and closes the link after 90 seconds. |
| Reconnect | The connecting gateway makes up to 6 attempts within 60 seconds, with exponential backoff based on a 250-millisecond unit and jitter. After 6 attempts in the window, the circuit breaker opens. |
| Circuit breaker probe | While the circuit breaker is open, the connecting gateway keeps probing at jittered intervals of 30 seconds to 5 minutes. |
| Forwarded operation timeout | At each hop, the gateway waits at most the smaller of `budgetMs` and 15 seconds, minus 250 milliseconds. It reserves another 250 milliseconds when passing the remaining budget to the next hop. |
| Local connections | 30. |
| Remote sessions imported | 30. |
| Buffers | 8 MiB total, 256 KiB per local connection, and 1 MiB for the remote link. |

## Signals and restart

`SIGTERM` and `SIGINT` stop the gateway and remove its socket. A running gateway doesn't reload its configuration. For a managed gateway, update the configuration under the setup lock, then request a managed restart. A restart acknowledgment doesn't confirm remote connectivity.

## Output

When the gateway starts, it prints one JSON line to stdout with `event` set to `ready` and the `socketPath` and `machineId` fields. A bound remote listener adds `remoteListenAddress` with the IP address and port. If you specify port `0`, the gateway reports the assigned port only in this line.

During operation, the gateway writes JSON events to stderr. It emits an event with the same logging key at most once every 30 seconds. If the gateway skips repeats, the next event for that key includes a `suppressed` count. Each JSON event has an integer `ts` field with the UTC wall-clock time in milliseconds since the Unix epoch. The events don't include payloads, labels, paths, or credentials. Startup and fatal diagnostics use plain text instead of JSON.

To display the timestamps as UTC date and time values, pass the JSON event lines to this command:

```sh
jq '.ts |= (. / 1000 | todate)'
```

## Troubleshoot

If startup fails, the gateway prints a reason prefixed with `pi-gateway:` and exits with status 1. Use the following messages and symptoms to identify what to check:

| Message or symptom | What to do |
| --- | --- |
| `invalid gateway configuration` | Remove unknown fields, duplicates, array entries that exceed the limits, policies for other machines, and pre-0.4.0 `remote` fields. |
| `a folder above the socket or lock is a link, or others can write to it` | Use a private path without symlinks. |
| `the folder holding the socket or lock must be yours with mode 0700` | If you own the directory, set its mode with `chmod 700`. Otherwise, use another path. |
| `socket path is longer than 100 bytes` | Shorten `socketPath`. |
| `another gateway already runs for this socket` | No action is needed. Pi sessions that start together share one gateway. |
| `socket path is already in use` | Stop the other listener, or choose another `socketPath`. |
| `lock file is not a private file you own` | Check that you own the lock file and that its mode is `0600`. Don't delete the lock file. |
| `the recorded socket did not refuse a connection` | Stop the program using the socket, or choose another `socketPath`. |
| `socketPath names something that is not a socket` | Choose another `socketPath`. |
| `the outcome is uncertain` | Reconnect and check before you try again. |
| `remote degraded: tailscale-missing` | Set `remote.tailscale`, or fix the executable's ownership and permissions. |
| `link_refused` | Run `--diagnose`. The peer might be unknown, expired, outside your tailnet, or missing a grant. |
| `ready` but no link, or repeated `link_state` events with `state` set to `down` | Use `--diagnose` to check the address and port on both computers. On the connecting computer, the report lists the grants the listener holds toward it. Check grants in the opposite direction in your tailnet policy. Exactly one side must listen. |

## Wire protocol

### Wire v2

Frames use `"v":2`. A v1 frame closes the connection, except for a local `gateway.restart` request. If the gateway accepts a v1 restart, it acknowledges the request in v1. The `send` and `deliver` requests require an integer `budgetMs` from 0 to 60,000. Their delivery outcomes carry `messageId`; `admitted` also carries `durable`.

When the gateway knows the remote machine name, it sends a `link.state` frame after registration and on each link state change. The frame includes `v`, `op`, `rid` (the registration request ID), `machineId`, `state` (`up`, `down`, or `probing`), and `since`. The gateway includes `nextProbe` only when the link is down and a probe is scheduled. While a known remote link isn't up, sends to that machine fail with `link_down` if no earlier check rejects them.

### Configuration generation guard

The `config-generation-v1` capability adds the optional `expectedConfigSha256` field to local `register` requests. The value consists of 64 lowercase hexadecimal characters. When a client sends this field, the gateway accepts the registration only if it runs in managed mode and loaded a configuration file with that exact SHA-256 digest. Otherwise, it returns `config_mismatch` before registering the session. If the client omits the field, registration proceeds without the guard.

The digest covers the exact bytes the gateway reads at startup. It verifies which configuration the gateway loaded, not which grants or links are active. If guarded registration fails, don't retry without the guard.
