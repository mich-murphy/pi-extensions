import { html, raw } from "hono/html";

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

const VIEWER_STYLE = `
:root{color-scheme:light dark}
body{margin:0;height:100dvh;display:flex;flex-direction:column;font:14px/1.4 system-ui,sans-serif}
header{display:flex;flex-wrap:wrap;gap:.25rem 1rem;padding:.5rem .75rem;border-bottom:1px solid #8886}
header strong{overflow-wrap:anywhere}
iframe{flex:1;border:0;width:100%;background:#fff}
dialog a{overflow-wrap:anywhere}
`;

const VIEWER_SCRIPT = `
const frame = document.querySelector("iframe");
const dialog = document.querySelector("dialog");
const link = dialog.querySelector("a");
addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow || event.origin !== new URL(frame.src).origin) return;
  const url = URL.parse(event.data?.openLink);
  if (url?.protocol !== "https:") return;
  link.href = url.href;
  link.textContent = url.href;
  if (!dialog.open) dialog.showModal();
});
link.addEventListener("click", () => dialog.close());
`;

export type Viewer = {
  readonly nonce: string;
  readonly id: string;
  readonly title: string;
  readonly publisher: string;
  readonly version: number;
  readonly publishedAt: number;
  readonly frame: string;
};

export function viewerPage(viewer: Viewer): Page {
  const { frame, id, nonce, publishedAt, publisher, title, version } = viewer;

  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>${title}</title>
        <style nonce="${nonce}">
          ${raw(VIEWER_STYLE)}
        </style>
      </head>
      <body>
        <header>
          <strong>${title}</strong>
          <span
            >Version ${version}, published by ${publisher} on
            ${new Date(publishedAt).toISOString().slice(0, 10)}</span
          >
          <a href="/manage/${id}">Details</a>
          <span>Never enter a password below this bar.</span>
        </header>
        <iframe
          title="Artifact"
          sandbox="allow-scripts allow-same-origin allow-downloads"
          referrerpolicy="no-referrer"
          src="${frame}"
        ></iframe>
        <dialog>
          <p>This artifact wants to open another site:</p>
          <p><a target="_blank" rel="noopener noreferrer"></a></p>
          <form method="dialog"><button>Cancel</button></form>
        </dialog>
        <script nonce="${nonce}">
          ${raw(VIEWER_SCRIPT)};
        </script>
      </body>
    </html>`;
}
