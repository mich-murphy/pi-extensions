import { Option, Schema } from "effect";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { FetchImplementation } from "jose";
import type { Identity } from "./accounts.ts";

const ISSUER = "https://token.actions.githubusercontent.com";
const NumericId = Schema.String.check(Schema.isPattern(/^\d{1,20}$/u));

export const Workflows = Schema.Array(
  Schema.Struct({
    name: Schema.String.check(Schema.isPattern(/^(?=.*\S)[^\p{Cc}]{1,100}$/u)),
    repositoryId: NumericId,
    ownerId: NumericId,
    workflow: Schema.String.check(
      Schema.isPattern(
        /^[\w.-]+\/[\w.-]+\/\.github\/workflows\/[\w.-]+\.ya?ml@refs\/heads\/[\w./-]{1,200}$/u,
      ),
    ),
    events: Schema.Array(Schema.Literals(["push", "schedule", "workflow_dispatch"])).check(
      Schema.isMinLength(1),
    ),
  }),
);

const decodeClaims = Schema.decodeUnknownOption(
  Schema.Struct({
    jti: Schema.String.check(Schema.isMinLength(1)),
    repository_id: Schema.String,
    repository_owner_id: Schema.String,
    workflow_ref: Schema.String,
    ref: Schema.String,
    ref_protected: Schema.Literals(["true", true]),
    event_name: Schema.String,
  }),
);

export type WorkflowOptions = {
  readonly audience: string;
  readonly workflows: typeof Workflows.Type;
  readonly fetch?: FetchImplementation;
};

export type WorkflowProvider = ReturnType<typeof openWorkflows>;

export function openWorkflows({ audience, fetch, workflows }: WorkflowOptions) {
  const keys = createRemoteJWKSet(
    new URL(`${ISSUER}/.well-known/jwks`),
    fetch === undefined ? {} : { [customFetch]: fetch },
  );

  return {
    identify: async (
      token: string,
    ): Promise<{ readonly identity: Identity; readonly tokenId: string } | undefined> => {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ["RS256"],
        audience,
        issuer: ISSUER,
        maxTokenAge: "10m",
        requiredClaims: ["exp", "jti"],
      });
      const claims = Option.getOrUndefined(decodeClaims(payload));
      const found = workflows.find(
        ({ events, ownerId, repositoryId, workflow }) =>
          claims?.repository_id === repositoryId &&
          claims.repository_owner_id === ownerId &&
          claims.workflow_ref === workflow &&
          workflow.endsWith(`@${claims.ref}`) &&
          events.some((event) => event === claims.event_name),
      );

      return claims === undefined || found === undefined
        ? undefined
        : {
            tokenId: claims.jti,
            identity: {
              id: `github:${found.repositoryId}:${found.workflow}`,
              name: found.name,
              role: "member",
            },
          };
    },
  };
}
