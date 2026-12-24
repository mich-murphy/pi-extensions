<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-feedback-header-narrow.svg">
  <img src="../../docs/images/pi-feedback-header.svg" alt="pi-feedback">
</picture>
</h1>

`pi-feedback` records Pi's tool failures and your reports, so that you can find recurring problems and track their fixes.

## How it works

The following diagram shows how a recorded failure can lead to a fix. Each step is labeled with what starts it:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/feedback-life-narrow.svg">
  <img src="../../docs/images/feedback-life.svg" alt="Pi records failures automatically. You run feedback triage to find a fix, merge the fix on GitHub, and then run triage sync to mark the failure resolved.">
</picture>

**Figure 1.** Recording stays on your computer. Triage sends redacted evidence to your model provider.

Pi keeps the records in a local file called the ledger. The extension replaces common credentials with `<secret>`, but it can miss some secrets.

## Get started

1. [Install the Pi extensions](../../README.md#get-started).
2. Start Pi. In a new session, recording is on by default.

## Report a problem

To report a problem, run `/feedback REASON`. Replace `REASON` with a short description, and leave out secrets. This works even when recording is off. If the reason is only `on`, `off`, or `triage`, Pi runs that command instead.

## Turn recording on or off

The following table lists the commands, which apply to the current session:

| Command | Effect |
| --- | --- |
| `/feedback` | Toggles recording. |
| `/feedback on` | Turns recording on. |
| `/feedback off` | Turns recording off, and hides the `harness_feedback` tool from the model. It doesn't erase the ledger or earlier context. |

## Review the ledger

To list the failures and reports that need a decision, [run a ledger command](docs/ledger.md#run-a-ledger-command). Ledger commands don't call a model.

## Fix a problem with a model

**Warning:** Triage runs package installation scripts, sends evidence from your sessions, such as tool arguments and results, to your model provider, and lets the model run shell commands. If it finds a fix that passes the checks, it pushes a branch and opens a pull request without asking you. This works even when recording is off.

To let a model look for a fix, do the following:

1. Read [what triage needs and does](docs/triage.md).
2. In Pi, run `/feedback triage`. Pi must load the extensions from a Git checkout, not from a copy that Nix installed.

## Learn more

- [Review and store the ledger](docs/ledger.md)
- [Triage with a model](docs/triage.md)
- [Measure search self-hits](docs/search-outcomes.md)

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
