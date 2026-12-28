import { html, raw } from "hono/html";
import type { Access, Person } from "./accounts.ts";
import type { Artifact, Defaults, Scope, Version } from "./model.ts";
import type { Page } from "./pages.ts";

const STYLE = `
:root{color-scheme:light dark}
body{max-width:60rem;margin:0 auto;padding:1rem;font:16px/1.5 system-ui,sans-serif}
header{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem 1rem}
header form{margin-left:auto}
.scroll{overflow:auto}
table{border-collapse:collapse;width:100%}
th,td{padding:.4rem .6rem;border-bottom:1px solid #8886;text-align:left;vertical-align:top}
td,h1{overflow-wrap:anywhere}
section form{margin:1rem 0}
label{display:block}
input,select,textarea,button{font:inherit;max-width:100%}
`;

export type Shared = { readonly nonce: string; readonly person: Person };
export type Names = ReadonlyMap<string, string>;
export type Member = Pick<Person, "id" | "name" | "role"> & { readonly access: Access };

export type ListView = Shared & {
  readonly search: string;
  readonly scope: Scope;
  readonly artifacts: ReadonlyArray<Artifact>;
  readonly cursor: string | undefined;
  readonly names: Names;
};

export type ArtifactView = Shared & {
  readonly artifact: Artifact;
  readonly versions: ReadonlyArray<Version>;
  readonly names: Names;
  readonly people: ReadonlyArray<Member>;
};

export type PeopleView = Shared & {
  readonly people: ReadonlyArray<Member>;
  readonly cursor: string | undefined;
  readonly storage: { readonly bytes: number; readonly limit: number };
  readonly defaults: Defaults;
};

function day(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function audience({ visibility }: Artifact): string {
  return visibility === "private" ? "Owner and admins" : "Everyone in the company";
}

function layout({ nonce, person }: Shared, title: string, body: Page): Page {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>${title}</title>
        <style nonce="${nonce}">
          ${raw(STYLE)}
        </style>
      </head>
      <body>
        <header>
          <a href="/">Artifacts</a>
          ${person.role === "admin" ? html`<a href="/people">Admin</a>` : ""}
          <form method="post" action="/sign-out">${person.name} <button>Sign out</button></form>
        </header>
        <main>
          <h1>${title}</h1>
          ${body}
        </main>
      </body>
    </html>`;
}

function scopeOption(value: Scope, label: string, current: Scope): Page {
  return html`<option value="${value}" ${value === current ? "selected" : ""}>${label}</option>`;
}

export function listPage(view: ListView): Page {
  const { artifacts, cursor, names, person, scope, search } = view;
  const more = new URLSearchParams({ search, scope, cursor: cursor ?? "" }).toString();
  const rows = artifacts.map(
    (artifact): Page =>
      html`<tr>
        <td><a href="/a/${artifact.id}">${artifact.title}</a></td>
        <td>${names.get(artifact.owner)}</td>
        <td>${audience(artifact)}</td>
        <td>${day(artifact.updatedAt)}</td>
        <td>${day(artifact.expiresAt)}</td>
        <td><a href="/manage/${artifact.id}">Details</a></td>
      </tr>`,
  );

  return layout(
    view,
    "Artifacts",
    html`<form method="get" action="/">
        <label>Title or ID <input type="search" name="search" value="${search}" /></label>
        <label
          >Show
          <select name="scope">
            ${scopeOption("all", "Mine and shared", scope)} ${scopeOption("mine", "Mine", scope)}
            ${person.role === "admin" ? scopeOption("private", "Everyone's private artifacts", scope) : ""}
          </select>
        </label>
        <button>Search</button>
      </form>
      ${
        rows.length === 0
          ? html`<p>No artifacts found.</p>`
          : html`<div class="scroll">
              <table>
                <thead>
                  <tr>
                    <th>Title</th>
                    <th>Owner</th>
                    <th>Who can see it</th>
                    <th>Updated</th>
                    <th>Expires</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  ${rows}
                </tbody>
              </table>
            </div>`
      }
      ${cursor === undefined ? "" : html`<p><a href="/?${more}">More</a></p>`}`,
  );
}

function ownerControls({ artifact, person }: ArtifactView): Page {
  const { id, lifetimeDays, title, visibility } = artifact;
  const action = `/manage/${id}`;
  const next = visibility === "private" ? "organization" : "private";
  const label =
    visibility === "private" ? "Show to everyone in the company" : "Show only to owner and admins";

  return html`<section>
    <h2>Change</h2>
    <form method="post" action="${action}">
      <label>Title <input name="title" value="${title}" maxlength="200" required /></label>
      <button>Save title</button>
    </form>
    <form method="post" action="${action}">
      <label
        >Days until it expires, from today
        <input type="number" name="lifetimeDays" value="${lifetimeDays}" min="1" max="365" required
      /></label>
      <button>Reset expiry</button>
    </form>
    ${
      artifact.owner === person.id
        ? html`<form method="post" action="${action}">
            <input type="hidden" name="visibility" value="${next}" />
            <button>${label}</button>
          </form>`
        : ""
    }
    <details>
      <summary>Delete</summary>
      <form method="post" action="${action}/delete">
        <p>This deletes every version, and the link stops working.</p>
        <button>Delete this artifact</button>
      </form>
    </details>
  </section>`;
}

function adminControls({ artifact, people }: ArtifactView): Page {
  const { allowedHosts = [], id, owner } = artifact;
  const candidates = people.filter(
    ({ access, id: person }) => access === "active" && person !== owner,
  );

  return html`<section>
    <h2>Admin</h2>
    <form method="post" action="/manage/${id}">
      <label
        >Outside hosts this artifact may load from, one per line
        <textarea name="allowedHosts" rows="3">${allowedHosts.join("\n")}</textarea>
      </label>
      <button>Save hosts</button>
    </form>
    ${
      candidates.length === 0
        ? ""
        : html`<form method="post" action="/manage/${id}/owner">
            <label
              >New owner
              <select name="owner">
                ${candidates.map((person): Page => html`<option value="${person.id}">${person.name}</option>`)}
              </select>
            </label>
            <button>Transfer ownership</button>
          </form>`
    }
  </section>`;
}

export function artifactPage(view: ArtifactView): Page {
  const { artifact, names, person, versions } = view;
  const { expiresAt, id, owner, storedBytes, title } = artifact;
  const isAdmin = person.role === "admin";

  return layout(
    view,
    title,
    html`<p><a href="/a/${id}">Open</a></p>
      <p>
        Owner: ${names.get(owner)}. Who can see it: ${audience(artifact)}. Expires:
        ${day(expiresAt)}. Storage: ${megabytes(storedBytes)}.
      </p>
      <h2>Versions</h2>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th>Version</th>
              <th>Published by</th>
              <th>Date</th>
              <th>Files</th>
              <th>Notes</th>
            </tr>
          </thead>
          <tbody>
            ${versions.map(
              ({ files, notes, number, publishedAt, publisher }): Page =>
                html`<tr>
                  <td><a href="/a/${id}?version=${number}">${number}</a></td>
                  <td>${names.get(publisher)}</td>
                  <td>${day(publishedAt)}</td>
                  <td>${files}</td>
                  <td>${notes}</td>
                </tr>`,
            )}
          </tbody>
        </table>
      </div>
      ${isAdmin || owner === person.id ? ownerControls(view) : ""}
      ${isAdmin ? adminControls(view) : ""}`,
  );
}

function defaultsForm({ lifetimeDays, visibility }: Defaults): Page {
  return html`<section>
    <h2>New artifacts</h2>
    <form method="post" action="/defaults">
      <label
        >Who can see them
        <select name="visibility">
          <option value="private">Owner and admins</option>
          <option value="organization" ${visibility === "organization" ? "selected" : ""}>
            Everyone in the company
          </option>
        </select>
      </label>
      <label
        >Days until they expire
        <input type="number" name="lifetimeDays" value="${lifetimeDays}" min="1" max="365" required
      /></label>
      <button>Save defaults</button>
    </form>
  </section>`;
}

export function peoplePage(view: PeopleView): Page {
  const { cursor, defaults, people, person, storage } = view;
  const more = new URLSearchParams({ cursor: cursor ?? "" }).toString();

  return layout(
    view,
    "Admin",
    html`<p>Using ${megabytes(storage.bytes)} of ${megabytes(storage.limit)}.</p>
      ${defaultsForm(defaults)}
      <h2>People</h2>
      <p>When you remove someone's access, their artifacts move to you.</p>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Role</th>
              <th>Access</th>
            </tr>
          </thead>
          <tbody>
            ${people.map(
              ({ access, id, name, role }): Page =>
                html`<tr>
                  <td>${name}</td>
                  <td>${role}</td>
                  <td>
                    ${
                      id === person.id
                        ? "You"
                        : html`<form method="post" action="/people">
                            <input type="hidden" name="id" value="${id}" />
                            <input
                              type="hidden"
                              name="access"
                              value="${access === "active" ? "removed" : "active"}"
                            />
                            <button>
                              ${access === "active" ? "Remove access" : "Restore access"}
                            </button>
                          </form>`
                    }
                  </td>
                </tr>`,
            )}
          </tbody>
        </table>
      </div>
      ${cursor === undefined ? "" : html`<p><a href="/people?${more}">More</a></p>`}`,
  );
}
