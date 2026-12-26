<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-artifacts-header-narrow.svg">
  <img src="../../docs/images/pi-artifacts-header.svg" alt="pi-artifacts">
</picture>
</h1>

`pi-artifacts` publishes a file or folder from Pi, and gives you a link to share.

## How it works

Pi turns Markdown, Mermaid, CSV, JSON, and Pi sessions into pages on your computer, and then uploads them to your own Cloudflare account. A Cloudflare Worker serves them from R2 storage.

Links stop working 30 days after the last publish. R2 then deletes the files, typically within another 24 hours.

## Get started

**Warning:** Anyone with an artifact's link can open it, without signing in. Check for secrets before you publish, especially in a Pi session.

Before you begin, make sure that you have these things:

- A Cloudflare account with [R2 turned on](https://developers.cloudflare.com/r2/get-started/). Cloudflare takes you through a checkout, even for the free tier.
- `npx` or `nix`, which setup uses to run Wrangler, the Cloudflare command-line tool.

1. [Install the Pi extensions](../../README.md#get-started).
2. In Pi's terminal UI, run `/artifacts setup`.
3. If your browser opens, sign in to Cloudflare.
4. Check the plan, and confirm it.

Setup creates an R2 bucket and a Worker, both named `pi-artifacts`. You can run it again at any time. It keeps your links and your token.

## Publish a file

Ask Pi to publish it. For example, "Publish report.md as an artifact" or "Publish the site in ./report".

A folder needs an `index.html` or `index.md` file. Pi leaves out hidden files, symbolic links, and `node_modules`, and tells you which ones.

To update an artifact, ask Pi to publish to the same link. The link then opens the new version. Each earlier version keeps its own link until 30 days after you published it.

## Manage artifacts

The following table lists the commands:

| Command | Effect |
| --- | --- |
| `/artifacts` | Lists your artifacts. Select one to copy its link or delete it. |
| `/artifacts setup` | Sets up Cloudflare, or updates the Worker after you update the extension. |

## Costs

R2 includes 10 GB of storage each month for free, and the Workers Free plan includes 100,000 requests each day. For what happens beyond that, see [R2 pricing](https://developers.cloudflare.com/r2/pricing/) and [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/).

## Use another computer

Copy `pi-artifacts.json` from the Pi agent directory, which is `~/.pi/agent` by default, to the same place on the other computer. The file contains the token that lets Pi publish, so keep it private. Don't run setup there without the file, because that replaces the token.

## Limitations

- One artifact can have up to 500 files and 50 MB.
- Published pages run in a sandbox, so they can't use cookies or local storage.
- Pages with Mermaid diagrams load Mermaid from the jsDelivr network.

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
