# `pi-peers`

Send messages between live Pi sessions on the same computer or across two computers over Tailscale.

## Before you begin

Treat peer messages as untrusted content. A new message can wake a model and incur provider charges. Same-computer grants apply to every project under your OS account.

## Get started

### Set up peers

To connect sessions on one computer, follow these steps:

1. Follow the [Pi extension installation instructions](../../README.md#get-started).
2. In Pi's terminal UI, run `/peers` to open **Peers**, then select **Setup**.
3. To edit a row, press <kbd>Enter</kbd>. To change permissions, open **Permissions** and use the toggles. All permissions start on.
4. Open **Review details** to check the plan, then select **Apply**.
5. Check the result. The headline starts with `✓` (done), `!` (saved but not active), or `✗` (failed). Follow the `Next:` step.

To go back one level, press <kbd>Esc</kbd>. In the **Peers** menu, <kbd>Esc</kbd> closes the menu without changes. If you leave an RPC dialog unanswered for 120 seconds, it also goes back one level or closes at the top level.

After setup, the **Setup** row shows **Manage** and opens the saved form. The form offers **Keep and reconnect**, **Activate saved configuration**, and **Link a remote computer**. If you have a link, it also offers **Remove the remote link**.

If the gateway needs repair, **Setup** shows **Repair needed**. If a newer pinned gateway is available, **Setup** shows **Update available** and offers **Update gateway**. Setup doesn't run repair or update automatically.

### Send your first message

To try messaging on one computer, follow these steps:

1. Start two Pi sessions.
2. In one session, ask the model to call `peers_list` and then use `peers_send` to send a request to the other session's handle.
3. In the receiving session, ask the model to call `peers_take` to read the message.

If `peers_take` is in the receiving session's active tool list, an incoming message can wake the model even when it isn't waiting in `peers_take`.

### Turn off peers

To turn off peers for this agent directory, select **Reset**, review the changes, and select **Turn off peers**. Use the `/peers` commands in an interactive session. In print and JSON modes, they show nothing, and setup and reset don't run.

### Link a remote computer

To link two computers, install [Tailscale](https://tailscale.com) on both, then follow these steps:

1. On each computer, set up peers. Use the first label of the computer's MagicDNS name as its machine name.
2. On one computer, select **Setup** > **Link a remote computer**. Set **Connection** to **Listen on this computer**. The default port is 7443. To generate a grant that names the other computer, enter its MagicDNS name or tailnet IP in **Other computer**. Select **Link**.
3. On the other computer, open the same form and set **Connection** to **Connect to another computer**. Enter the listener's MagicDNS name or tailnet IP in **Other computer**, and enter its port in **Port**. Select **Link**.
4. Add the grants for the access you want to your tailnet policy. When you select **Link**, setup shows a grant for the other computer to use sessions on this computer. The following listener-side example lets `desktop` reach and use sessions on `laptop`:

   ```json
   {
     "src": ["desktop"],
     "dst": ["laptop"],
     "ip": ["tcp:7443"],
     "app": { "github.com/mich-murphy/cap/pi-peers": [{ "scopes": ["local"], "allow": ["discover", "push"] }] }
   }
   ```

The receiving gateway enforces the grant. To revoke access, remove the grant. To remove the connection from your setup, select **Remove the remote link**. See [Tailscale grants and manual remote setup](docs/remote-setup.md) for grant rules and manual instructions.

If you see `This link uses retired certificates or keys. Link again over Tailscale.`, link again. You can then delete the retired link's `pair-*` and `keys/` directories. Keep `pairing.json` because setup still checks it.

## Commands

Use these commands to manage peers:

| Command | Effect |
| --- | --- |
| `/peers` | Opens **Peers** in the terminal UI or an attended RPC client. |
| `/peers status` | Shows this session's machine, scopes, inbox, and remote links. |
| `/peers setup` | Opens **Setup**. |
| `/peers doctor` | Checks the configuration, gateway, permissions, and remote link, and reports next steps. It doesn't write files or start the gateway. |
| `/peers reconnect` | Retries the connection. It keeps the inbox and doesn't resend messages with uncertain delivery. |
| `/peers reset` | Opens **Reset**. Reset keeps the executable and doesn't request a gateway stop. |

While an action runs, other changes and reconnects are unavailable. A refused command reports `Peers is busy with another action. Try again when it finishes.`

## Tools

The following tools let a model find, send to, and receive messages from other sessions:

| Tool | Parameters | Purpose |
| --- | --- | --- |
| `peers_list` | `scope?` | Lists sessions you can message, with their handles, machines, and labels. |
| `peers_send` | `to`, `kind`, `content`, `format?`, `replyTo?`, `status?` | Sends a request, reply, or update to one session. |
| `peers_take` | `limit?` (1 to 8, default 4), `waitSeconds?` (0 to 300, default 0) | Moves inbox messages into the conversation. |

Keep these rules in mind when using the tools:

- Codemode scripts can call only `peers_list`. Call `peers_send` and `peers_take` directly. If a script fails after a send, it can't tell whether to resend. If it fails after a take, it can lose the messages it took.
- If all eight active peer operation slots are in use, up to 16 `peers_send` calls can queue. Waiting for a slot or a managed gateway reconnect counts toward the original 15-second send budget. Waiting doesn't add a delivery attempt or block `peers_take` on pending sends.
- The supported `format` values are `text`, `markdown`, `git-diff`, and `git-format-patch`. Pi doesn't apply patches or diffs.
- A handle such as `s-4f2a` identifies a peer and is local to your session. A second simultaneous runtime of that peer can appear as `s-4f2a/2`. A **(restarted)** marker indicates that the previous runtime's unread inbox and receipts are gone.
- For `replyTo`, use only the alias that `peers_take` shows after `id`, such as `m-3f2a`. A message that specifies `replyTo` uses the original message's scope.
- A session label starts with its Git worktree root folder name or, outside Git, its working directory name. `peers_send` and `peers_take` show known labels alongside handles. Labels are self-reported. To identify a computer, use the machine name, which the gateway verifies.

## Footer states

The Pi footer shows the connection and inbox state:

| Footer | Meaning |
| --- | --- |
| **peers ⋯ setting up** | A setup action is running. |
| **peers ✓** | Connected, with an empty inbox. |
| **peers ● 2** | Connected, with two unread messages. |
| **peers ✓ waiting…** | `peers_take` is waiting for a message. |
| **peers ✓ ! desktop down** | The link to `desktop` is down or reconnecting. Sends to it fail with `link_down`, and the gateway keeps retrying. |
| **peers ! activation pending** | Settings are saved but not active or not yet confirmed. Open **Setup** to activate them. |
| **peers ✕ offline** | The session isn't connected to the gateway. Run `/peers reconnect`. If that fails, run `/peers doctor`. |
| **peers ✕ setup failed** | This session couldn't start peers. Run `/peers doctor`. |

## Configuration

The extension reads `pi-peers.json` from Pi's agent directory (`~/.pi/agent` by default), not from the project. Without a configuration file, the extension stays off. If there is no current state but `session-communication.json` or `comms/` exists, the extension uses the legacy state set without migrating it. Run `/peers doctor` for migration instructions.

The configuration file has a 32 KiB limit. The extension rejects unknown keys. This example enables discovery and messaging in the `team` scope. Replace `SOCKET_PATH` with the absolute path to your gateway socket:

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

The following table describes the configuration fields:

| Field | Required | Constraint |
| --- | --- | --- |
| `machineId` | Yes | Matches `^[a-z][a-z0-9-]{0,31}$`. |
| `socketPath` | Yes | An absolute path of at most 100 bytes, without control characters, that ends in a filename. |
| `scopeIds` | Yes | One to four unique values matching `^[A-Za-z0-9_-]{1,64}$`. |
| `label` | Yes | 1 to 128 bytes of visible text without control characters or bidirectional controls. Keep paths and transcript text out of the label. |
| `shareBranch` | No | If `true`, includes the Git branch at connection time in the label. The default is `false`. |
| `maxWaitSeconds` | No | Caps the `peers_take` wait at 1 to 300 seconds. The default is 300. |
| `policies` | Yes | Up to 256 entries. Each entry contains `machineId`, `scopeId`, and `permissions` (`discover` and `push`). |

## How it works

After guided setup, the first session that needs the shared gateway starts it if it isn't already running. Each session connects to that gateway and keeps its own inbox in memory.

The following diagram shows a message that arrives on another computer:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/peers-message-narrow.svg">
  <img src="../../docs/images/peers-message.svg" alt="The sender passes a message to its gateway, which sends it over Tailscale to the receiver's gateway. That gateway checks the grant and passes the message to the receiver's inbox. An admitted receipt returns to the sender. Later, the receiver calls peers_take to read the message.">
</picture>

**Figure 1.** The receipt means that the message is in the inbox, not that anyone has read it.

### Delivery receipts

A send reports one of these outcomes:

| Outcome | Meaning |
| --- | --- |
| `admitted` | The recipient's inbox accepted the message. This doesn't mean the recipient read it or finished the work. |
| `not_admitted` | The recipient's inbox didn't accept the message. With `link_down`, `expired`, or `no_route`, sending again can't duplicate it. `no_route` means the runtime isn't reachable. If a grant or policy refused the send (`forbidden`), see the result note for details. |
| `unknown` | The message might have arrived. Don't resend it. Ask the recipient whether it arrived. |

The following diagram shows what to do for each outcome:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/peers-outcome-narrow.svg">
  <img src="../../docs/images/peers-outcome.svg" alt="A send reports one of three outcomes. If it is admitted, the message is in the inbox, so there is nothing to resend. If it is unknown, the message might have arrived, so ask the recipient. If it is not_admitted, the message is not in the inbox, so check the reason before you try again.">
</picture>

**Figure 2.** If the outcome is unknown, don't send the message again.

### Security

Review changes before applying them. If you cancel, press Esc, or leave a dialog unanswered before **Apply**, setup doesn't write files, download anything, or start a gateway. After **Apply**, Esc hides progress but doesn't cancel the work. Setup has no unattended bypass.

Guided setup can reuse an existing verified gateway. If it needs a new gateway, it installs the pinned [Pi Gateway v0.4.9](https://github.com/mich-murphy/pi-extensions/releases/tag/pi-gateway-v0.4.9) on macOS arm64, Linux arm64, or Linux x64. Setup prefers a Nix build of the pinned source. If Nix is unavailable or the build fails, setup can download the reviewed native archive and check it against the pinned manifest. If the install directory is unsafe, setup stops instead of falling back. If there's no verified install or acquisition option, including on Intel macOS, setup reports **Blocked**.

The macOS binary uses ad hoc signing and isn't notarized. Gatekeeper or device policy can block it. Setup doesn't clear quarantine.

When Pi registers with a setup-managed gateway, it sends the SHA-256 digest of the gateway configuration it expects. The gateway accepts guarded registration only if it loaded those exact configuration bytes. Setup applies new remote settings to this Pi session only after review. Other open sessions keep their earlier adapter settings. The receiving gateway enforces tailnet grants for every session.

## Limitations

`pi-peers` doesn't export transcripts, transfer files, apply patches, or run tasks on another session.

The following limits apply to messaging:

| Limit | Value |
| --- | --- |
| Frame size | 32 KiB, including the length prefix |
| Message `content` | 24,576 bytes of UTF-8 |
| `refs` per message | 8 |
| Inbox | 64 messages, up to 1 MiB |
| Delivery receipts | Up to 1,024 per session, kept for at least 10 minutes |
| Local sessions per gateway | 30 |
| Send attempts | Up to 3 within 15 seconds |
| Remote link reconnects | Up to 6 attempts within 60 seconds, then probes every 30 seconds to 5 minutes on the connecting side |

## Troubleshoot

If settings are saved but not active, select **Setup** > **Activate saved configuration** > **Connect and activate**. If the saved settings are already live, this action can connect without a restart. Setup sends at most one restart request, and only when it knows the running gateway's machine name matches the saved name. A differently named gateway refuses the request. Setup doesn't replay an uncertain restart request.

If the running name is different or unknown and activation remains pending, close all Pi sessions that use the socket. If you started the gateway by hand, stop it now. Then reopen Pi.

If a setup-owned gateway executable disappears or changes, select **Setup** > **Repair installation**. Setup doesn't run the broken file.

For startup details, check `startup-*.log` in the `pi-peers/` state directory (`comms/` for legacy setups). The launcher writes a log for each gateway it starts, keeping up to 20 logs. Before it starts the gateway, it removes logs older than 14 days, except for the newest. It also removes unused `install-*` and `repair-install-*` directories at least an hour old, unless a setup, reset, or repair is unfinished.

### Run the gateway by hand

If guided setup reports **Blocked**, follow these steps in a trusted checkout:

1. From the repository root, build the gateway. If you need the toolchain, run `nix develop` from the root first.

   ```sh
   cd packages/pi-peers/gateway
   cargo build --locked --release
   ```

2. Write a [gateway configuration](gateway/README.md#configuration). Of the top-level Pi configuration fields, copy only `machineId`, `socketPath`, `scopeIds`, and `policies`. The gateway rejects the other Pi fields. Make sure the parent directory of the socket meets the gateway's ownership and mode requirements.
3. From the gateway directory, run the following command. Replace `GATEWAY_CONFIG_PATH` with the absolute path to the gateway configuration file.

   ```sh
   ./target/release/pi-gateway --config "GATEWAY_CONFIG_PATH"
   ```

4. Write `pi-peers.json` in the Pi agent directory and run `/peers reconnect` in Pi.

## Learn more

See the [gateway command-line and protocol reference](gateway/README.md) for gateway settings, limits, and diagnostics.

## Get help

To ask a question or report a problem, see [Get help](../../README.md#get-help).
