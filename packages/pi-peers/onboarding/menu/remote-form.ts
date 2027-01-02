import { DEFAULT_PORT, hostError, portError } from "../remote.ts";
import type { Endpoint, RemoteIntent } from "../remote.ts";
import { displayValue } from "./dialogs.ts";
import type { Dialogs } from "./dialogs.ts";
import { editText } from "./forms.ts";
import type { Gate } from "./forms.ts";

export type RemoteDraft = {
  mode: "connect" | "listen";
  host: string;
  port: string;
};

const ADDRESS = /^(?:\[(?<ipv6>[^\]]+)\]|(?<ipv4>[^:]+)):(?<port>\d+)$/u;

export function remoteDraft(saved?: Endpoint): RemoteDraft {
  const groups = ADDRESS.exec(saved?.address ?? "")?.groups;
  const port = groups?.port ?? String(DEFAULT_PORT);

  if (saved?.mode === "connect") {
    return { mode: "connect", host: groups?.ipv6 ?? groups?.ipv4 ?? "", port };
  }

  return { mode: "listen", host: "", port };
}

const CONNECTION_HELP =
  "One computer listens and the other connects. Listen: this computer waits on its own tailnet IP. Connect: this computer dials the other one.";

const HOST_HELP =
  "The other computer's MagicDNS name, like dev-01, or its tailnet IP. Required to connect; optional when listening. Setup asks Tailscale once, when you link, which computer it is and names it in the grant to add to your tailnet policy.";

const PORT_HELP = `The TCP port the listening computer uses. The default is ${String(DEFAULT_PORT)}.`;

const LISTEN = "Listen on this computer";
const CONNECT = "Connect to another computer";
const CLEAR_HOST = "Clear other computer";

export function remoteOptions(draft: RemoteDraft): Array<string> {
  const empty = draft.mode === "connect" ? "Required" : "Optional";
  return [
    `Connection: ${draft.mode === "listen" ? LISTEN : CONNECT}`,
    `Other computer: ${draft.host === "" ? empty : displayValue(draft.host)}`,
    ...(draft.mode === "listen" && draft.host !== "" ? [CLEAR_HOST] : []),
    `Port: ${displayValue(draft.port)}`,
  ];
}

export async function editRemote(
  dialog: Dialogs,
  draft: RemoteDraft,
  answer: string,
): Promise<void> {
  if (answer.startsWith("Connection:")) {
    const mode = await dialog.select(CONNECTION_HELP, ["Back", LISTEN, CONNECT]);
    if (mode === LISTEN || mode === CONNECT) {
      draft.mode = mode === LISTEN ? "listen" : "connect";
    }
  } else if (answer === CLEAR_HOST) {
    draft.host = "";
  } else if (answer.startsWith("Other computer:")) {
    const host = await editText(dialog, {
      label: "Other computer",
      current: draft.host,
      description: HOST_HELP,
      validate: (value) => (draft.mode === "listen" && value === "" ? undefined : hostError(value)),
    });
    if (host !== undefined) {
      draft.host = host.trim();
    }
  } else if (answer.startsWith("Port:")) {
    const port = await editText(dialog, {
      label: "Port",
      current: draft.port,
      description: PORT_HELP,
      validate: portError,
    });
    if (port !== undefined) {
      draft.port = port.trim();
    }
  }
}

export function remoteGate(draft: RemoteDraft): Gate<RemoteIntent> {
  if (draft.mode === "connect" && draft.host === "") {
    return { kind: "missing", reason: "Other computer" };
  }

  if (draft.port === "") {
    return { kind: "missing", reason: "Port" };
  }

  const invalid = (draft.host === "" ? undefined : hostError(draft.host)) ?? portError(draft.port);

  if (invalid !== undefined) {
    return { kind: "invalid", reason: invalid.replace(/\.$/u, "").toLowerCase() };
  }

  return {
    kind: "ready",
    value: { mode: draft.mode, host: draft.host, port: Number(draft.port) },
  };
}
