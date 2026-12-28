import { html, raw } from "hono/html";
import type { Artifact, Version } from "./model.ts";
import { audience, day, visibilityForm } from "./pages.ts";
import type { Page } from "./pages.ts";

const SESSION_PAGE = ".jsonl.html";

const STYLE = `
:root{color-scheme:light dark}
body{margin:0;height:100dvh;display:flex;flex-direction:column;font:14px/1.4 system-ui,sans-serif}
header{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem 1rem;padding:.5rem .75rem;border-bottom:1px solid #8886}
header strong{overflow-wrap:anywhere}
summary{cursor:pointer}
details{position:relative}
details ul{position:absolute;z-index:1;margin:.25rem 0 0;padding:.5rem;width:max-content;max-width:min(30rem,80vw);max-height:60dvh;overflow:auto;list-style:none;background:Canvas;border:1px solid #8886;border-radius:6px}
li{padding:.25rem;overflow-wrap:anywhere}
[aria-current]{font-weight:bold}
iframe{flex:1;border:0;width:100%;background:#fff}
dialog{max-width:32rem}
dialog a{overflow-wrap:anywhere}
input{font:inherit;width:20rem;max-width:100%}
`;

const SCRIPT = `
const frame = document.querySelector("iframe");
const leave = document.querySelector("#leave");
const link = leave.querySelector("a");
const share = document.querySelector("#share");
const closeMenus = () => {
  for (const menu of document.querySelectorAll("details")) menu.open = false;
};
addEventListener("blur", closeMenus);
addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeMenus();
});
addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow || event.origin !== new URL(frame.src).origin) return;
  const url = URL.parse(event.data?.openLink);
  if (url?.protocol !== "https:") return;
  link.href = url.href;
  link.textContent = url.href;
  if (!leave.open) leave.showModal();
});
link.addEventListener("click", () => leave.close());
document.querySelector("#open-share").addEventListener("click", () => share.showModal());
for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      button.textContent = "Copied";
    } catch {
      button.previousElementSibling.select();
    }
  });
}
`;

export type Viewer = {
  readonly nonce: string;
  readonly address: string;
  readonly artifact: Artifact;
  readonly version: Version;
  readonly versions: ReadonlyArray<Version>;
  readonly files: ReadonlyArray<string>;
  readonly file: string;
  readonly names: ReadonlyMap<string, string>;
  readonly isOwner: boolean;
  readonly frame: string;
};

function pageLink(
  { artifact, version }: Viewer,
  { file, number = version.number }: { readonly file?: string; readonly number?: number },
): string {
  const query = new URLSearchParams({
    ...(number === artifact.version ? null : { version: String(number) }),
    ...(file === undefined ? null : { file }),
  }).toString();

  return `/a/${artifact.id}${query === "" ? "" : `?${query}`}`;
}

function menuItem(href: string, label: string, isCurrent: boolean, note = ""): Page {
  return html`<li>
    <a href="${href}" ${isCurrent ? raw('aria-current="page"') : ""}>${label}</a> ${note}
  </li>`;
}

function filesMenu(viewer: Viewer): Page {
  const all = new Set(viewer.files);
  const shown = viewer.files.filter(
    (path) => !path.endsWith(SESSION_PAGE) || !all.has(path.slice(0, -".html".length)),
  );

  return html`<details name="menu">
    <summary>Files (${shown.length})</summary>
    <ul>
      ${shown.map((file): Page => menuItem(pageLink(viewer, { file }), file, file === viewer.file))}
    </ul>
  </details>`;
}

function versionsMenu(viewer: Viewer): Page {
  const { artifact, names, version, versions } = viewer;
  const label = (number: number): string =>
    `Version ${number}${number === artifact.version ? " (latest)" : ""}`;

  return html`<details name="menu">
    <summary>${label(version.number)}</summary>
    <ul>
      ${versions.map(({ notes, number, publishedAt, publisher }): Page =>
        menuItem(
          pageLink(viewer, { number }),
          label(number),
          number === version.number,
          `${names.get(publisher) ?? "Unknown"}, ${day(publishedAt)}${notes === "" ? "" : `: ${notes}`}`,
        ),
      )}
    </ul>
  </details>`;
}

function copyRow(label: string, url: string): Page {
  return html`<p>
    <input aria-label="${label}" value="${url}" readonly />
    <button type="button" data-copy="${url}">${label}</button>
  </p>`;
}

function shareDialog({ address, artifact, isOwner, names, version }: Viewer): Page {
  const { number } = version;

  return html`<dialog id="share" aria-labelledby="share-title">
    <h2 id="share-title">Share</h2>
    <p>Who can open it: ${audience(artifact)}. They need to sign in.</p>
    ${copyRow("Copy link", address)}
    ${
      number === artifact.version
        ? ""
        : copyRow(`Copy link to version ${number}`, `${address}?version=${number}`)
    }
    ${
      isOwner
        ? visibilityForm(artifact, "viewer")
        : html`<p>Only ${names.get(artifact.owner)} can change who sees it.</p>`
    }
    <form method="dialog"><button>Close</button></form>
  </dialog>`;
}

export function viewerPage(viewer: Viewer): Page {
  const { artifact, frame, names, nonce, version } = viewer;
  const { expiresAt, id, title } = artifact;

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
          ${filesMenu(viewer)} ${versionsMenu(viewer)}
          <strong>${title}</strong>
          <span>Published by ${names.get(version.publisher)} on ${day(version.publishedAt)}</span>
          <span>${audience(artifact)} · Expires ${day(expiresAt)}</span>
          <button type="button" id="open-share">Share</button>
          <a href="/manage/${id}">Details</a>
          <span>Never enter a password below this bar.</span>
        </header>
        <iframe
          title="Artifact"
          sandbox="allow-scripts allow-same-origin allow-downloads"
          referrerpolicy="no-referrer"
          src="${frame}"
        ></iframe>
        ${shareDialog(viewer)}
        <dialog id="leave">
          <p>This artifact wants to open another site:</p>
          <p><a target="_blank" rel="noopener noreferrer"></a></p>
          <form method="dialog"><button>Cancel</button></form>
        </dialog>
        <script nonce="${nonce}">
          ${raw(SCRIPT)};
        </script>
      </body>
    </html>`;
}
