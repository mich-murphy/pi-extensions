import assert from "node:assert/strict";
import { constants, readFileSync, watch } from "node:fs";
import { mkdir, mkdtemp, open, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
  GATEWAY_MANAGED_CAPABILITY,
  GATEWAY_REMOTE_SETUP_CAPABILITIES,
} from "../../onboarding/catalog.js";
import type { Sandbox } from "./support.js";

export type Reply = {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
};

const shell = `#!/bin/sh
set -eu
umask 077
reply() {
  printf '%s' "$1"
  printf '%s' "$2" >&2
  exit "$3"
}
record() {
  printf '%s\\0' "$#" "$@" >> "$0.calls"
}
`;

function quote(value: string): string {
  assert(!value.includes("\0"), "A shell stand-in reply cannot contain a NUL byte");

  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function replyLine({ stdout = "", stderr = "", exitCode = 0 }: Reply): string {
  assert(Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255);

  return `reply ${quote(stdout)} ${quote(stderr)} ${String(exitCode)}`;
}

function json(value: unknown): Reply {
  return { stdout: `${JSON.stringify(value)}\n` };
}

function calls(path: string): ReadonlyArray<ReadonlyArray<string>> {
  const fields = readFileSync(path, "utf8").split("\0");
  fields.pop();
  const runs: Array<Array<string>> = [];
  for (let index = 0; index < fields.length;) {
    const count = Number(fields[index]);
    assert(Number.isInteger(count) && count >= 0, "Invalid stand-in argument log");
    const end = index + 1 + count;
    if (end > fields.length) {
      break;
    }
    runs.push(fields.slice(index + 1, end));
    index = end;
  }

  return runs;
}

async function program<Settings>(
  box: Sandbox,
  name: string,
  body: string,
  settings: (options: Settings) => string,
  initial: Settings,
  path?: string,
) {
  assert(
    path === undefined || (path === resolve(path) && path.startsWith(box.root + sep)),
    "Place the stand-in inside the sandbox",
  );
  const executable = path ?? join(await mkdtemp(join(box.root, `${name}-`)), name);
  await mkdir(dirname(executable), { recursive: true, mode: 0o700 });
  const log = `${executable}.calls`;
  const configure = async (options: Settings): Promise<void> => {
    const config = `${executable}.settings`;
    await writeFile(`${config}.next`, settings(options), { mode: 0o600 });
    await rename(`${config}.next`, config);
  };
  await Promise.all([
    writeFile(executable, shell + body, { flag: "wx", mode: 0o700 }),
    writeFile(log, "", { flag: "wx", mode: 0o600 }),
    configure(initial),
  ]);

  return {
    executable,
    configure,
    calls: () => calls(log),
    called: async (index: number): Promise<ReadonlyArray<string>> => {
      assert(Number.isSafeInteger(index) && index >= 0);
      const waiting = Promise.withResolvers<ReadonlyArray<string>>();
      const check = (): void => {
        try {
          const args = calls(log)[index];
          if (args !== undefined) {
            waiting.resolve(args);
          }
        } catch (error) {
          waiting.reject(error);
        }
      };
      const abort = (): void => {
        waiting.reject(box.signal.reason);
      };
      box.signal.throwIfAborted();
      const watcher = watch(log, check);
      watcher.once("error", waiting.reject);
      box.signal.addEventListener("abort", abort, { once: true });
      try {
        check();

        return await waiting.promise;
      } finally {
        watcher.close();
        box.signal.removeEventListener("abort", abort);
      }
    },
  };
}

export type GatewaySettings = {
  readonly version?: {
    readonly name?: string;
    readonly release?: string | null;
    readonly wireVersions?: ReadonlyArray<number>;
    readonly capabilities?: ReadonlyArray<string>;
    readonly hold?: true;
  };
  readonly lock?: { readonly ready?: string; readonly exitCode?: number };
  readonly diagnose?: Reply;
  readonly restart?: Reply;
  readonly managed?: Reply;
};

function versionReply({
  name = "pi-gateway",
  release = "0.1.0",
  wireVersions = [2],
  capabilities = [GATEWAY_MANAGED_CAPABILITY, ...GATEWAY_REMOTE_SETUP_CAPABILITIES],
}: NonNullable<GatewaySettings["version"]>): string {
  return replyLine(json({ name, version: release ?? undefined, wireVersions, capabilities }));
}

function lockReply({ ready, exitCode }: NonNullable<GatewaySettings["lock"]>): string {
  if (exitCode === undefined) {
    return `printf '%s' ${quote(ready ?? '{"version":1,"state":"locked"}\n')}
      while IFS= read -r line; do :; done
      exit 0`;
  }
  const reply = ready === undefined ? "" : `printf '%s' ${quote(ready)}`;
  return `${reply}
      ${replyLine({ exitCode })}`;
}

function gatewaySettings({
  version = {},
  lock = {},
  diagnose = json({ version: 1, remote: { state: "disabled" } }),
  restart = json({ version: 1, state: "restart-requested" }),
  managed = {},
}: GatewaySettings): string {
  const [hold, release] =
    version.hold === true
      ? ["hold_version", 'IFS= read -r release < "$0.version-gate"; rm "$0.version-gate"']
      : ["", ""];

  return `case "\${1-}" in
    --version)
      ${hold}
      record "$@"
      ${release}
      ${versionReply(version)} ;;
    --setup-lock)
      record "$@"
      ${lockReply(lock)} ;;
    --diagnose) record "$@"; ${replyLine(diagnose)} ;;
    --request-restart) record "$@"; ${replyLine(restart)} ;;
    --managed) record "$@"; ${replyLine(managed)} ;;
    *) record "$@"; exit 64 ;;
  esac\n`;
}

export async function gatewayStub(box: Sandbox, settings: GatewaySettings = {}, path?: string) {
  const stub = await program(
    box,
    "gateway",
    `hold_version() { mkfifo "$0.version-gate"; }
. "$0.settings"
`,
    gatewaySettings,
    settings,
    path,
  );

  return {
    ...stub,
    releaseVersion: async (): Promise<void> => {
      const pipe = await open(
        `${stub.executable}.version-gate`,
        constants.O_RDWR | constants.O_NONBLOCK,
      );
      box.cleanup(async () => pipe.close());
      await pipe.writeFile("continue\n");
    },
  };
}

export type TailscaleSettings = Readonly<
  Partial<Record<"self" | "status" | "ip" | "whois", Reply>>
>;

function tailscaleSettings({ self, status, ip, whois }: TailscaleSettings): string {
  const defaultSelf = json({
    BackendState: "Running",
    MagicDNSSuffix: "tail.ts.net",
    Self: { ID: "nSelf", DNSName: "desk.tail.ts.net.", TailscaleIPs: ["100.64.0.1"] },
  });

  return `case "\${1-}" in
    status) if [ "\${3-}" = --peers=false ]; then ${replyLine(self ?? defaultSelf)}; fi
      ${replyLine(status ?? self ?? defaultSelf)} ;;
    ip) ${replyLine(ip ?? { stdout: "100.64.0.2\n" })} ;;
    whois) ${replyLine(whois ?? json({ Node: { Name: "laptop.tail.ts.net.", Addresses: ["100.64.0.2/32"] } }))} ;;
    *) exit 64 ;;
  esac\n`;
}

export async function tailscaleStub(box: Sandbox, settings: TailscaleSettings = {}, path?: string) {
  return program(
    box,
    "tailscale",
    'record "$@"\n. "$0.settings"\n',
    tailscaleSettings,
    settings,
    path,
  );
}
