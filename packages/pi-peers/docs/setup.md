# Manage or turn off peers

This page explains what guided setup changes, how to manage or turn off peers, and how to recover from problems. To set up peers for the first time, see [Get started](../README.md#get-started).

## Use the setup menu

Run `/peers setup` in Pi's terminal UI. Choose a setting to edit it. The input dialog shows its current value in the title. Leave the input blank to keep that value, or press <kbd>Esc</kbd> to cancel the edit. Press <kbd>Esc</kbd> in a selection dialog to go back or close it.

In a new setup, both permissions are on. `discover` lets other sessions find this one, and `push` lets them send it messages that can wake a model and incur provider costs. In **Permissions**, select a permission to toggle it.

If the form shows **Socket**, enter an absolute path of up to 100 bytes, outside temporary directories such as `/tmp`.

After you apply, the result starts with one of the following symbols:

- `✓`: setup is done.
- `!`: the settings are saved but not active.
- `✗`: setup failed.

When you open **Peers** again, the **Setup** row shows the state:

| State | What you can do |
| --- | --- |
| **Manage** | Change your settings, or use the [actions for a saved setup](#manage-a-saved-setup). |
| **Repair needed** | Open **Setup**, review the proposed repair, and select **Repair**. |
| **Update available** | Open **Setup** > **Update gateway**. Review the proposed update, and select **Update**. |
| **Interrupted** | A setup, change, or reset stopped partway. [Turn off peers](#turn-off-peers), and then set up again. |
| **Blocked** | Follow the instructions in **Setup**. |

Setup never repairs or updates the gateway by itself.

### Manage a saved setup

**Warning:** If you change settings, activate saved settings that differ from the current ones, or add or remove a remote link, this session gets a new identity and loses its unread messages. Read them first.

The following table lists the actions in **Setup**:

| Action | Effect |
| --- | --- |
| **Keep and reconnect** | Reconnects with the current settings. |
| **Activate saved configuration** | Connects with the saved settings. If necessary, setup asks the gateway to restart. |
| **Link a remote computer** | [Links another computer](remote-setup.md) over Tailscale. |
| **Remove the remote link** | [Removes the link](remote-setup.md#remove-a-link). |

Other open sessions keep their earlier settings until they restart. If they share the gateway, a gateway restart disconnects them. If one can't reconnect, read its unread messages, and then restart Pi there.

## What setup changes

In a new setup, nothing is saved, downloaded, or started until you select **Apply** on the last review page. **Back** is the default on every approval page. After you approve the work, progress appears in the footer. You can't run setup unattended.

Setup can reuse a gateway that it has already verified. Otherwise, it installs the pinned [Pi Gateway v0.4.9](https://github.com/mich-murphy/pi-extensions/releases/tag/pi-gateway-v0.4.9) on macOS arm64, Linux arm64, or Linux x64, as follows:

- If Nix is available, setup builds the pinned source.
- If Nix isn't available or the build fails, setup can download the release archive and check it against the pinned manifest.
- If the installation directory is unsafe, setup stops.

Each native download uses a fresh private directory. Setup records the verified executable and its digest for later reuse; it doesn't reuse downloads that setup never recorded.

On other platforms, including Intel macOS, **Apply** is blocked unless a verified gateway is already installed. To continue without one, [run the gateway by hand](#run-the-gateway-by-hand).

The macOS binary is ad hoc signed and isn't notarized, so Gatekeeper or a device policy can block it. Setup doesn't clear the quarantine flag.

When Pi connects to a gateway that setup manages, it sends the SHA-256 digest of the configuration that it expects. The gateway accepts the session only if it loaded exactly that configuration.

## Turn off peers

Before you turn off peers, read any messages that you need. This session loses its unread messages.

1. Run `/peers reset`.
2. Select **Turn off peers**.

This session disconnects, and new sessions that use this Pi agent directory don't connect. Other open sessions stay connected until they close. A gateway that setup manages exits after the last one closes. A gateway that you started by hand keeps running.

Reset saves a copy of your settings, and keeps the keys and the gateway executable. The result can also report a problem:

- **Nothing was turned off:** follow the instructions in the result. This happens, for example, if you edited a file by hand.
- **Peers is off, but cleanup didn't finish:** run `/peers reset` again.

Reset works only with guided setup. If you configured peers by hand, move `pi-peers.json` and, if it exists, `session-communication.json` out of your Pi agent directory. Then restart Pi.

## Troubleshoot

To find out what's wrong, run `/peers doctor`. The following table lists common problems:

| Problem | What to do |
| --- | --- |
| Settings are saved but not active | Read any messages that you need, because activating can discard them. Then select **Setup** > **Activate saved configuration** > **Activate**. |
| Activation is still pending, and the running gateway has a different or unknown name | [Replace the running gateway](#replace-the-running-gateway). |
| The gateway executable is missing or changed | Open **Setup**, review the proposed repair, and select **Repair**. Setup doesn't run the broken file, and keeps your settings and keys. |
| The gateway doesn't start | Read [the startup logs](#read-the-startup-logs). |

### Replace the running gateway

Setup sends at most one restart request for each action, and only if the running gateway's name matches the saved name. If the result is uncertain, setup doesn't send the request again. Run `/peers status` before you try another change.

Before you continue, read any messages that you need. Activating can discard this session's unread messages, and closing a session always does.

If the new gateway is already running, select **Activate saved configuration** > **Activate**. Otherwise, replace the gateway yourself:

1. If you started the gateway by hand, stop it in its terminal.
2. Close every Pi session that uses the socket, including this one.
3. Reopen Pi.

### Read the startup logs

Each time that Pi starts a gateway, it saves the output to a `startup-*.log` file in the `pi-peers/` state directory. Older setups use `comms/`.

Before Pi starts a gateway, it removes the following:

- Logs older than 14 days, except the newest. It keeps up to 20 logs.
- Old `install-*` and `repair-install-*` directories that no setup record uses and that are at least an hour old. If a setup, reset, or repair is unfinished, Pi keeps them.

## Run the gateway by hand

Run the gateway by hand if setup has no verified gateway for your platform. If setup reports that saved files changed or can't be read, run `/peers doctor` instead. Don't overwrite files that guided setup manages.

1. [Build, configure, and start the gateway](../gateway/README.md#get-started).
2. [Connect Pi to it](#connect-pi-to-a-manual-gateway).

### Connect Pi to a manual gateway

1. In your Pi agent directory, write [`pi-peers.json`](reference.md#configuration). Set the following fields:
   - **`machineId` and `socketPath`:** use the same values as in the gateway configuration.
   - **`scopeIds`:** use one or more scopes from the gateway configuration.
   - **`label` and `policies`:** set the label and permissions for your sessions.
2. Start a new Pi session, or run `/reload` in an open one. If the open session already uses peers, reloading discards its unread messages.
3. To check the connection, run `/peers status`.
