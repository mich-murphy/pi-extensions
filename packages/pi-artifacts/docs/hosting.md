# Host the service

The service runs in your own AWS account. Deploy one copy for each company, and don't share a table, bucket, or sign-in registration between copies.

## Build the functions

From a reviewed commit, with no AWS credentials in the environment, run these commands:

```sh
npm ci --ignore-scripts
node packages/pi-artifacts/build.ts OUTPUT
```

Replace `OUTPUT` with a folder that doesn't exist yet. The same commit and dependencies give the same files.

Add `settings.json` to the folder, and then put the folder's contents at the root of one ZIP file. All three functions use that ZIP file.

## AWS resources

The following table lists the functions, which use the `nodejs26.x` runtime:

| Handler | Runs on | Needs |
| --- | --- | --- |
| `app.handler` | A REST API with your own hostname | The table, read, write, and list access to the bucket, and the sign-in secret |
| `content.handler` | A second REST API, on its AWS hostname, with the response transfer mode set to `STREAM` | The table, and read access to the bucket |
| `cleanup.handler` | A daily schedule | The table, and list and delete access to the bucket |

Give each function its own role. Keep the two APIs on separate sites, because published pages run their own scripts.

The DynamoDB table needs these settings:

- String keys named `pk` and `sk`.
- An index named `byKind`, with the string key `kind`, the number key `updatedAt`, and the `KEYS_ONLY` projection.
- Time to live on `deleteAfter`.

The S3 bucket must be private. Pi uploads and downloads through short-lived signed addresses, and browsers never read from it directly.

Cleanup logs an event that starts with `cleanup finished:`. Set an alarm for when that event is missing.

## Settings

`settings.json` holds no secrets:

```json
{
  "appOrigin": "https://artifacts.acme.example",
  "contentUrl": "https://API_ID.execute-api.REGION.amazonaws.com/live",
  "table": "artifacts",
  "bucket": "acme-artifacts",
  "storageLimit": 50000000000,
  "clientId": "CLIENT_ID",
  "clientSecretId": "artifacts/sign-in",
  "directory": { "kind": "entra", "tenant": "TENANT_ID" },
  "workflows": []
}
```

`storageLimit` is in bytes. `clientSecretId` names the Secrets Manager secret whose text value is the client secret. For `workflows`, see [Publish from GitHub Actions](github-actions.md).

## Sign-in with Microsoft Entra

Create a single-tenant web app registration with these settings:

- The redirect address `https://artifacts.acme.example/auth/callback`.
- App roles with the values `Admin` and `Member`, assigned to your groups.
- The optional `acct` claim in the ID token. Without it, the service refuses every sign-in, because it can't tell guests apart.

## Sign-in with Google

Create a web OAuth client with the same redirect address, and use this `directory` instead:

```json
{
  "kind": "google",
  "domain": "acme.example",
  "admins": ["ada@acme.example"],
  "members": ["mo@acme.example"]
}
```

Write the addresses in lowercase. The service refuses anyone who isn't listed.
