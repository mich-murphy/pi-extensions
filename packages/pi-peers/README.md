<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-peers-header-narrow.svg">
  <img src="../../docs/images/pi-peers-header.svg" alt="pi-peers">
</picture>
</h1>

`pi-peers` sends messages between live Pi sessions, on one computer or across two computers.

## How it works

Sessions on a computer share a gateway.

The following diagram shows a message that arrives on another computer:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/peers-message-narrow.svg">
  <img src="../../docs/images/peers-message.svg" alt="The sender passes a message to its gateway, which sends it over Tailscale to the receiver's gateway. That gateway checks the grant and passes the message to the receiver's inbox. An admitted receipt returns to the sender. Later, the receiver calls peers_take to read the message.">
</picture>

**Figure 1.** The receipt means that the message is in the inbox, not that anyone has read it.

## Get started

**Warning:** Treat messages from peers as untrusted content. A message can wake a model, which can cost money. By default, all sessions that use peers under your OS account can message each other, even across projects.

1. [Install the Pi extensions](../../README.md#get-started).
2. In Pi's terminal UI, run `/peers setup`.
3. If you see **Socket**, [enter a socket path](docs/setup.md#use-the-setup-menu).
4. Select **Apply** to review the plan. Use **Next page** if the review spans multiple pages, or press <kbd>Esc</kbd> to go back.
5. Select **Apply** on the last page to approve the work. Follow the `Next:` step in the result.

If **Apply** is blocked because your platform has no verified gateway, [run the gateway by hand](docs/setup.md#run-the-gateway-by-hand).

## Send a message

1. After setup connects, open a second Pi session.
2. In the first session, ask the model to call `peers_list`, and then send the second session a request with `peers_send`.
3. If the second session doesn't read it, ask its model to call `peers_take`.

## Check whether a message arrived

The following diagram shows what to do for each outcome of a send:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/peers-outcome-narrow.svg">
  <img src="../../docs/images/peers-outcome.svg" alt="A send reports one of three outcomes. If it is admitted, the message is in the inbox, so there is nothing to resend. If it is unknown, the message might have arrived, so ask the recipient. If it is not_admitted, the message is not in the inbox, so check the reason before you try again.">
</picture>

**Figure 2.** If the outcome is unknown, don't send the message again.

## Link a remote computer

To message sessions on another computer, [connect two computers over Tailscale](docs/remote-setup.md).

## Limitations

- It doesn't share transcripts, transfer files, apply patches, or run tasks in another session.
- Closing a session discards its unread messages.

## Troubleshoot

To check your setup, run `/peers doctor`. If the footer shows **peers ✕ offline**, run `/peers reconnect`. For other problems, see [Troubleshoot setup](docs/setup.md#troubleshoot).

## Learn more

- [Commands, tools, settings, and limits](docs/reference.md)
- [Manage or turn off peers](docs/setup.md)
- [Gateway configuration and operation](gateway/README.md)

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
