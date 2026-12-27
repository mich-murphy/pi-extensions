import { randomUUID } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

export const WORKFLOW = {
  name: "Docs build",
  repositoryId: "42",
  ownerId: "7",
  workflow: "acme/docs/.github/workflows/publish.yml@refs/heads/main",
  events: ["push"],
} as const;

export async function startGitHub() {
  const [real, forged] = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")]);
  const key = { ...(await exportJWK(real.publicKey)), kid: "github", alg: "RS256", use: "sig" };

  return {
    fetch: async (): Promise<Response> => Response.json({ keys: [key] }),

    sign: async (
      audience: string,
      claims: Readonly<Record<string, string | undefined>> = {},
      { ageSeconds = 0, isForged = false } = {},
    ): Promise<string> =>
      new SignJWT({
        jti: randomUUID(),
        repository_id: WORKFLOW.repositoryId,
        repository_owner_id: WORKFLOW.ownerId,
        workflow_ref: WORKFLOW.workflow,
        ref: "refs/heads/main",
        ref_protected: "true",
        event_name: "push",
        ...claims,
      })
        .setProtectedHeader({ alg: "RS256", kid: "github" })
        .setIssuer("https://token.actions.githubusercontent.com")
        .setAudience(audience)
        .setIssuedAt(Math.floor(Date.now() / 1000) - ageSeconds)
        .setExpirationTime("5m")
        .sign(isForged ? forged.privateKey : real.privateKey),
  };
}
