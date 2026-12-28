import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { Schema } from "effect";
import { openAccounts } from "./accounts.ts";
import { openBlobs } from "./blobs.ts";
import { openStore } from "./store.ts";
import { openTable } from "./table.ts";
import { Workflows } from "./workflows.ts";

const Name = Schema.String.check(Schema.isMinLength(1));
const Emails = Schema.Array(Schema.String.check(Schema.isPattern(/^[^\sA-Z@]+@[^\sA-Z@]+$/u)));
const Settings = Schema.Struct({
  appOrigin: Schema.String.check(Schema.isPattern(/^https:\/\/[a-z\d.-]+$/u)),
  contentUrl: Schema.String.check(
    Schema.isPattern(/^https:\/\/(?:\*(?:\.[a-z\d-]+){2,}|[a-z\d.-]+\/[\w-]+)$/u),
  ),
  table: Name,
  bucket: Name,
  storageLimit: Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  ),
  clientId: Name,
  clientSecretId: Name,
  workflows: Schema.optionalKey(Workflows),
  directory: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("entra"), tenant: Name }),
    Schema.Struct({
      kind: Schema.Literal("google"),
      domain: Name,
      admins: Emails,
      members: Emails,
    }),
  ]),
});
const decodeSettings = Schema.decodeUnknownSync(Schema.fromJsonString(Settings));

export const CLIENT_OPTIONS = {
  requestHandler: { connectionTimeout: 1000, requestTimeout: 5000, throwOnRequestTimeout: true },
};

export function taskFile(name: string): string {
  return join(process.env.LAMBDA_TASK_ROOT ?? "", name);
}

function now(): number {
  return Date.now();
}

export function openServices() {
  const settings = decodeSettings(readFileSync(taskFile("settings.json"), "utf8"));
  const table = openTable(new DynamoDBClient(CLIENT_OPTIONS), settings.table);
  const blobs = openBlobs(new S3Client(CLIENT_OPTIONS), settings.bucket);

  return {
    settings,
    now,
    table,
    blobs,
    accounts: openAccounts({ table, now }),
    store: openStore({ table, blobs, now, storageLimit: settings.storageLimit }),
    report: (event: string): void => {
      process.stdout.write(`${JSON.stringify({ event })}\n`);
    },
  };
}
