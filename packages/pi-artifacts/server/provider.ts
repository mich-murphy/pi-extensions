import { Option, Schema } from "effect";
import {
  ClientSecretPost,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  calculatePKCECodeChallenge,
  customFetch,
  discovery,
  enableNonRepudiationChecks,
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
} from "openid-client";
import type { Configuration, CustomFetch, IDToken } from "openid-client";
import type { Identity, SignIn } from "./accounts.ts";

const NAME_LIMIT = 200;
const TIMEOUT_SECONDS = 10;

export type Directory =
  | { readonly kind: "entra"; readonly tenant: string }
  | {
      readonly kind: "google";
      readonly domain: string;
      readonly admins: ReadonlyArray<string>;
      readonly members: ReadonlyArray<string>;
    };

export type ProviderOptions = {
  readonly directory: Directory;
  readonly clientId: string;
  readonly readClientSecret: () => Promise<string>;
  readonly callback: string;
  readonly fetch?: CustomFetch;
};

export type Provider = ReturnType<typeof openProvider>;

const decodeEntra = Schema.decodeUnknownOption(
  Schema.Struct({
    tid: Schema.String,
    oid: Schema.String,
    name: Schema.optionalKey(Schema.String),
    roles: Schema.Array(Schema.String),
    acct: Schema.Literals([0, "0"]),
  }),
);
const decodeGoogle = Schema.decodeUnknownOption(
  Schema.Struct({
    sub: Schema.String,
    hd: Schema.String,
    email: Schema.String,
    email_verified: Schema.Literal(true),
    name: Schema.optionalKey(Schema.String),
  }),
);

function pickRole(isAdmin: boolean, isMember: boolean): Identity["role"] | undefined {
  if (isAdmin) {
    return "admin";
  }

  return isMember ? "member" : undefined;
}

function identifyEntra(tenant: string, claims: IDToken): Identity | undefined {
  const user = Option.getOrUndefined(decodeEntra(claims));

  if (user?.tid !== tenant) {
    return undefined;
  }

  const { name, oid, roles } = user;
  const role = pickRole(roles.includes("Admin"), roles.includes("Member"));

  return role === undefined
    ? undefined
    : { id: `entra:${tenant}:${oid}`, name: (name ?? oid).slice(0, NAME_LIMIT), role };
}

function identifyGoogle(
  { admins, domain, members }: Extract<Directory, { kind: "google" }>,
  claims: IDToken,
): Identity | undefined {
  const user = Option.getOrUndefined(decodeGoogle(claims));

  if (user?.hd !== domain) {
    return undefined;
  }

  const email = user.email.toLowerCase();
  const role = pickRole(admins.includes(email), members.includes(email));

  return role === undefined
    ? undefined
    : { id: `google:${user.sub}`, name: (user.name ?? email).slice(0, NAME_LIMIT), role };
}

function identify(directory: Directory, claims: IDToken): Identity | undefined {
  return directory.kind === "entra"
    ? identifyEntra(directory.tenant, claims)
    : identifyGoogle(directory, claims);
}

export function openProvider(options: ProviderOptions) {
  const { callback, clientId, directory, readClientSecret } = options;
  const issuer =
    directory.kind === "entra"
      ? `https://login.microsoftonline.com/${directory.tenant}/v2.0`
      : "https://accounts.google.com";
  let ready: Promise<Configuration> | undefined;

  const configure = async (): Promise<Configuration> =>
    discovery(new URL(issuer), clientId, undefined, ClientSecretPost(await readClientSecret()), {
      ...(options.fetch === undefined ? null : { [customFetch]: options.fetch }),
      timeout: TIMEOUT_SECONDS,
      execute: [enableNonRepudiationChecks],
    });

  const connect = async (): Promise<Configuration> => {
    ready ??= configure();

    try {
      return await ready;
    } catch (error) {
      ready = undefined;
      throw error;
    }
  };

  return {
    start: async () => {
      const configuration = await connect();
      const verifier = randomPKCECodeVerifier();
      const state = randomState();
      const nonce = randomNonce();
      const url = buildAuthorizationUrl(configuration, {
        redirect_uri: callback,
        scope: directory.kind === "entra" ? "openid profile" : "openid profile email",
        code_challenge: await calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        state,
        nonce,
        ...(directory.kind === "google" ? { hd: directory.domain } : null),
      });

      return { url: url.href, state, nonce, verifier };
    },

    finish: async (search: string, flow: SignIn): Promise<Identity | undefined> => {
      const current = new URL(callback);
      current.search = search;
      const tokens = await authorizationCodeGrant(await connect(), current, {
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        pkceCodeVerifier: flow.verifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();

      return claims === undefined ? undefined : identify(directory, claims);
    },
  };
}
