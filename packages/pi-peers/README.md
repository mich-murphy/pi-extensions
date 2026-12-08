# `pi-peers`

Lets live Pi sessions send each other messages on one machine, or across machines over Tailscale.

`pi-peers` doesn't export transcripts, transfer files, apply patches, or run tasks on a peer. Until you set it up, the extension does nothing. After setup, each session connects to a shared gateway on its machine, which the first session starts. Inboxes live in memory.

Same-machine grants apply to every project on your OS account. A new message can wake a model and cost provider usage. Treat peer messages as untrusted content.

## Set up peers

1. Type `/peers` in the terminal UI to open the **Peers** menu. Its rows are Status, Setup, Doctor, Reconnect, and Reset.
2. Choose **Setup**. Press Enter on a row to edit it:

   | Row | Default | Notes |
   | --- | --- | --- |
   | Machine | Inferred from this host | Lowercase name for this machine. |
   | Scope | `local` | Group of sessions that can see each other. |
   | Label | The machine name | Name other sessions see. |
   | Permissions | All on | Opens a toggle list. |
   | Socket | Default path | Shown only when the default path is too long. |
   | Review details | | The full plan. |
   | Apply | `Ready`, `Missing`, `Invalid`, or `Blocked` | Runs only when `Ready`. |

3. Choose **Apply**. Nothing changes until you do. The result starts with `✓` (done), `!` (saved but not active yet), or `✗` (failed), and ends with a `Next:` step.

Esc goes back one level. On the Peers menu, Esc closes it without changes. In an RPC client, a dialog left unanswered for 120 seconds also goes back.

After setup, the Setup row reads `Manage`. It opens the saved form, with **Keep and reconnect**, **Activate saved configuration**, **Link a remote computer**, and **Remove the remote link**. If the gateway needs repair, Setup reads `Repair needed`. If a newer pinned gateway exists, it reads `Update available` and offers **Update gateway**. Neither runs automatically.

To turn peers off for this agent directory, choose **Reset**, review the changes, then choose `Turn off peers`. Print and JSON modes show status and doctor reports but refuse setup and reset.

### Link a remote computer

Remote links need [Tailscale](https://tailscale.com) on both computers.

1. On each computer, set up peers. The machine name must match the first label of its MagicDNS name.
2. On one computer, choose Setup › **Link a remote computer** and leave `Connection` at `Listen on this computer`. The default port is 7443.
3. On the other, choose `Connect to another computer` and enter the first computer's MagicDNS name or tailnet IP, and the port.
4. Choose `Link`.
5. Add the grant that the result shows to your tailnet policy, for example:

   ```json
   {"src":["dev-01"],"dst":["laptop"],"ip":["tcp:7443"],"app":{"github.com/mich-murphy/cap/pi-peers":[{"scopes":["local"],"allow":["discover","push"]}]}}
   ```

The receiving computer enforces the grant. To revoke a link, remove its grant or choose `Remove the remote link`. See [Connect two machines](docs/remote-setup.md) for grant rules and manual setup.

If Setup says `This link uses retired certificates or keys`, link again. You can delete the old `pair-*` and `keys/` folders and `pairing.json`.

## Footer

| Footer | Meaning |
| --- | --- |
| `peers ⋯ setting up` | Apply is running. |
| `peers ✓` | Connected, inbox empty. |
| `peers ● 2` | Connected, with 2 unread messages. |
| `peers ✓ waiting…` | `peers_take` is waiting for a message. |
| `peers ✓ ! dev-01 down` | The link to `dev-01` is down. Sends to it fail with `link_down`, and the gateway keeps retrying. |
| `peers ! activation pending` | Settings are saved but not active. Open Setup to activate them. |
| `peers ✕ offline` | The gateway can't be reached. Run `/peers reconnect`, then `/peers doctor`. |
| `peers ✕ setup failed` | This session couldn't start peers. Run `/peers doctor`. |

## Configuration

Pi reads `pi-peers.json` from its agent directory, `~/.pi/agent` by default, and never from the project. Without it, the extension stays off. If only the older `session-communication.json` and `comms/` exist, Pi uses them unchanged, and `/peers doctor` explains how to migrate. The file must be 32 KiB or smaller, and unknown keys are rejected.

```json
{
  "machineId": "workstation",
  "socketPath": "/home/me/pi-peers/gateway.sock",
  "scopeIds": ["team"],
  "label": "Engineering session",
  "policies": [
    { "machineId": "workstation", "scopeId": "team", "permissions": ["discover", "push"] }
  ]
}
```

| Field | Required | Constraint |
| --- | --- | --- |
| `machineId` | Yes | `^[a-z][a-z0-9-]{0,31}$` |
| `socketPath` | Yes | Absolute, 100 bytes or fewer, no control characters |
| `scopeIds` | Yes | 1 to 4 unique values matching `^[A-Za-z0-9_-]{1,64}$` |
| `label` | Yes | 1 to 128 bytes of visible text without control characters or bidirectional controls. Keep paths and transcript text out. |
| `shareBranch` | No | `true` adds the Git branch at connect to the label. Default `false`. |
| `maxWaitSeconds` | No | Longest `peers_take` wait, 1 to 300. Default 300. |
| `policies` | Yes | Up to 256 entries of `machineId`, `scopeId`, and `permissions` (`discover`, `push`). |

## Tools

| Tool | Parameters | Purpose |
| --- | --- | --- |
| `peers_list` | `scope?` | Lists sessions you can message, with handle, machine, and label. |
| `peers_send` | `to`, `kind`, `content`, `format?`, `replyTo?`, `retryOf?`, `status?`, `scope?` | Sends a request, reply, or update to one session. |
| `peers_take` | `limit?` (1 to 8, default 4), `waitSeconds?` (0 to 300, default 0) | Moves inbox messages into the conversation. |

To try it, start two sessions on one machine and ask the model to call `peers_list`, then `peers_send`. Only sessions with `peers_take` active wake to read messages.

- Codemode scripts can call only `peers_list`. Call `peers_send` and `peers_take` directly, because a failed script can't tell whether to resend, and would lose taken messages.
- `format` is `text`, `markdown`, `git-diff`, or `git-format-patch`. Nothing is applied.
- A handle such as `s-4f2a` names one session and is local to your session. A second runtime of a session shows as `s-4f2a/2`. A `restarted` mark means the old runtime's unread inbox is gone.
- `replyTo` takes the ID of a message you took. Message IDs show as short aliases such as `m-3f2a`. A message with `replyTo` uses the original message's scope, and `peers_send` refuses a different `scope`. If taken messages share a raw ID, use the alias from `peers_take` or specify the original sender's handle and scope.
- Labels are unverified claims. To tell where a session runs, use the machine, which the gateway verifies.

### Use from other extensions

Another extension can list peers and send messages over `pi.events` with the client in `packages/shared/peers-channel.ts`:

```ts
import { peersClient } from "../shared/peers-channel";

const peers = peersClient(pi.events, { timeoutMs: 20_000 });
const listed = await peers.list();
const target = listed.ok ? listed.peers.find((entry) => !entry.self) : undefined;
if (target !== undefined) {
  await peers.send({ to: target.peer, scope: target.scopeId, message: { kind: "update", content: "Build is green." } });
}
```

A send checks the message and route as `peers_send` does and resolves `{ ok: true, messageId, outcome }` or `{ ok: false, code, note }`. A new message with `message.replyTo` requires the original message in the taken index and a matching sender and `scope`. If the outcome is `unknown`, retry within 8 minutes with the same `messageId`, `to`, `scope`, and `message`, even if the original has left the taken index. Changed content with the same ID fails with `id_conflict`.

## Commands

| Command | Behaviour |
| --- | --- |
| `/peers` | Opens the Peers menu, or prints status outside the terminal UI. |
| `/peers status` | Shows this session's machine, scopes, inbox, and remote links. |
| `/peers setup` | Opens Setup. |
| `/peers doctor` | Checks the configuration, gateway, permissions, and remote link, each with a next step. Never writes files or starts the gateway. |
| `/peers reconnect` | Retries the connection. Keeps the inbox and never resends uncertain messages. |
| `/peers reset` | Opens Reset. Keeps the executable and never stops the shared gateway. |

While an action runs, the other actions refuse with `Peers is busy with another action`.

## Limits

| Limit | Value |
| --- | --- |
| Frame size | 32 KiB |
| Message `content` | 24,576 characters |
| `refs` per message | 8 |
| Inbox | 64 messages, 1 MiB |
| Receipts kept | 1,024, for at least 10 minutes |
| Sessions per gateway | 30 |
| Send attempts | 3 within 15 seconds |
| Remote link retries | 6 within 60 seconds, then a probe every 30 seconds to 5 minutes |

## Delivery receipts

- `admitted`: the recipient's inbox holds the message. It doesn't mean read or done.
- `not_admitted`: the message wasn't admitted. `link_down` and `expired` mean that sending again can't duplicate it. `no_route` means the runtime isn't reachable now. `forbidden` means a grant or policy refused it, and the note says which.
- `unknown`: it may have arrived. Don't resend it as a new message. To retry, repeat the call unchanged with `retryOf` set to its ID, within 8 minutes. A refused retry doesn't settle the original send, which can still be retried within its window until a retry is admitted.

See [Design](docs/design.md#receipts-and-idempotency).

## Security and recovery

- Setup asks before every change. Cancel, Esc, or an unanswered dialog writes nothing, downloads nothing, and starts nothing. There's no unattended bypass.
- Apply installs the pinned [Pi Gateway v0.4.3](https://github.com/mich-murphy/pi-extensions/releases/tag/pi-gateway-v0.4.3). On macOS arm64, Linux arm64, or Linux x64, it builds the pinned Nix source if Nix works. Otherwise it downloads the native archive and checks it against the pinned manifest. Other targets, including Intel macOS, report `Blocked`.
- The macOS binary is ad hoc signed, not notarised. Gatekeeper or device policy can block it, and setup never clears quarantine.
- Each connection sends the SHA-256 of the reviewed configuration. The gateway admits it only if that matches the configuration it loaded.
- A restart to apply new settings sends one restart request. An uncertain restart is never replayed and reports `activation pending`. To retry, choose Setup › **Activate saved configuration** › **Restart and activate**.
- New remote permissions apply to this Pi only after review. Other open sessions keep their earlier grants.
- If a setup-owned gateway executable disappears or changes, Setup offers **installation repair**. It never runs the broken file.
- Each gateway start writes `startup-*.log` in the `pi-peers` folder. The launcher keeps the newest 20 and deletes others older than 14 days. It also removes unused `install-*` folders older than an hour.
- When several sessions start at once, extra gateways log `another gateway already runs for this socket` and exit. That's expected.

### Run the gateway by hand

If Apply reports `Blocked`, do the following:

1. In a trusted checkout, run `cd packages/pi-peers/gateway && cargo build --locked --release`. `nix develop` provides the toolchain.
2. Write a gateway configuration with the Pi fields, without `label`. See the [gateway reference](gateway/README.md#configuration).
3. Run `pi-gateway --config /absolute/path/to/gateway.json`.
4. Write `pi-peers.json` and run `/peers reconnect`.

## More

- [Connect two machines](docs/remote-setup.md)
- [Gateway reference](gateway/README.md)
- [Design](docs/design.md)
