# Connect two computers

This page explains how to link two computers over [Tailscale](https://tailscale.com), and how grants control what each one can do. Sessions on one computer don't need a link.

One gateway, the listener, waits on its tailnet IP address. The other gateway, the connector, connects to it. The gateways use plain TCP inside the tailnet, where WireGuard encrypts the traffic. Each gateway asks Tailscale for the other computer's name and permissions.

## Link with guided setup

**Warning:** Messages from the other computer are untrusted, and can wake a model, which can cost money. Linking also gives the current session a new identity, which discards its unread messages.

Before you begin, do the following on both computers:

- Install Tailscale, and sign in to the same tailnet.
- [Set up peers](../README.md#get-started). For **Machine**, use the first label of the computer's own MagicDNS name. For **Scope**, use the same dedicated scope on both computers, such as `work`. You can't change the scope in setup while a link exists.

First, set up the listener:

1. Run `/peers`, and select **Setup** > **Link a remote computer**.
2. Set **Connection** to **Listen on this computer**. The default port is 7443.
3. Optional: In **Other computer**, enter the MagicDNS name or tailnet IP address of the connector. Setup then names it in the grant. To remove a saved name, select **Clear other computer**.
4. Select **Link** to review the changes, then select **Link** on the last review page. Setup shows a grant that lets the connector connect, and find and message sessions on the listener.
5. [Check the names in the grant](#check-the-names-in-a-grant), and add it to your tailnet policy.

Next, set up the connector:

1. Open the same form, and set **Connection** to **Connect to another computer**.
2. In **Other computer** and **Port**, enter the address and port of the listener.
3. Select **Link**, review the changes, then select **Link** on the last review page. Setup shows a grant for the other direction.
4. Choose what the listener can do on the connector. Before you add a grant, [check its names](#check-the-names-in-a-grant) again.
   - **Find sessions and start conversations:** add the grant that setup shows.
   - **Answer messages, but not start conversations:** add [this grant](#example-let-the-listener-answer) instead. To stop the listener from finding sessions too, leave out `discover`.
   - **Nothing:** don't add a grant. The listener then can't answer messages from the connector.

To check the link, run `/peers doctor` on both computers. On the connector, the output shows only what the listener can do there.

### Check the names in a grant

Tailscale reads a bare name in `src` or `dst` as an alias from the `hosts` section of your policy, not as a MagicDNS name. Before you add a grant, make sure that each name is an alias for the right computer. Otherwise, define the alias, or use the computer's tailnet IP address. If the grant contains `<other computer>`, replace it in the same way.

For the types of names that you can use, see the [Tailscale grants syntax](https://tailscale.com/docs/reference/syntax/grants).

## Remove a link

To revoke access, remove every grant that allows it from your tailnet policy. A removed grant stops working at the next successful identity check after Tailscale distributes the policy. Checks run about every 15 seconds by default.

To remove the connection, do the following on each computer:

1. Select **Setup** > **Remove the remote link**.
2. Review the details, then select **Remove link**. This discards the current session's unread messages, and doesn't change your tailnet policy.

## Grants

Grants in your tailnet policy use the app capability `github.com/mich-murphy/cap/pi-peers`. A grant from X to Y controls what X's sessions can do to Y's sessions, and Y's gateway enforces it. Each direction needs its own grant.

The following table lists the actions:

| Action | What it allows |
| --- | --- |
| `discover` | See the labels and scopes of sessions. |
| `push` | Send requests, updates, and replies. This includes `reply`. |
| `reply` | Answer a message that it received, with up to 8 updates and then one reply. By default, the time to answer ends 2 hours after the original send. See [Reply windows](gateway-reference.md#reply-windows). |

Use a dedicated scope. Avoid granting `local`, because guided setup uses it for every session by default.

In the following examples, `laptop` is an alias for the connector, and computers with the tag `tag:dev` are listeners. Tailscale combines grants, so also check the rest of your policy for broader access.

### Example: let the connector start conversations

The following grant lets `laptop` connect to every computer with the tag `tag:dev`, and find and message its sessions in the `work` scope:

```json
{
  "src": ["laptop"],
  "dst": ["tag:dev"],
  "ip": ["tcp:7443"],
  "app": { "github.com/mich-murphy/cap/pi-peers": [{ "scopes": ["work"], "allow": ["discover", "push"] }] }
}
```

### Example: let the listener answer

The following grant lets computers with the tag `tag:dev` find sessions on `laptop` and answer their messages, but not start a conversation. It has no `ip` field, so it doesn't let them open a connection. If you don't want to share session labels, leave out `discover`:

```json
{
  "src": ["tag:dev"],
  "dst": ["laptop"],
  "app": { "github.com/mich-murphy/cap/pi-peers": [{ "scopes": ["work"], "allow": ["discover", "reply"] }] }
}
```

### Rules for grants

- The link needs TCP access from the connector to the listener, and at least one action for the connector on the listener. A grant in the other direction is optional.
- Each entry grants its actions only in its own scopes. For example, `push` in `work` and `discover` in `review` don't add up to `push` in `review`.
- Actions are case-sensitive.
- The gateway ignores unknown actions, invalid scopes, and malformed entries. `"*"` grants nothing.
- All the matching grants together can have up to 64 entries and 16 KiB of JSON, with up to 64 scopes in each entry. Above a limit, they grant nothing, and the gateway refuses or closes the link.

## Limitations

- Tests in a tailnet policy can't check app capabilities. Review grants by hand, or lint them in the CI of your policy repository.
- Tailscale's userspace networking isn't supported.
- Capabilities belong to a computer's IP address, so every user on the computer shares them.
- `discover` shares the session label. The label can include the name of the worktree or working directory, the session name, the configured label, the handle of a parent session, and optionally the Git branch.
- Whoever controls the tailnet's coordination server or policy controls identity and permissions. Tailnet Lock doesn't sign the policy.

## Set up by hand

Before you begin, do the following on each computer:

- Install Tailscale, and sign in to the same tailnet.
- Build the gateway, and create the socket directory. To do this, follow only the first two steps of the [gateway README](../gateway/README.md#get-started).

 Run the gateway commands from `packages/pi-peers/gateway`.

1. On the listener, write a [gateway configuration](../gateway/README.md#configuration) such as the following. Set `machineId` to the first label of the computer's MagicDNS name, and `address` to its tailnet IP address and port:

   ```json
   {
     "machineId": "alpha",
     "socketPath": "/home/me/pi-peers/run/alpha.sock",
     "scopeIds": ["work"],
     "policies": [{ "machineId": "alpha", "scopeId": "work", "permissions": ["discover", "push"] }],
     "remote": { "endpoint": { "mode": "listen", "address": "100.64.0.1:7443" } }
   }
   ```

2. On the connector, write the same configuration with these changes. Set both `machineId` fields to the connector's own name, and `socketPath` to its own socket. Set `mode` to `connect`, and keep the listener's `address`. The `policies` field covers only the local computer.
3. In your tailnet policy, add a [grant](#grants) from the connector to the listener. Add one in the other direction only if you want it.
4. On each computer, check the configuration. Replace `CONFIG_PATH` with its absolute path:

   ```sh
   ./target/release/pi-gateway --diagnose "CONFIG_PATH"
   ```

   If the identity checks pass, the output includes `"state":"configured"` and `"trust":"tailscale"`. Otherwise, see [Results of `--diagnose`](gateway-reference.md#results-of---diagnose). This command doesn't test the socket, the port, or the connection.

5. On each computer, start the gateway:

   ```sh
   ./target/release/pi-gateway --config "CONFIG_PATH"
   ```

6. On each computer, [connect Pi to the gateway](setup.md#connect-pi-to-a-manual-gateway). In `scopeIds`, include the scope from your grants. Leave out `remote`, because Pi rejects it.
7. To check the link, run `/peers status` on both computers.

## Upgrade from certificates or keys

Gateway 0.4.0 replaced certificates, revocation lists, and pinned keys with Tailscale identity. A gateway with the older fields doesn't start. If those fields are the only problem, `--diagnose` reports `"state":"retired-certificates"`.

If you see `This link uses retired certificates or keys. Link again over Tailscale.`, do the following:

1. [Link the computers again](#link-with-guided-setup).
2. Optional: After the new link works, delete the retired `pair-*` directories that setup names. Keep `pairing.json`, because setup still checks it.
