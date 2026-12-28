import { Option, Schema } from "effect";
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { defineMiddleware } from "hono/handler";
import { HTTPException } from "hono/http-exception";
import { NONCE, secureHeaders } from "hono/secure-headers";
import { decodeAccess } from "./accounts.ts";
import type { Accounts, Person } from "./accounts.ts";
import { openContentAddress } from "./content-address.ts";
import { createManagement } from "./manage.ts";
import type { AppEnv } from "./manage.ts";
import { ArtifactError, decodeChanges, decodePublishRequest, decodeScope, parse } from "./model.ts";
import type { Artifact, Problem } from "./model.ts";
import { connectPage, messagePage } from "./pages.ts";
import type { Provider } from "./provider.ts";
import type { Store } from "./store.ts";
import { viewerPage } from "./viewer-page.ts";
import type { WorkflowProvider } from "./workflows.ts";

const MAX_BODY_BYTES = 512 * 1024;
const SESSION_COOKIE = "__Host-session";
const SIGN_IN_COOKIE = "__Host-signin";
const COOKIE = { httpOnly: true, path: "/", sameSite: "Lax", secure: true } as const;
const LOCAL_PATH = /^\/(?!\/)[^\\\p{Cc}]*$/u;
const WORKFLOW_ROUTES = /^\/api\/(?:defaults|uploads(?:\/[\w-]{22}\/commit)?)$/u;
const ARTIFACT = "/api/artifacts/:id{[A-Za-z0-9_-]{22}}";
const STATUS = {
  invalid: 400,
  forbidden: 403,
  "not-found": 404,
  conflict: 409,
  full: 507,
} as const satisfies Record<Problem, number>;

const Secret = Schema.String.check(Schema.isPattern(/^[\w-]{43}$/u));
const decodeConnect = Schema.decodeUnknownOption(
  Schema.Struct({
    challenge: Secret,
    port: Schema.String.check(
      Schema.isPattern(
        /^(?:102[4-9]|10[3-9]\d|1[1-9]\d\d|[2-9]\d{3}|[1-5]\d{4}|6[0-4]\d{3}|65[0-4]\d\d|655[0-2]\d|6553[0-5])$/u,
      ),
    ),
    state: Secret,
  }),
);
const decodeRedeem = Schema.decodeUnknownSync(
  Schema.Struct({
    code: Secret,
    verifier: Schema.String.check(Schema.isPattern(/^[\w.~-]{43,128}$/u)),
  }),
);

const decodeWorkflowToken = Schema.decodeUnknownSync(
  Schema.Struct({ token: Schema.String.check(Schema.isMaxLength(20_000)) }),
);

export type AppOptions = {
  readonly origin: string;
  readonly contentUrl: string;
  readonly store: Store;
  readonly accounts: Accounts;
  readonly provider: Provider;
  readonly workflows: WorkflowProvider;
  readonly report: (event: string) => void;
};

function codeOf(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : "unknown";
}

function describe(artifact: Artifact) {
  const { createdAt, expiresAt, id, lifetimeDays, owner, storedBytes, title, updatedAt } = artifact;

  return {
    id,
    title,
    owner,
    visibility: artifact.visibility,
    version: artifact.version,
    lifetimeDays,
    storedBytes,
    createdAt,
    updatedAt,
    expiresAt,
    allowedHosts: artifact.allowedHosts ?? [],
  };
}

async function readBody<T>(c: Context, decode: (value: unknown) => T): Promise<T> {
  let body: unknown;

  try {
    body = await c.req.json();
  } catch {
    throw new ArtifactError("invalid", "The request is not valid JSON.");
  }

  return parse(decode, body);
}

function parseVersion(text: string | undefined): number | undefined {
  if (text !== undefined && !/^[1-9]\d{0,8}$/u.test(text)) {
    throw new ArtifactError("not-found", "This version does not exist.");
  }

  return text === undefined ? undefined : Number(text);
}

function signInFirst(c: Context): Response {
  const { pathname, search } = new URL(c.req.url);

  return c.redirect(`/sign-in?to=${encodeURIComponent(`${pathname}${search}`)}`);
}

function allowLoopback(c: Context): string {
  const request = c.req.path === "/connect" ? decodeConnect(c.req.query()) : Option.none();

  return Option.isSome(request) ? `http://127.0.0.1:${request.value.port}` : "'self'";
}

export function createApp(options: AppOptions) {
  const { accounts, contentUrl, origin, provider, report, store, workflows } = options;
  const app = new Hono<AppEnv>();
  const protectForms = csrf({ origin });
  const content = openContentAddress(contentUrl);

  const findPerson = async (c: Context): Promise<Person | undefined> => {
    const authorization = c.req.header("authorization");
    const token =
      authorization === undefined
        ? getCookie(c, SESSION_COOKIE)
        : /^Bearer (?<token>\S+)$/u.exec(authorization)?.groups?.token;

    if (token === undefined || authorization === undefined) {
      return token === undefined ? undefined : accounts.authenticate(token, "browser");
    }

    const person = await accounts.authenticate(token, "pi");

    return person === undefined && WORKFLOW_ROUTES.test(c.req.path)
      ? accounts.authenticate(token, "workflow")
      : person;
  };

  app.onError(async (error, c) => {
    if (error instanceof ArtifactError) {
      const status = STATUS[error.problem];

      return c.req.path.startsWith("/api/")
        ? c.json({ error: error.message }, status)
        : c.html(messagePage("Can't open this", error.message), status);
    }

    if (error instanceof HTTPException) {
      return c.json({ error: "The request was refused." }, error.status);
    }

    report(`request failed: ${error.name}`);

    return c.json({ error: "Something went wrong. Try again." }, 500);
  });

  app.use(
    secureHeaders({
      referrerPolicy: "same-origin",
      xFrameOptions: "DENY",
      contentSecurityPolicy: {
        defaultSrc: ["'none'"],
        scriptSrc: [NONCE],
        styleSrc: [NONCE],
        frameSrc: [content.source],
        requireTrustedTypesFor: ["'script'"],
        trustedTypes: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'", allowLoopback],
        frameAncestors: ["'none'"],
      },
    }),
  );
  app.use(async (c, next) => {
    if (new URL(c.req.url).origin !== origin) {
      return c.json({ error: "Not found." }, 404);
    }

    await next();
    c.header("cache-control", "no-store");

    return undefined;
  });
  app.use(bodyLimit({ maxSize: MAX_BODY_BYTES }));
  app.use(async (c, next) =>
    c.req.header("authorization") === undefined ? protectForms(c, next) : next(),
  );

  app.get("/sign-in", async (c) => {
    const to = c.req.query("to") ?? "/";
    const { url, ...flow } = await provider.start();
    const secret = await accounts.beginSignIn({
      ...flow,
      returnTo: LOCAL_PATH.test(to) ? to : "/",
    });
    setCookie(c, SIGN_IN_COOKIE, secret, { ...COOKIE, maxAge: 600 });

    return c.redirect(url);
  });

  app.get("/auth/callback", async (c) => {
    const secret = getCookie(c, SIGN_IN_COOKIE);
    const flow = secret === undefined ? undefined : await accounts.finishSignIn(secret);
    deleteCookie(c, SIGN_IN_COOKIE, COOKIE);

    if (flow === undefined) {
      return c.html(messagePage("Sign-in expired", "Start again from this browser."), 400);
    }

    let identity: Awaited<ReturnType<Provider["finish"]>>;

    try {
      identity = await provider.finish(new URL(c.req.url).search, flow);
    } catch (error) {
      report(`sign-in failed: ${codeOf(error)}`);

      return c.html(messagePage("Sign-in did not finish", "Try again."), 400);
    }

    if (identity === undefined || !(await accounts.admit(identity))) {
      report("sign-in refused");

      return c.html(messagePage("No access", "Ask an admin for access to artifacts."), 403);
    }

    const previous = getCookie(c, SESSION_COOKIE);

    if (previous !== undefined) {
      await accounts.closeSession(previous);
    }

    setCookie(c, SESSION_COOKIE, await accounts.openSession(identity.id, "browser"), COOKIE);

    return c.redirect(flow.returnTo);
  });

  app.post("/sign-out", async (c) => {
    const secret = getCookie(c, SESSION_COOKIE);

    if (secret !== undefined) {
      await accounts.closeSession(secret);
    }

    deleteCookie(c, SESSION_COOKIE, COOKIE);

    return c.html(messagePage("Signed out", "You are signed out of artifacts."));
  });

  app.get("/connect", async (c) => {
    const request = Option.getOrUndefined(decodeConnect(c.req.query()));

    if (request === undefined) {
      return c.html(messagePage("Link not valid", "Start the sign-in again from Pi."), 400);
    }

    const person = await findPerson(c);

    return person === undefined ? signInFirst(c) : c.html(connectPage(person.name, request));
  });

  app.post("/connect", async (c) => {
    const request = Option.getOrUndefined(decodeConnect(await c.req.parseBody()));
    const person = await findPerson(c);

    if (request === undefined || person === undefined) {
      return c.html(messagePage("Pi is not connected", "Start the sign-in again from Pi."), 400);
    }

    const target = new URL(`http://127.0.0.1:${request.port}/callback`);
    target.searchParams.set("code", await accounts.issueCode(person.id, request.challenge));
    target.searchParams.set("state", request.state);

    return c.redirect(target.href, 303);
  });

  app.get("/a/:id{[A-Za-z0-9_-]{22}}", async (c) => {
    const secret = getCookie(c, SESSION_COOKIE);
    const person =
      secret === undefined ? undefined : await accounts.authenticate(secret, "browser");

    if (secret === undefined || person === undefined) {
      return signInFirst(c);
    }

    const id = c.req.param("id");
    const wanted = parseVersion(c.req.query("version"));
    const { artifact, version } = await store.readVersion(person, id, wanted);
    const [manifest, versions] = await Promise.all([
      store.readManifest(person, id, version.number),
      store.readVersions(person, id),
    ]);
    const files = manifest.map(({ path }) => path);
    const file = c.req.query("file") ?? version.entry;

    if (!files.includes(file)) {
      throw new ArtifactError("not-found", "This version has no file with that name.");
    }

    const [ticket, names] = await Promise.all([
      accounts.openView(secret, {
        artifactId: id,
        version: version.number,
        entry: file,
        hosts: artifact.allowedHosts ?? [],
      }),
      accounts.readNames([
        artifact.owner,
        version.publisher,
        ...versions.map(({ publisher }) => publisher),
      ]),
    ]);

    return c.html(
      viewerPage({
        nonce: c.get("secureHeadersNonce") ?? "",
        address: `${origin}/a/${id}`,
        artifact,
        version,
        versions,
        files,
        file,
        names,
        isOwner: artifact.owner === person.id,
        frame: `${content.urlFor(id)}/t/${ticket}`,
      }),
    );
  });

  const requireBrowser = defineMiddleware<AppEnv>(async (c, next) => {
    const secret = getCookie(c, SESSION_COOKIE);
    const person =
      secret === undefined ? undefined : await accounts.authenticate(secret, "browser");

    if (person === undefined) {
      return signInFirst(c);
    }

    c.set("person", person);
    await next();

    return undefined;
  });

  for (const path of ["/", "/manage/*", "/people", "/defaults"]) {
    app.use(path, requireBrowser);
  }

  app.route("/", createManagement({ accounts, store }));

  app.post("/api/token", async (c) => {
    const { code, verifier } = await readBody(c, decodeRedeem);
    const token = await accounts.redeemCode(code, verifier);

    return token === undefined
      ? c.json({ error: "This sign-in code is wrong, used or expired." }, 400)
      : c.json({ token });
  });

  app.post("/api/workflow-token", async (c) => {
    const { token } = await readBody(c, decodeWorkflowToken);
    let found: Awaited<ReturnType<WorkflowProvider["identify"]>>;

    try {
      found = await workflows.identify(token);
    } catch (error) {
      report(`workflow token failed: ${codeOf(error)}`);

      return c.json({ error: "GitHub's workflow token could not be verified." }, 400);
    }

    const session =
      found === undefined
        ? undefined
        : await accounts.openWorkflowSession(found.identity, found.tokenId);

    if (session === undefined) {
      report("workflow refused");

      return c.json({ error: "This workflow run is not allowed to publish." }, 403);
    }

    return c.json({ token: session });
  });

  const requirePerson = defineMiddleware<AppEnv>(async (c, next) => {
    const person = await findPerson(c);

    if (person === undefined) {
      return c.json({ error: "Sign in first." }, 401);
    }

    c.set("person", person);
    await next();

    return undefined;
  });
  app.use("/api/*", requirePerson);

  app.get("/api/me", (c) => {
    const { id, name, role } = c.get("person");

    return c.json({ id, name, role });
  });

  app.get("/api/defaults", async (c) => c.json(await store.readDefaults()));

  app.get("/api/people", async (c) =>
    c.json(await accounts.listPeople(c.get("person"), c.req.query("cursor"))),
  );

  app.put("/api/people/:id", async (c) => {
    const { access } = await readBody(c, decodeAccess);
    await accounts.setAccess(c.get("person"), c.req.param("id"), access);

    return c.json({ access });
  });

  app.post("/api/uploads", async (c) =>
    c.json(await store.start(c.get("person"), await readBody(c, decodePublishRequest)), 201),
  );

  app.post("/api/uploads/:id{[A-Za-z0-9_-]{22}}/commit", async (c) =>
    c.json(await store.commit(c.get("person"), c.req.param("id"))),
  );

  app.get("/api/artifacts", async (c) => {
    const { artifacts, cursor } = await store.list(c.get("person"), {
      search: c.req.query("search") ?? "",
      scope: parse(decodeScope, c.req.query("scope") ?? "all"),
      cursor: c.req.query("cursor"),
    });

    return c.json({ cursor, artifacts: artifacts.map((artifact) => describe(artifact)) });
  });

  app.get(ARTIFACT, async (c) =>
    c.json(describe(await store.read(c.get("person"), c.req.param("id")))),
  );

  app.get(`${ARTIFACT}/versions`, async (c) =>
    c.json({ versions: await store.readVersions(c.get("person"), c.req.param("id")) }),
  );

  app.get(`${ARTIFACT}/files`, async (c) => {
    const [person, id] = [c.get("person"), c.req.param("id")];
    const wanted = parseVersion(c.req.query("version"));
    const { version } = await store.readVersion(person, id, wanted);
    const files = await store.readManifest(person, id, version.number);

    return c.json({
      entry: version.entry,
      files: files.map(({ path, sha256 }) => ({ path, sha256 })),
    });
  });

  app.get(`${ARTIFACT}/downloads`, async (c) => {
    const version = parseVersion(c.req.query("version"));

    return c.json({
      files: await store.openDownloads(c.get("person"), c.req.param("id"), version),
    });
  });

  app.patch(ARTIFACT, async (c) => {
    const changes = await readBody(c, decodeChanges);

    return c.json(describe(await store.change(c.get("person"), c.req.param("id"), changes)));
  });

  app.delete(ARTIFACT, async (c) => {
    await store.remove(c.get("person"), c.req.param("id"));

    return c.json({ deleted: c.req.param("id") });
  });

  return app;
}
