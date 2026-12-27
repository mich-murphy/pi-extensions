import { createHash, randomUUID } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import type { JWTPayload } from "jose";
import type { CustomFetch } from "openid-client";

export const CLIENT_ID = "artifacts-client";
export const CLIENT_SECRET = "artifacts-secret";

function formIn(body: Parameters<CustomFetch>[1]["body"]): URLSearchParams {
  return typeof body === "object" && body !== null && "get" in body ? body : new URLSearchParams();
}

export async function startProvider(issuer: string) {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const other = await generateKeyPair("RS256");
  const key = { ...(await exportJWK(publicKey)), kid: "one", alg: "RS256", use: "sig" };
  const codes = new Map<string, { claims: JWTPayload; challenge: string; redirect: string }>();
  let signingKey = privateKey;

  const redeem = async (form: URLSearchParams): Promise<Response> => {
    const code = form.get("code") ?? "";
    const grant = codes.get(code);
    codes.delete(code);
    const challenge = createHash("sha256")
      .update(form.get("code_verifier") ?? "")
      .digest("base64url");

    if (
      grant?.challenge !== challenge ||
      form.get("client_secret") !== CLIENT_SECRET ||
      form.get("redirect_uri") !== grant.redirect
    ) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    const token = await new SignJWT(grant.claims)
      .setProtectedHeader({ alg: "RS256", kid: "one" })
      .setIssuer(issuer)
      .setAudience(CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(signingKey);

    return Response.json({ access_token: "unused", token_type: "Bearer", id_token: token });
  };

  const answer: CustomFetch = async (url, options) => {
    if (url.endsWith("/.well-known/openid-configuration")) {
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/keys`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
      });
    }

    return url.endsWith("/keys") ? Response.json({ keys: [key] }) : redeem(formIn(options.body));
  };

  return {
    fetch: answer,

    signWithWrongKey: (): void => {
      signingKey = other.privateKey;
    },

    approve: (authorizationUrl: string, claims: JWTPayload): string => {
      const { searchParams } = new URL(authorizationUrl);
      const code = randomUUID();
      const callback = new URL(searchParams.get("redirect_uri") ?? "");
      codes.set(code, {
        claims: { sub: "subject", nonce: searchParams.get("nonce"), ...claims },
        challenge: searchParams.get("code_challenge") ?? "",
        redirect: callback.href,
      });
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", searchParams.get("state") ?? "");

      return callback.href;
    },
  };
}
