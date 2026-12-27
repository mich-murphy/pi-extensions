import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { handle } from "@hono/aws-lambda";
import { createApp } from "../app.ts";
import { openProvider } from "../provider.ts";
import { CLIENT_OPTIONS, openServices } from "../services.ts";
import { openWorkflows } from "../workflows.ts";

const { accounts, report, settings, store } = openServices();
const secrets = new SecretsManagerClient(CLIENT_OPTIONS);

async function readClientSecret(): Promise<string> {
  const { SecretString } = await secrets.send(
    new GetSecretValueCommand({ SecretId: settings.clientSecretId }),
  );

  if (SecretString === undefined) {
    throw new Error("The sign-in secret has no text value.");
  }

  return SecretString;
}

export const handler = handle(
  createApp({
    origin: settings.appOrigin,
    contentUrl: settings.contentUrl,
    accounts,
    store,
    report,
    workflows: openWorkflows({
      audience: settings.appOrigin,
      workflows: settings.workflows ?? [],
    }),
    provider: openProvider({
      directory: settings.directory,
      clientId: settings.clientId,
      readClientSecret,
      callback: `${settings.appOrigin}/auth/callback`,
    }),
  }),
);
