<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-feedback-header-narrow.svg">
  <img src="../../docs/images/pi-feedback-header.svg" alt="pi-feedback">
</picture>
</h1>

`pi-feedback` records Pi's tool failures and your reports, so that you can find recurring problems and track their fixes.

## How it works

Pi keeps the records in a local file called the ledger. The extension replaces common credentials with `<secret>`, but it can miss some secrets.

## Get started

1. [Install the Pi extensions](../../README.md#get-started).
2. Start Pi. In a new session, recording is on by default.

## Report a problem

To report a problem, run `/feedback REASON`. Replace `REASON` with a short description, and leave out secrets. This works even when recording is off. If the reason is only `on` or `off`, Pi runs that command instead.

## Turn recording on or off

The following table lists the commands, which apply to the current session:

| Command | Effect |
| --- | --- |
| `/feedback` | Toggles recording. |
| `/feedback on` | Turns recording on. |
| `/feedback off` | Turns recording off, and hides the `harness_feedback` tool from the model. It doesn't erase the ledger or earlier context. |

## Review the ledger

To list the failures and reports that need a decision, [run a ledger command](docs/ledger.md#run-a-ledger-command). Ledger commands don't call a model.

## Learn more

- [Review and store the ledger](docs/ledger.md)
- [Measure search self-hits](docs/search-outcomes.md)

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
