# Connect two machines

Remote links need [Tailscale](https://tailscale.com). Sessions on one machine work without it.

The two gateways talk plain TCP inside the tailnet, and WireGuard protects the path. One gateway listens on its tailnet IP, and the other connects. Each gateway runs `tailscale whois --json <ip>` to learn the remote's machine name and permissions.

## Grants

Your tailnet policy file grants permissions through the app capability `github.com/mich-murphy/cap/pi-peers`. The destination enforces them. A grant from X to Y says what X's sessions can do to Y's sessions.

- `discover`: see this machine's session labels and scopes.
- `push`: send requests, updates, and replies. Implies `reply`.
- `reply`: lets the remote send one reply and up to 8 updates to a message that a local session sent. The destination's reply window starts at the original send and lasts 2 hours by default. Only the last linked peer's reply windows survive a disconnect. To recover them, the peer must reconnect with the same Tailscale StableID and machine name. A gateway restart at the destination forgets them.

Each entry grants its actions on its scopes only:

```json
[
  { "scopes": ["work"], "allow": ["discover", "push"] },
  { "scopes": ["review"], "allow": ["discover"] }
]
```

Actions are case-sensitive, and unknown actions are ignored. `"*"` grants nothing. A malformed entry is ignored. More than 64 entries, 64 scopes in one entry, or 16 KiB of JSON grants nothing and closes the link.

A trusted laptop that opens the link and can use the dev machines fully:

```json
{
  "src": ["laptop"],
  "dst": ["tag:dev"],
  "ip": ["tcp:7443"],
  "app": { "github.com/mich-murphy/cap/pi-peers": [{ "scopes": ["work"], "allow": ["discover", "push"] }] }
}
```

An untrusted dev machine that can see and answer laptop sessions, but not push or connect:

```json
{
  "src": ["tag:dev"],
  "dst": ["laptop"],
  "app": { "github.com/mich-murphy/cap/pi-peers": [{ "scopes": ["work"], "allow": ["discover", "reply"] }] }
}
```

A grant with only `app` opens no network path. Each direction needs its own grant. The listener refuses a peer with no grant toward it, so a one-way setup needs only the grant toward the listener. Use a dedicated scope, and avoid granting `local`, which every session joins.

## Link with guided setup

On each machine, run `/peers` and choose Setup › **Link a remote computer**. See the [README](../README.md#link-a-remote-computer). The machine name must equal the first label of the node's MagicDNS name. Link checks this. To see the Tailscale state, endpoint, and the peer's grants, run `/peers doctor`.

## Limits

- Policy `tests` can't check app capabilities. Review grants by hand, or lint them in your policy repository's CI.
- The gateway records up to 4,096 local sends to the linked peer, including peers with `push`. Answered entries count towards this limit until their window ends. When the table is full, new sends to that peer fail until entries expire.
- Tailscale userspace networking isn't supported.
- Capabilities belong to a node's IP, so every user on a machine shares them.
- `discover` shares session labels: the configured label, session name, working directory name, and optional Git branch.
- A revoked grant stops working within about 30 seconds, plus Tailscale's policy distribution time.
- Whoever controls the tailnet's coordination server or policy file controls identity and permissions. Tailnet Lock doesn't sign policy.

## Set up by hand

1. Build the gateway:

   ```sh
   cd packages/pi-peers/gateway
   nix develop
   cargo build --locked --release
   ```

2. Write the listener's configuration. Keep the socket path under 100 bytes:

   ```json
   {
     "machineId": "alpha",
     "socketPath": "/home/me/pi-peers/run/alpha.sock",
     "scopeIds": ["work"],
     "policies": [{ "machineId": "alpha", "scopeId": "work", "permissions": ["discover", "push"] }],
     "remote": { "endpoint": { "mode": "listen", "address": "100.64.0.1:7443" } }
   }
   ```

   For the connector, set `machineId` to its own name and `endpoint` to `{ "mode": "connect", "address": "100.64.0.1:7443" }`. Addresses are always IP and port. `policies` cover this machine only.

   To change this gateway's reply window, set `remote.replyWindowSeconds` to an integer from `60` to `86400`. Leave the field unset if the gateway doesn't recognise it.

   To change how often the gateway asks Tailscale again who a linked peer is and what it can do, set `remote.refreshMilliseconds` to an integer from `250` to `3600000`. The default is `15000` (15 seconds). A revocation takes effect within one interval. Lower values are mainly for tests and add `tailscale` command calls. Leave the field unset if the gateway doesn't recognise it.

3. Check the configuration:

   ```sh
   ./target/release/pi-gateway --diagnose /home/me/pi-peers/alpha.json
   ```

   A usable setup reports `"state":"configured"` and `"trust":"tailscale"`. Otherwise fix the reason:

   | Reason | Fix |
   | --- | --- |
   | `tailscale-missing` | Install Tailscale, or set `remote.tailscale` to its absolute path. |
   | `tailscale-not-running` | Start Tailscale and sign in. |
   | `tailscale-error` | Run `tailscale status` and fix what it reports. |
   | `not-tailnet-address` | Listen on this node's tailnet IP, or connect to the peer's. |

4. Start each gateway with `./target/release/pi-gateway --config <path>`.
5. In each `pi-peers.json`, set `socketPath` and `machineId` to match. Reload Pi, then run `/peers status`.

## Upgrade from certificates or keys

Gateway 0.4.0 dropped certificates, CRLs, revocation floors, and pinned keys. A configuration with those fields doesn't start, and `--diagnose` reports `{"state":"retired-certificates"}`. Link again, then delete the old certificate and key files.
