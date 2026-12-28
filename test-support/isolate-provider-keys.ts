const PROVIDER_CREDENTIAL =
  /_(?:API_KEY|TOKEN)$|^(?:ANTHROPIC|AWS|AZURE|CLOUDFLARE|GOOGLE|GCLOUD)_/u;

for (const name of Object.keys(process.env)) {
  if (PROVIDER_CREDENTIAL.test(name)) {
    Reflect.deleteProperty(process.env, name);
  }
}
