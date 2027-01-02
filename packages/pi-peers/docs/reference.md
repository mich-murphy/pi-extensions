# Commands, tools, settings, and limits

This page is a reference for `pi-peers`. For setup, see [Get started](../README.md#get-started).

## Commands

The menus need Pi's terminal UI. In an RPC client, `/peers` reports the session status instead of opening a menu. Use `/peers status` or `/peers doctor` for read-only diagnostics. The following table lists the commands:

| Command | Effect |
| --- | --- |
| `/peers` | Opens the **Peers** menu. |
| `/peers status` | Shows the session's machine name, scopes, inbox, and remote links. |
| `/peers setup` | Opens **Setup**. |
| `/peers doctor` | Checks the configuration, gateway, permissions, and remote link, and suggests next steps. It doesn't write files or start the gateway. |
| `/peers reconnect` | Reconnects to the gateway. It keeps the inbox, and doesn't resend messages with an unknown outcome. |
| `/peers reset` | Opens **Reset**, which [turns off peers](setup.md#turn-off-peers). |

While a peers action runs, setup, reset, and reconnect refuse to start with `Peers is busy with another action. Try again when it finishes.`

In print and JSON modes, the commands show nothing, and setup and reset don't run. A session with a saved setup still connects to the gateway, and can start it.

## Tools

The following table lists the tools that a model can call:

| Tool | Parameters | Effect |
| --- | --- | --- |
| `peers_list` | `scope?` | Lists the sessions that this session can find, with their handles, machine names, and labels. Without `scope`, it covers all the session's scopes. |
| `peers_send` | `to`, `kind`, `content`, `format?`, `replyTo?`, `status?` | Sends a request, reply, or update to one session. |
| `peers_take` | `limit?` (1 to 8, default 4), `waitSeconds?` (0 to 300, default 0) | Moves messages from the inbox into the conversation. |

A session can appear in `peers_list` even if you don't have permission to message it.

If `peers_take` is in a session's active tools, an incoming message can wake the model, even if no call is waiting. After a failed turn in an interactive or RPC session, messages don't wake the model until a later turn completes, so they can't cut short an automatic retry. If nothing retries the turn, send a prompt. Aborting a turn or moving to another point with `/tree` ends the hold. The next message to arrive can then wake the model as usual.

### Call the tools from codemode

A codemode script can call only `peers_list`. Call `peers_send` and `peers_take` directly. If a script fails after a send, it can't tell whether to resend. If it fails after a take, it can lose messages.

### Identify a session

- **Handle:** a name such as `s-4f2a`, which works only in your session. If the same peer runs twice, the second one can appear as `s-4f2a/2`. A **(restarted)** marker means that the peer's earlier unread messages and receipts are gone.
- **Label:** text that the peer chooses, so it isn't proof of identity. It starts with the name of the Git worktree or, outside Git, the working directory.
- **Machine name:** the computer that the session runs on. The gateway verifies it.

### Reply to a message

Set the following parameters:

- **`kind`:** `reply`.
- **`to`:** the handle of the session that sent the message.
- **`replyTo`:** the alias that `peers_take` shows after `id`, such as `m-3f2a`.

The reply uses the scope of the original message. You can set `status` on a reply or update, but not on a request.

### Set the format

`format` can be `markdown` (the default), `text`, `git-diff`, or `git-format-patch`. Pi doesn't apply patches or diffs.

## Outcomes of a send

The following table lists the outcomes:

| Outcome | Meaning |
| --- | --- |
| `admitted` | The recipient's inbox accepted the message. Don't resend it. This doesn't mean that the recipient read it or did the work. |
| `not_admitted` | The message didn't reach the inbox, so sending it again can't create a duplicate. First, check [the reason](#reasons-for-not_admitted). |
| `unknown` | The message might have arrived. Don't resend it. Ask the recipient. |

### Reasons for `not_admitted`

The following table lists common reasons:

| Reason | What to do |
| --- | --- |
| `link_down` | Wait for the link to the other computer to recover. |
| `no_route` | List the peers again. The session might have restarted or closed. |
| `expired` | Try once more. The message ran out of time before delivery. |
| `forbidden` | Don't retry. The result says what's missing, such as a permission or an open [reply window](gateway-reference.md#reply-windows). |
| `overloaded` | Follow the hint in the result. Don't retry in a loop. |

## Footer

The Pi footer shows the state of the connection and inbox. If peers is off, it shows nothing.

| Footer | Meaning |
| --- | --- |
| **peers ⋯ setting up** | A setup action is running. |
| **peers ✓** | Connected, and the inbox is empty. |
| **peers ● 2** | Connected, with two unread messages. |
| **peers ✓ waiting…** | `peers_take` is waiting for a message. |
| **peers ✓ ! desktop down** | The gateway is running, but the link to `desktop` is down. This warning can also follow the unread count. |
| **peers ! activation pending** | The settings are saved, but aren't active or confirmed. To activate them, open **Setup**. |
| **peers ✕ offline** | The session isn't connected to the gateway. Run `/peers reconnect`. If that fails, run `/peers doctor`. |
| **peers ✕ setup failed** | The session couldn't start peers. Run `/peers doctor`. |

## Configuration

Guided setup writes `pi-peers.json` in your Pi agent directory, which is `~/.pi/agent` by default. Pi doesn't read this file from a project. Without the file, new sessions don't connect.

The following example turns on discovery and messages in the `team` scope. Replace `SOCKET_PATH` with the absolute path to the gateway socket:

```json
{
  "machineId": "workstation",
  "socketPath": "SOCKET_PATH",
  "scopeIds": ["team"],
  "label": "Engineering session",
  "policies": [
    { "machineId": "workstation", "scopeId": "team", "permissions": ["discover", "push"] }
  ]
}
```

The file must be valid UTF-8 and can be up to 32 KiB. The extension rejects unknown fields. The following table lists the fields:

| Field | Required | Value |
| --- | --- | --- |
| `machineId` | Yes | The machine name. It must match `^[a-z][a-z0-9-]{0,31}$`. |
| `socketPath` | Yes | An absolute path that ends in a filename. The limit is 100 bytes, without control characters. |
| `scopeIds` | Yes | One to four unique names that match `^[A-Za-z0-9_-]{1,64}$`. |
| `label` | Yes | 1 to 128 bytes of visible text, without control or bidirectional characters. Leave out paths and transcript text. |
| `shareBranch` | No | If `true`, adds the Git branch at connection time to the label. The default is `false`. |
| `maxWaitSeconds` | No | The longest wait for `peers_take`, from 1 to 300 seconds. The default is 300. |
| `policies` | Yes | Up to 256 entries, each with `machineId`, `scopeId`, and `permissions`. The permissions are `discover` and `push`. The extension ignores the retired permissions `read` and `interest`. |

### Older configurations

The extension uses the older `session-communication.json` file and `comms/` directory only if neither `pi-peers.json` nor `pi-peers/` exists. It doesn't combine the two sets or migrate the older files. For migration steps, run `/peers doctor`.

## Limits

The following table lists the limits:

| Item | Limit |
| --- | --- |
| Frame | 32 KiB, including the length prefix |
| Message `content` | 24,576 bytes of UTF-8, and the full frame must still fit after JSON escaping |
| `refs` in a wire message | 8. `peers_send` doesn't set them. |
| Inbox | 64 messages, up to 1 MiB |
| Receipts | Up to 1,024 for each session, for at least 10 minutes while the session runs |
| Local connections to a gateway | 30 |
| Active operations in a session | 8 |
| Queued calls to `peers_send` | 16 |
| Attempts to send a message | 3 within 15 seconds |

The 15 seconds for a send include any wait for a free operation or for the gateway to reconnect. A wait doesn't count as an attempt. `peers_take` doesn't wait for queued sends.

Activating reviewed settings stops pending sends from retrying on the replacement connection. If an earlier attempt may have reached the inbox, the outcome is `unknown`; don't send it again.

For remote links, see [Timers and limits](gateway-reference.md#timers-and-limits) of the gateway.
