# Publish from GitHub Actions

An approved GitHub workflow can publish without a person confirming. It doesn't need a stored secret.

## Approve a workflow

Add the workflow to `workflows` in the service's [settings](hosting.md#settings), and deploy the change:

```json
{
  "name": "Docs build",
  "repositoryId": "123456",
  "ownerId": "7890",
  "workflow": "acme/docs/.github/workflows/publish.yml@refs/heads/main",
  "events": ["push"]
}
```

The branch must be protected. `events` accepts `push`, `schedule`, and `workflow_dispatch`.

To find the two IDs, run this command. Replace `acme/docs` with your repository:

```sh
gh api repos/acme/docs --jq '.id, .owner.id'
```

## Publish

1. Give the job the `id-token: write` permission.
2. Make Gitleaks available in the job.
3. Check out a reviewed commit of this repository inside the job, and run `npm ci --ignore-scripts` in it.
4. From the root of your own checkout, run the command. Replace `PI_EXTENSIONS` with the path from step 3:

   ```sh
   node PI_EXTENSIONS/packages/pi-artifacts/ci.ts https://artifacts.acme.example site --title "Docs"
   ```

The command prints the link. The following table lists the options:

| Option | Effect |
| --- | --- |
| `--id ID` | Adds a version to an existing artifact. You can't combine it with the title, visibility, or lifetime. |
| `--replace-all` | With `--id`, removes the artifact's files that aren't in this publish. Use it for a site whose file names change with each build. |
| `--title TEXT` | Sets the title of a new artifact. |
| `--visibility private` or `--visibility organization` | Sets who can see a new artifact. |
| `--lifetime-days DAYS` | Sets how long a new artifact lasts, from 1 to 365 days. |
| `--notes TEXT` | Describes the version. |

If Gitleaks finds a possible secret, the command publishes nothing.

## What a workflow can do

A workflow's access lasts 15 minutes, and only lets it publish. It owns the artifacts that it creates. It can add versions to those, and to artifacts that everyone in the company can see.

An admin can remove a workflow's access on the service's **Admin** page. Its artifacts then move to that admin.
