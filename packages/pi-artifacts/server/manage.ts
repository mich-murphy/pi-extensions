import { Schema } from "effect";
import { Hono } from "hono";
import type { SecureHeadersVariables } from "hono/secure-headers";
import type { Accounts, Person } from "./accounts.ts";
import { decodeAccess } from "./accounts.ts";
import { artifactPage, listPage, peoplePage } from "./manage-pages.ts";
import { ArtifactError, decodeChanges, decodeDefaults, decodeScope, parse } from "./model.ts";
import type { Store } from "./store.ts";

const MANAGE = "/manage/:id{[A-Za-z0-9_-]{22}}";

const decodeForm = Schema.decodeUnknownSync(
  Schema.Struct({
    title: Schema.optionalKey(Schema.String),
    visibility: Schema.optionalKey(Schema.String),
    lifetimeDays: Schema.optionalKey(Schema.String),
    allowedHosts: Schema.optionalKey(Schema.String),
  }),
);
const decodeOwner = Schema.decodeUnknownSync(Schema.Struct({ owner: Schema.String }));
const decodePersonAccess = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, access: Schema.String }),
);

export type AppEnv = { Variables: { person: Person } & SecureHeadersVariables };

export type ManagementOptions = { readonly accounts: Accounts; readonly store: Store };

function readChanges(form: unknown) {
  const { allowedHosts, lifetimeDays, ...rest } = parse(decodeForm, form);

  return parse(decodeChanges, {
    ...rest,
    ...(lifetimeDays === undefined ? null : { lifetimeDays: Number(lifetimeDays) }),
    ...(allowedHosts === undefined
      ? null
      : { allowedHosts: allowedHosts.split(/\s+/u).filter((host) => host !== "") }),
  });
}

export function createManagement({ accounts, store }: ManagementOptions) {
  const app = new Hono<AppEnv>();

  const readNames = async (ids: ReadonlyArray<string>): Promise<ReadonlyMap<string, string>> =>
    new Map(
      await Promise.all(
        [...new Set(ids)].map(async (id): Promise<[string, string]> => [
          id,
          await accounts.readName(id),
        ]),
      ),
    );

  app.get("/", async (c) => {
    const person = c.get("person");
    const search = c.req.query("search") ?? "";
    const scope = parse(decodeScope, c.req.query("scope") ?? "all");
    const { artifacts, cursor } = await store.list(person, {
      search,
      scope,
      cursor: c.req.query("cursor"),
    });
    const names = await readNames(artifacts.map(({ owner }) => owner));

    return c.html(
      listPage({
        nonce: c.get("secureHeadersNonce") ?? "",
        person,
        search,
        scope,
        artifacts,
        cursor,
        names,
      }),
    );
  });

  app.get(MANAGE, async (c) => {
    const person = c.get("person");
    const id = c.req.param("id");
    const [artifact, versions] = await Promise.all([
      store.read(person, id),
      store.readVersions(person, id),
    ]);
    const [names, people] = await Promise.all([
      readNames([artifact.owner, ...versions.map(({ publisher }) => publisher)]),
      person.role === "admin" ? accounts.listPeople(person) : undefined,
    ]);

    return c.html(
      artifactPage({
        nonce: c.get("secureHeadersNonce") ?? "",
        person,
        artifact,
        versions,
        names,
        people: people?.people ?? [],
      }),
    );
  });

  app.post(MANAGE, async (c) => {
    const id = c.req.param("id");
    await store.change(c.get("person"), id, readChanges(await c.req.parseBody()));

    return c.redirect(`/manage/${id}`, 303);
  });

  app.post(`${MANAGE}/owner`, async (c) => {
    const id = c.req.param("id");
    const { owner } = parse(decodeOwner, await c.req.parseBody());

    if (!(await accounts.isActive(owner))) {
      throw new ArtifactError("invalid", "The new owner needs access to artifacts first.");
    }

    await store.transfer(c.get("person"), id, owner);

    return c.redirect(`/manage/${id}`, 303);
  });

  app.post(`${MANAGE}/delete`, async (c) => {
    await store.remove(c.get("person"), c.req.param("id"));

    return c.redirect("/", 303);
  });

  app.get("/people", async (c) => {
    const person = c.get("person");
    const [{ cursor, people }, storage, defaults] = await Promise.all([
      accounts.listPeople(person, c.req.query("cursor")),
      store.readStorage(person),
      store.readDefaults(),
    ]);

    return c.html(
      peoplePage({
        nonce: c.get("secureHeadersNonce") ?? "",
        person,
        people,
        cursor,
        storage,
        defaults,
      }),
    );
  });

  app.post("/defaults", async (c) => {
    const defaults = parse(decodeDefaults, readChanges(await c.req.parseBody()));
    await store.setDefaults(c.get("person"), defaults);

    return c.redirect("/people", 303);
  });

  app.post("/people", async (c) => {
    const { id, ...form } = parse(decodePersonAccess, await c.req.parseBody());
    const { access } = parse(decodeAccess, form);
    await accounts.setAccess(c.get("person"), id, access);

    return c.redirect("/people", 303);
  });

  return app;
}
