<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../../docs/images/pi-gateway-header-narrow.svg">
  <img src="../../../docs/images/pi-gateway-header.svg" alt="pi-gateway">
</picture>
</h1>

`pi-gateway` routes messages between the Pi sessions on a computer, and can link to a gateway on one other computer.

Guided setup installs and runs the gateway for you. To use it, see [`pi-peers`](../README.md#get-started). This page is for running the gateway by hand.

## How it works

Pi sessions connect to the gateway through a local socket. For another computer, the gateway uses Tailscale to connect and to check identity and permissions. If the remote link fails, local messages still work.

The gateway doesn't store messages or install a service.

## Get started

Before you begin, install the Rust toolchain, or run `nix develop` from the root of the repository.

1. From the root of the repository, build the gateway:

   ```sh
   cd packages/pi-peers/gateway
   cargo build --locked --release
   ```

2. Create a directory for the socket that only you can use, with mode `0700`.
3. Write a [configuration file](#configuration).
4. Start the gateway. Replace `CONFIG_PATH` with the absolute path to the configuration file:

   ```sh
   ./target/release/pi-gateway --config "CONFIG_PATH"
   ```

The gateway prints one line that contains `ready`, and runs until you stop it. Next, [connect Pi to the gateway](../docs/setup.md#connect-pi-to-a-manual-gateway).

## Configuration

The configuration is strict JSON, up to 32 KiB. The gateway rejects unknown fields and duplicate keys. To apply a change, restart the gateway. The following table lists the fields:

| Field | Value |
| --- | --- |
| `machineId` | The computer's name. It must match `^[a-z][a-z0-9-]{0,31}$`. |
| `socketPath` | An absolute path that ends in a filename, up to 100 bytes. See [Socket directory](../docs/gateway-reference.md#socket-directory). |
| `scopeIds` | 1 to 64 unique names that match `^[A-Za-z0-9_-]{1,64}$`. |
| `policies` | Up to 64 local grants, with at most one for each scope. Each has the local `machineId`, a `scopeId` from `scopeIds`, and `permissions`. |
| `policies[].permissions` | `discover`, `push`, or both, without duplicates. [Older values](../docs/gateway-reference.md#older-policy-values) grant nothing. |
| `remote` | Optional. The [link to another computer](../docs/gateway-reference.md#remote-settings). |

## Check a configuration

To check the configuration and Tailscale identity without starting a gateway, run the following command:

```sh
./target/release/pi-gateway --diagnose "CONFIG_PATH"
```

This doesn't check the socket, or show whether a gateway or link is running.

## Troubleshoot

If the gateway doesn't start, it prints a reason after `pi-gateway:`. To find out what to do, see [Error messages](../docs/gateway-reference.md#error-messages).

## Learn more

- [Command line, identity, limits, and protocol](../docs/gateway-reference.md)
- [Connect two computers](../docs/remote-setup.md)
- [Publish a gateway release](../docs/distribution.md), for maintainers

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../../LICENSE). The font in the images uses the [SIL Open Font License](../../../docs/images/LICENSE-Monaspace.txt).
