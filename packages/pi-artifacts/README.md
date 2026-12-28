<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-artifacts-header-narrow.svg">
  <img src="../../docs/images/pi-artifacts-header.svg" alt="pi-artifacts">
</picture>
</h1>

`pi-artifacts` publishes a file or folder from Pi to your company's own artifacts service, and gives you a link to share with colleagues.

## How it works

The following diagram shows what happens when you ask Pi to publish:

```mermaid
sequenceDiagram
    actor You
    participant Pi
    participant Service as Company service
    You->>Pi: Publish report.md
    Pi->>Pi: Copy the files and check for secrets
    Pi->>You: Show company, audience and files
    You->>Pi: Confirm
    Pi->>Service: Upload the checked copy
    Pi->>You: Link that needs a company sign-in
```

Pi picks the company from the folder that holds the file. Each company runs its own copy of the service, with separate sign-in and storage.

No artifact is public. The service checks who is signed in each time it sends a file.

## Get started

Before you begin, make sure that you have these things:

- The address of your company's artifacts service. To set one up, see [Host the service](docs/hosting.md).
- [Gitleaks](https://github.com/gitleaks/gitleaks) or [Nix](https://nixos.org/), which Pi uses to check for secrets.

1. [Install the Pi extensions](../../README.md#get-started).
2. Create `pi-artifacts.json` in the Pi agent directory, which is `~/.pi/agent` by default:

   ```json
   {
     "version": 2,
     "destinations": [
       {
         "name": "Acme",
         "url": "https://artifacts.acme.example",
         "roots": ["~/acme"]
       }
     ]
   }
   ```

   Under `roots`, list the folders that belong to the company. Pi refuses to publish files from anywhere else, except the current Pi session and Git worktrees of repositories in those folders.
3. Run `/reload`.
4. Run `/artifacts`, and sign in when your browser opens. The sign-in lasts 8 hours.

## Publish a file

Ask Pi to publish it. For example, "Publish report.md as an artifact" or "Publish the site in ./report for everyone in the company".

The following types become readable pages: Markdown, Mermaid, CSV, TSV, JSON, JSON Lines, asciinema recordings, and Pi sessions. HTML runs with its own scripts, styles, and images.

A folder needs an index file, such as `index.html`, `index.md`, or `index.csv`. To share several documents, add an `index.md` that links to them.

Pi leaves out hidden files, links, `node_modules`, and files that Git ignores. The confirmation lists them. If you name an ignored folder yourself, such as `dist`, Pi publishes it and warns you first.

**Warning:** A Pi session includes tool output, which can hold private data. The secret check doesn't find everything, so read a session before you share it.

## Update an artifact

Ask Pi to publish to the same link. The link opens the new version. To open an earlier one, use the version menu above the artifact.

The artifact's other files stay unless you ask Pi to remove them or to replace everything. Before you confirm, Pi lists the files that stay and the files that go.

Pi stores a single document as `index` with its own extension, such as `index.md`, so publishing it again replaces the page.

## Edit a colleague's artifact

Ask Pi to download the artifact, change it, and publish it again. For example, "Download this artifact into ./report, fix the totals, and publish a new version".

Pi saves the original files in a new folder, and later publishes only the files that you changed. If someone publishes a newer version while you work, your changes are added to theirs. If you both changed the same file, yours replaces theirs, and Pi warns you before you confirm.

**Warning:** Downloaded files can contain scripts or text that tries to instruct Pi. Check them before you run anything.

## Choose who can see it

The following table shows what each setting allows:

| Setting | Who can open it | Who can add versions |
| --- | --- | --- |
| Private | The owner and admins | The owner and admins |
| Organization | Everyone in the company | Everyone in the company |

Only the owner can change this setting. The owner and admins can change the title and expiry, or delete the artifact.

## Share an artifact

The bar above an artifact lists its files and versions, and shows who can see it and when it expires. Select **Share** to copy the link. On an earlier version, you can also copy a link to that version. The owner can change who can see the artifact there too.

## Manage artifacts

In Pi's terminal UI, run `/artifacts`. To search, add part of a title or an ID, such as `/artifacts budget`. Select an artifact to open it, copy its link, change who can see it, or delete it.

To see version history and change the expiry, open the service's address in your browser. Admins can also see everyone's private artifacts, set defaults for new artifacts, transfer ownership, see storage use, and remove someone's access. When an admin removes someone, that person's artifacts move to the admin.

## How long artifacts last

New artifacts last 30 days unless an admin changes the default. You can choose from 1 to 365 days for each one. Publishing a new version starts the count again.

You can't restore an artifact after it expires or you delete it.

## Limitations

- One version can have up to 500 files and 50 MB.
- Pages can't load anything from other sites, unless an admin allows specific hosts for that artifact.
- Unless your company's service gives each artifact its own [content address](docs/hosting.md#content-address), artifacts share browser storage. In that case, don't publish pages that keep private data there.
- To sign in, Pi and your browser must be on the same computer.
- Pi can't publish without a person to confirm. For automation, [publish from GitHub Actions](docs/github-actions.md).

## Learn more

- [Host the service](docs/hosting.md)
- [Publish from GitHub Actions](docs/github-actions.md)

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
