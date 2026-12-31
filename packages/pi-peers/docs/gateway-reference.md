# Gateway reference

This page is a reference for `pi-gateway`. To build and run the gateway, see the [gateway README](../gateway/README.md).

## Command line

The following table lists the arguments. Replace `PATH` with the absolute path to the gateway configuration or, for `--setup-lock`, to the lock file:

| Arguments | Effect |
| --- | --- |
| `--config PATH` | Runs in the foreground until stopped. |
| `--managed --config PATH` | Runs in [managed mode](#managed-mode). Put `--managed` immediately before `--config`. |
| `--version [--json]` | Prints the version. With `--json`, also prints the wire versions and capabilities. |
| `--diagnose PATH` | Prints a read-only snapshot of the configuration and Tailscale identity. |
| `--setup-lock PATH` | Holds the setup lock while standard input stays open. Don't delete the lock file. |
| `--request-restart PATH` | Asks a managed gateway to stop, so that a new one can start. It waits up to 3 seconds. If the outcome is uncertain, it doesn't retry. |

### Managed mode

With guided setup, Pi starts the gateway in managed mode. The gateway exits and removes its socket in the following cases:

- No local session registers within 10 seconds of the start.
- The last local session leaves, and no other one registers within 750 milliseconds.

A remote link doesn't keep the gateway running.

The gateway keeps a permanent lock file, named after `socketPath` with `.managed.lock` appended. After a crash, the next managed gateway removes the old socket only if the socket matches the record in the lock file and refuses connections.

If startup reports `managed-ownership-ambiguous`, stop the sessions that use the socket, and choose a new socket path. Don't delete the lock file or a socket that you can't identify.

### Stop or restart

`SIGTERM` and `SIGINT` stop the gateway and remove its socket. A running gateway doesn't reload its configuration.

To change the configuration of a managed gateway, update the file while you hold the setup lock, and then request a restart. The request doesn't start the new gateway, and an acknowledgment doesn't mean that the remote link works.

## Socket directory

The gateway checks the directory that contains the socket, and each directory above it:

- You must own the directory that contains the socket, and its mode must be `0700`.
- You or root must own each directory above it.
- Other users can't have write access to a directory above it, unless the directory has the sticky bit.
- None of the directories can be a symlink.

## Remote settings

The following table lists the fields of `remote` in the [configuration](../gateway/README.md#configuration):

| Field | Value |
| --- | --- |
| `endpoint` | Required. `mode` is `listen` or `connect`. `address` is the listener's tailnet IP address and port, such as `100.64.0.1:7443`. It can't be a hostname. Put an IPv6 address in brackets. A listener can use port `0` to get a free port. |
| `tailscale` | Optional. The absolute path to the `tailscale` command. |
| `replyWindowSeconds` | Optional. The time to answer, as a whole number from 60 to 86,400 seconds after the original send. The default is 7,200 (2 hours). |
| `refreshMilliseconds` | Optional. The time from the end of one identity check to the next, as a whole number from 250 to 3,600,000 milliseconds. The default is 15,000 (15 seconds). Low values are mainly for tests, and call `tailscale` more often. |

If your version of the gateway rejects `replyWindowSeconds` or `refreshMilliseconds`, leave out the field.

If you leave out `tailscale`, the gateway uses the first of these paths that exists, even if the command there [isn't trusted](#checks-on-the-tailscale-command). It doesn't search `PATH`.

1. `/usr/local/bin/tailscale`
2. `/opt/homebrew/bin/tailscale`
3. `/Applications/Tailscale.app/Contents/MacOS/Tailscale`
4. `/usr/bin/tailscale`
5. `/run/current-system/sw/bin/tailscale`
6. `/nix/var/nix/profiles/default/bin/tailscale`

## Older policy values

The gateway accepts the retired permissions `read` and `interest`, but they grant nothing. In a policy, it ignores `"direction": "outgoing"`, and rejects `"direction": "incoming"`.

## Tailscale identity

The remote link uses the `tailscale-identity-v1` capability. The gateway gets a peer's identity and permissions only from `tailscale whois --json PEER_IP` and `tailscale status --json --peers=false`.

Before the gateways exchange data, each one checks the following:

- Tailscale is running, and `machineId` matches the first label of this computer's MagicDNS name.
- The local address belongs to this computer, and the peer's address doesn't.
- `whois` identifies a different computer that owns the peer's address and hasn't expired.
- The peer's MagicDNS name is in this tailnet, and its first label is a valid `machineId`. The gateway uses that label as the peer's name.
- On the listener, the peer has at least one valid [grant](remote-setup.md#grants).

A gateway can have only one active remote link.

### Checks on the `tailscale` command

If one of the following checks fails, the gateway runs without the remote link:

- The command is an executable file. The path to it has no more than 8 symlinks.
- Root or your OS account owns the command, and any symlinks to it.
- Only the owner can write to the command.
- If the command is a `#!` script, its interpreter and the existing files that it names by absolute path also pass. They can't be scripts themselves.

### Reply windows

A reply window is the time that a peer with only `reply` permission has to answer a message. Each answer also needs a current grant.

The gateway records the messages that local sessions send to the peer, even if the peer has `push`. The table holds 4,096 entries. An entry stays until its window ends, even after an answer. While the window is open, sending the same message again doesn't extend it. If the table is full, new messages to that peer fail with `overloaded`.

If only the connection drops, the peer keeps its reply windows if it reconnects with the same Tailscale StableID and machine name. The gateway discards them in the following cases:

- The gateway restarts, or links to a different peer.
- The peer's identity changes, its key expires, or it leaves the tailnet.
- The peer loses all its grants toward the listener, or its grants exceed a limit.
- Two identity checks in a row fail for a temporary reason, such as a `tailscale` error.

Except for a restart, these cases also close the link.

### Results of `--diagnose`

The following table lists the values of `remote.state`:

| State | Meaning |
| --- | --- |
| `configured` | The identity checks passed. `trust` is `tailscale`. In connect mode, the output also shows the peer, and the grants that it holds toward this computer. |
| `disabled` | The configuration has no `remote` field. |
| `retired-certificates` | The configuration is valid only without its older remote fields or grants. See [Upgrade from certificates or keys](remote-setup.md#upgrade-from-certificates-or-keys). |
| `degraded` | A check failed. `remote.reason` shows which one. |

The following table lists the values of `remote.reason`:

| Reason | What to do |
| --- | --- |
| `tailscale-missing` | Install Tailscale, or set `remote.tailscale` to its absolute path. If it's installed, [check the command](#checks-on-the-tailscale-command). |
| `tailscale-not-running` | Start Tailscale, and sign in. |
| `tailscale-error` | Run `tailscale status`, and fix what it reports. |
| `not-tailnet-address` | Set `address` to the listener's own tailnet IP address on both computers. If it's right, check that the peer is in your tailnet, that its key hasn't expired, and that its grants are within the [limits](remote-setup.md#rules-for-grants). |
| `own-name` | Set `machineId` to the first label of the computer's MagicDNS name, which is in `remote.self.name`. |

## Timers and limits

The following table lists the timers and limits:

| Item | Value |
| --- | --- |
| Link setup | 5 seconds to connect and check identity, with 2 seconds for each `tailscale` call |
| Ping | After 30 seconds without an incoming frame |
| Close a silent link | After 90 seconds without an incoming frame |
| Reconnect | Up to 6 attempts in 60 seconds. The first retry waits 500 to 755 milliseconds, and later waits are longer. |
| Reconnect after 6 failed attempts | One attempt every 30 seconds to 5 minutes, or sooner if a local session registers |
| Forwarded operation | Each hop waits for the smaller of `budgetMs` and 15 seconds, minus 250 milliseconds. The budget that it passes on is another 250 milliseconds smaller. If nothing is left to pass on, the operation fails with `expired`. |
| Local connections | 30 |
| Remote sessions | 30 |
| Buffers | 8 MiB in total, 256 KiB for each local connection, and 1 MiB for the remote link |

Only the connector reconnects. A link that drops soon after it connects counts toward the same 6 attempts.

## Output

When the gateway starts, it prints one line of JSON to standard output. `event` is `ready`, and the line includes `socketPath` and `machineId`. A listener adds `remoteListenAddress`, which shows the assigned port if you use port `0`. This line doesn't mean that the remote link works.

While it runs, the gateway writes JSON events to standard error. The events don't include message content, labels, paths, or credentials. They can include Tailscale names, login names, and IP addresses, so review them before you share them.

The gateway writes similar events at most once every 30 seconds. In the next one that it writes, `suppressed` counts the ones that it skipped. Startup and fatal errors are plain text.

`ts` is the UTC time in milliseconds since the Unix epoch. To show it as a date and time, pass the JSON events to the following command:

```sh
jq '.ts |= (. / 1000 | todate)'
```

## Error messages

The following table lists text that the messages contain, and what to do:

| Text | What to do |
| --- | --- |
| `invalid gateway configuration` | Check that the path is absolute, and compare the file with the [configuration table](../gateway/README.md#configuration). Remove `remote` fields from before version 0.4.0. |
| `a folder above the socket or lock is a link, or others can write to it` | Use a path that meets the [requirements](#socket-directory). |
| `the folder holding the socket or lock must be yours with mode 0700` | If you own the directory, run `chmod 700` on it. Otherwise, use another path. |
| `socket path is longer than 100 bytes` | Shorten `socketPath`. |
| `another gateway already runs for this socket` | No action is needed. Sessions that start together share one gateway. |
| `socket path is already in use` | Stop the other listener, or change `socketPath`. |
| `lock file is not a private file you own` | Check that you own the lock file, and that its mode is `0600`. Don't delete it. |
| `the recorded socket did not refuse a connection` | Stop the program that uses the socket, or change `socketPath`. |
| `socketPath names something that is not a socket` | Change `socketPath`. |
| `the outcome is uncertain` | Reconnect, and check the state before you try again. |

If only the remote link has a problem, the gateway keeps running for local sessions. The following table lists the warnings and events for the link:

| Text | What to do |
| --- | --- |
| `remote degraded: tailscale-missing` | Set `remote.tailscale`, or [check the command](#checks-on-the-tailscale-command). |
| `remote degraded: remote-listen-unavailable` | Check that `address` belongs to this computer, and that no other program uses the port. |
| `"event":"link_refused"` | Check `reason` in the event. For `no-caps`, add a grant from the connector to the listener. For `busy`, the listener already has a link. For other reasons, run `--diagnose`. |

If the gateway is ready but the link stays down, run `--diagnose` on both computers, and check the address and port. Exactly one computer must listen. On the connector, the output shows only the grants that the listener holds toward it. Check the other direction in your tailnet policy.

## Wire protocol

Use this section to write a client. A frame is a four-byte big-endian length, followed by 1 to 32,764 bytes of JSON.

### Version 2

Set `"v":2` in every frame. Any other version closes the connection, except for a version 1 `gateway.restart` request from a local client. If the gateway accepts that request, it answers in version 1.

A successful `close`, `gateway.restart`, `ping`, or `unwatch` reply has an empty JSON object in `outcome.value`.

`send` and `deliver` need an integer `budgetMs` from 0 to 60,000. Their outcomes include `messageId`. An `admitted` outcome also includes `durable`, and `correlation`, which is `none`, `verified`, or `unresolved`.

If the gateway knows the name of the remote computer, it sends a `link.state` frame after a session registers and after each change. The frame has the following fields:

- `v` and `op`
- `rid`: the ID of the registration request
- `machineId`: the remote computer
- `state`: `up`, `down`, or `probing`
- `since`: when the state began, in milliseconds since the Unix epoch
- `nextProbe`: the time of the next probe, in the same format. The gateway includes it only if the link is down and a probe is scheduled.

While the link isn't up, a send to that computer fails with `link_down`, unless an earlier check rejects it.

### Configuration guard

The `config-generation-v1` capability adds the optional field `expectedConfigSha256` to a local `register` request. The value is 64 lowercase hexadecimal characters.

If a client sends the field, both of the following must be true:

- The gateway runs in managed mode.
- The gateway loaded a configuration file with that SHA-256 digest.

Otherwise, the gateway returns `config_mismatch` and doesn't register the session. Don't retry without the field, because that skips the check.

The digest covers the exact bytes that the gateway read at startup. It doesn't show which grants or links are active.
