import { createHash, randomBytes } from "node:crypto";
import { Schema } from "effect";
import { handOver } from "./handover.ts";
import { personKey, secretKey } from "./keys.ts";
import { ArtifactError, requireAdmin } from "./model.ts";
import type { Principal } from "./model.ts";
import { readAll } from "./table.ts";
import type { Key, Table, Values, Write } from "./table.ts";

const MINUTE_MS = 60_000;
const SIGN_IN_MS = 10 * MINUTE_MS;
const CODE_MS = MINUTE_MS;
const TICKET_MS = MINUTE_MS;
const SESSION_MS = 480 * MINUTE_MS;
const IDLE_MS = 60 * MINUTE_MS;
const WORKFLOW_MS = 15 * MINUTE_MS;
const TOUCH_MS = 5 * MINUTE_MS;
const SECRET_BYTES = 32;
const PAGE = 100;

const Client = Schema.Literals(["browser", "pi", "workflow"]);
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
  successor: Schema.optionalKey(Schema.String),
});

const Ticket = Schema.Struct({
  view: Schema.String,
  secret: Schema.String,
  entry: Schema.String,
  expiresAt: Schema.Int,
});
const View = Schema.Struct({
  session: Schema.String,
  artifactId: Schema.String,
  version: Schema.Int,
  hosts: Schema.Array(Schema.String),
  expiresAt: Schema.Int,
});

const decodeTicket = Schema.decodeUnknownSync(Ticket);
const decodeView = Schema.decodeUnknownSync(View);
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

export type ViewTarget = {
  readonly artifactId: string;
  readonly version: number;
  readonly entry: string;
  readonly hosts: ReadonlyArray<string>;
};

export type AccountsOptions = { readonly table: Table; readonly now: () => number };

export const decodeAccess = Schema.decodeUnknownSync(Schema.Struct({ access: Access }));

function newSecret(): string {
  return randomBytes(SECRET_BYTES).toString("base64url");
}

function isUsable(session: typeof Session.Type, client: Client, time: number): boolean {
  return session.client === client && (client !== "browser" || time < session.seenAt + IDLE_MS);
}

function isAllowed(person: Person, session: typeof Session.Type): boolean {
  return person.state === "active" && session.createdAt > (person.validAfter ?? 0);
}

export async function readSuccessors(table: Table): Promise<ReadonlyMap<string, string>> {
  const items = await readAll(table, "person");

  return new Map(
    items.flatMap((item): ReadonlyArray<[string, string]> => {
      const { id, state, successor } = decodePerson(item);

      return state === "removed" && successor !== undefined ? [[id, successor]] : [];
    }),
  );
}

export function openAccounts({ now, table }: AccountsOptions) {
  const keep = (
    purpose: Parameters<typeof secretKey>[0],
    secret: string,
    lifetime: number,
    fields: Values,
  ): Write => {
    const expiresAt = now() + lifetime;

    return table.create(secretKey(purpose, secret), {
      ...fields,
      expiresAt,
      deleteAfter: Math.ceil(expiresAt / 1000),
    });
  };

  const save = async (
    purpose: Parameters<typeof secretKey>[0],
    lifetime: number,
    fields: Values,
  ): Promise<string> => {
    const secret = newSecret();
    await table.transact([keep(purpose, secret, lifetime, fields)]);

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

  const findSession = async (key: Key, client: Client) => {
    const session = ifCurrent(await table.read(key, decodeSession));

    if (session === undefined || !isUsable(session, client, now())) {
      return undefined;
    }

    const person = await table.read(personKey(session.person), decodePerson);

    return person === undefined || !isAllowed(person, session) ? undefined : { person, session };
  };

  const admit = async ({ id, name, role }: Identity): Promise<boolean> =>
    table.transact([
      table.change(personKey(id), {
        set: { kind: "person", id, name, role, state: "active", updatedAt: now() },
        when: "attribute_not_exists(#pk) OR #state = :active",
        values: { active: "active" },
      }),
    ]);

  return {
    openSession,

    openView: async (
      sessionSecret: string,
      { artifactId, entry, hosts, version }: ViewTarget,
    ): Promise<string> => {
      const [ticket, view, secret] = [newSecret(), newSecret(), newSecret()];
      const { pk } = secretKey("SESSION", sessionSecret);
      await table.transact([
        keep("TICKET", ticket, TICKET_MS, { view, secret, entry }),
        keep("VIEW", `${view}.${secret}`, SESSION_MS, { session: pk, artifactId, version, hosts }),
      ]);

      return ticket;
    },

    takeTicket: async (ticket: string) =>
      ifCurrent(await table.take(secretKey("TICKET", ticket), decodeTicket)),

    readView: async (id: string, secret: string) => {
      const view = ifCurrent(await table.read(secretKey("VIEW", `${id}.${secret}`), decodeView));

      if (view === undefined) {
        return undefined;
      }

      const found = await findSession({ pk: view.session, sk: "META" }, "browser");

      return found === undefined ? undefined : { ...view, person: found.person };
    },

    readNames: async (ids: ReadonlyArray<string>): Promise<ReadonlyMap<string, string>> =>
      new Map(
        await Promise.all(
          [...new Set(ids)].map(async (id): Promise<[string, string]> => {
            const person = await table.read(personKey(id), decodePerson);

            return [id, person?.name ?? "Unknown"];
          }),
        ),
      ),

    isActive: async (id: string): Promise<boolean> => {
      const person = await table.read(personKey(id), decodePerson);

      return person?.state === "active";
    },

    beginSignIn: async (fields: Omit<SignIn, "expiresAt">): Promise<string> =>
      save("SIGNIN", SIGN_IN_MS, fields),

    finishSignIn: async (secret: string): Promise<SignIn | undefined> =>
      ifCurrent(await table.take(secretKey("SIGNIN", secret), decodeSignIn)),

    admit,

    openWorkflowSession: async (
      identity: Identity,
      tokenId: string,
    ): Promise<string | undefined> => {
      if (!(await admit(identity))) {
        return undefined;
      }

      const secret = newSecret();
      const opened = await table.transact([
        keep("WORKFLOW", tokenId, IDLE_MS, {}),
        keep("SESSION", secret, WORKFLOW_MS, {
          person: identity.id,
          client: "workflow",
          createdAt: now(),
          seenAt: now(),
        }),
      ]);

      return opened ? secret : undefined;
    },

    closeSession: async (secret: string): Promise<void> => {
      await table.take(secretKey("SESSION", secret), decodeSession);
    },

    authenticate: async (secret: string, client: Client): Promise<Person | undefined> => {
      const key = secretKey("SESSION", secret);
      const found = await findSession(key, client);

      if (found !== undefined) {
        await touch(key, found.session);
      }

      return found?.person;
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
          set: {
            state: access,
            validAfter: now(),
            ...(access === "removed" ? { successor: principal.id } : null),
          },
          when: "attribute_exists(#pk)",
        }),
      ]);

      if (!changed) {
        throw new ArtifactError("not-found", "This person has never signed in.");
      }

      if (access === "removed") {
        await handOver(table, new Map([[id, principal.id]]));
      }
    },
  };
}
