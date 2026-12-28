import { html } from "hono/html";
import type { Artifact } from "./model.ts";

export type Page = ReturnType<typeof html>;

export type ConnectRequest = {
  readonly challenge: string;
  readonly port: string;
  readonly state: string;
};

function page(title: string, body: Page): Page {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>${title}</title>
      </head>
      <body>
        <main>
          <h1>${title}</h1>
          ${body}
        </main>
      </body>
    </html>`;
}

export function messagePage(title: string, message: string): Page {
  return page(
    title,
    html`<p>${message}</p>
      <p><a href="/sign-in">Sign in</a></p>`,
  );
}

export function connectPage(name: string, { challenge, port, state }: ConnectRequest): Page {
  return page(
    "Connect Pi",
    html`<p>
        Pi on this computer will be able to publish and manage artifacts as ${name} for 8 hours.
        Continue only if you just asked Pi to sign in.
      </p>
      <form method="post" action="/connect">
        <input type="hidden" name="challenge" value="${challenge}" />
        <input type="hidden" name="port" value="${port}" />
        <input type="hidden" name="state" value="${state}" />
        <button>Connect Pi</button>
      </form>`,
  );
}

export function day(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10);
}

export function audience({ visibility }: Pick<Artifact, "visibility">): string {
  return visibility === "private" ? "Owner and admins" : "Everyone in the company";
}

export function visibilityForm(
  { id, visibility }: Pick<Artifact, "id" | "visibility">,
  from: "viewer" | "details",
): Page {
  const isPrivate = visibility === "private";

  return html`<form method="post" action="/manage/${id}">
    <input type="hidden" name="from" value="${from}" />
    <input type="hidden" name="visibility" value="${isPrivate ? "organization" : "private"}" />
    <button>
      ${isPrivate ? "Show to everyone in the company" : "Show only to owner and admins"}
    </button>
  </form>`;
}
