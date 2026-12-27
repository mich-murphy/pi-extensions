import { createHash, randomBytes } from "node:crypto";
import { Schema } from "effect";
import { personKey, secretKey } from "./keys.ts";
import { ArtifactError } from "./model.ts";
import type { Principal } from "./model.ts";
import type { Key, Table, Values } from "./table.ts";

const MINUTE_MS = 60_000;
const SIGN_IN_MS = 10 * MINUTE_MS;
const CODE_MS = MINUTE_MS;
const SESSION_MS = 480 * MINUTE_MS;
const IDLE_MS = 60 * MINUTE_MS;
const TOUCH_MS = 5 * MINUTE_MS;
const SECRET_BYTES = 32;
const PAGE = 100;

const Client = Schema.Literals(["browser", "pi"]);
const Access = Schema.Literals(["active", "removed"]);
const SignIn = Schema.Struct({
  state: Schema.String,
  nonce: Schema.String,
  verifier: Schema.String,
  returnTo: Schema.String,
  expiresAt: Schema.Int,
});
const Session = Schema.Struct({
  person: Schema.String,
  client: Client,
  createdAt: Schema.Int,
  seenAt: Schema.Int,
  expiresAt: Schema.Int,
});
const Code = Schema.Struct({
  person: Schema.String,
  challenge: Schema.String,
  expiresAt: Schema.Int,
});
const Person = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  role: Schema.Literals(["admin", "member"]),
  state: Access,
  validAfter: Schema.optionalKey(Schema.Int),
});

const decodeSignIn = Schema.decodeUnknownSync(SignIn);
const decodeSession = Schema.decodeUnknownSync(Session);
const decodeCode = Schema.decodeUnknownSync(Code);
const decodePerson = Schema.decodeUnknownSync(Person);

export type Client = typeof Client.Type;
export type Access = typeof Access.Type;
export type SignIn = typeof SignIn.Type;
export type Person = typeof Person.Type;
export type Identity = Principal & { readonly name: string };
export type Accounts = ReturnType<typeof openAccounts>;

export type AccountsOptions = { readonly table: Table; readonly now: () => number };

export const decodeAccess = Schema.decodeUnknownSync(Schema.Struct({ access: Access }));

function requireAdmin(principal: Principal): void {
  if (principal.role !== "admin") {
    throw new ArtifactError("forbidden", "Only an admin can do this.");
  }
}

function isUsable(session: typeof Session.Type, client: Client, time: number): boolean {
  return session.client === client && (client === "pi" || time < session.seenAt + IDLE_MS);
}

function isAllowed(person: Person, session: typeof Session.Type): boolean {
  return person.state === "active" && session.createdAt > (person.validAfter ?? 0);
}

export function openAccounts({ now, table }: AccountsOptions) {
  const save = async (
    purpose: Parameters<typeof secretKey>[0],
    lifetime: number,
    fields: Values,
  ): Promise<string> => {
    const secret = randomBytes(SECRET_BYTES).toString("base64url");
    const expiresAt = now() + lifetime;
    await table.transact([
      table.create(secretKey(purpose, secret), {
        ...fields,
        expiresAt,
        deleteAfter: Math.ceil(expiresAt / 1000),
      }),
    ]);

    return secret;
  };

  const ifCurrent = <T extends { readonly expiresAt: number }>(item: T | undefined) =>
    item !== undefined && now() < item.expiresAt ? item : undefined;

  const openSession = async (person: string, client: Client): Promise<string> =>
    save("SESSION", SESSION_MS, { person, client, createdAt: now(), seenAt: now() });

  const touch = async (key: Key, { client, seenAt }: typeof Session.Type): Promise<void> => {
    const time = now();

    if (client === "browser" && time >= seenAt + TOUCH_MS) {
      await table.transact([
        table.change(key, { set: { seenAt: time }, when: "attribute_exists(#pk)" }),
      ]);
    }
  };

  return {
    openSession,

    beginSignIn: async (fields: Omit<SignIn, "expiresAt">): Promise<string> =>
      save("SIGNIN", SIGN_IN_MS, fields),

    finishSignIn: async (secret: string): Promise<SignIn | undefined> =>
      ifCurrent(await table.take(secretKey("SIGNIN", secret), decodeSignIn)),

    admit: async ({ id, name, role }: Identity): Promise<boolean> =>
      table.transact([
        table.change(personKey(id), {
          set: { kind: "person", id, name, role, state: "active", updatedAt: now() },
          when: "attribute_not_exists(#pk) OR #state = :active",
          values: { active: "active" },
        }),
      ]),

    closeSession: async (secret: string): Promise<void> => {
      await table.take(secretKey("SESSION", secret), decodeSession);
    },

    authenticate: async (secret: string, client: Client): Promise<Person | undefined> => {
      const key = secretKey("SESSION", secret);
      const session = ifCurrent(await table.read(key, decodeSession));

      if (session === undefined || !isUsable(session, client, now())) {
        return undefined;
      }

      const person = await table.read(personKey(session.person), decodePerson);

      if (person === undefined || !isAllowed(person, session)) {
        return undefined;
      }

      await touch(key, session);

      return person;
    },

    issueCode: async (person: string, challenge: string): Promise<string> =>
      save("CODE", CODE_MS, { person, challenge }),

    redeemCode: async (secret: string, verifier: string): Promise<string | undefined> => {
      const code = ifCurrent(await table.take(secretKey("CODE", secret), decodeCode));
      const challenge = createHash("sha256").update(verifier).digest("base64url");

      return code?.challenge === challenge ? openSession(code.person, "pi") : undefined;
    },

    listPeople: async (principal: Principal, cursor?: string) => {
      requireAdmin(principal);
      const page = await table.readPage("person", PAGE, cursor);

      return {
        cursor: page.cursor,
        people: page.items
          .map((item) => decodePerson(item))
          .map(({ id, name, role, state }) => ({ id, name, role, access: state })),
      };
    },

    setAccess: async (principal: Principal, id: string, access: Access): Promise<void> => {
      requireAdmin(principal);

      if (principal.id === id) {
        throw new ArtifactError("forbidden", "You can't change your own access.");
      }

      const changed = await table.transact([
        table.change(personKey(id), {
          set: { state: access, validAfter: now() },
          when: "attribute_exists(#pk)",
        }),
      ]);

      if (!changed) {
        throw new ArtifactError("not-found", "This person has never signed in.");
      }
    },
  };
}
