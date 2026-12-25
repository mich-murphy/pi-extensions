# Measure search self-hits

A self-hit is a direct `search_history` call that finds its own entry. This page explains how to measure self-hits for each combination of Pi version and `pi-search` source.

## Get the results

Before you begin, [set up the ledger commands](ledger.md#run-a-ledger-command). Then run the following command:

```sh
node --experimental-strip-types packages/pi-feedback/cli.ts outcomes
```

When you read the output, keep the following in mind:

- A match on an older search isn't a self-hit.
- The number of opportunities includes unknown results. If any result is unknown, the rate is `null`.
- If a combination is missing, the ledger has no data for it. It doesn't mean that there were no self-hits.
- Self-hits don't measure relevance.

The output omits queries, excerpts, session IDs, and timestamps. The ledger keeps the timestamps.

## Identify a source version

To get the fingerprint of a source version, export its tree from a repository that you trust. Then run the following command. Replace `EXPORT_DIR` with the absolute path to the exported tree:

```sh
node --experimental-strip-types packages/pi-feedback/cli.ts outcomes \
  --fingerprint EXPORT_DIR/packages/pi-search/index.ts
```

A matching fingerprint identifies the files in the sample. It doesn't identify the whole installation, or what Pi has loaded.
