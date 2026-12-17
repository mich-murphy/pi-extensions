import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { isAbsolute, dirname, join } from "node:path";
import { promisify } from "node:util";
import { Schema } from "effect";
import type { Types } from "effect";
import { errnoCode } from "../../shared/errno.js";
import type { EnsureGateway } from "../adapter/client.js";
import {
  GATEWAY_LOCAL_SETUP_CAPABILITIES,
  GATEWAY_WIRE_VERSION,
  isGatewayVersion,
} from "./catalog.js";
import { digest, regularBytes, privateDirectory } from "./files.js";
import { pruneSupersededInstalls } from "./installs.js";
import { RefusalError } from "./refusal.js";
import type { Restart } from "./route.js";
import { decodeRecord, parseJson } from "./schema.js";

const execute = promisify(execFile);

export type ManagedSetup = {
  version: 1;
  executable: string;
  executableSha256: string;
  adapterSha256: string;
  gatewaySha256: string;
  pairingSha256?: string;
  gatewayPath: string;
  socketPath: string;
};

export type RemoteGrant = { readonly scope: string; readonly actions: ReadonlyArray<string> };

export type ManagedSnapshot = {
  readonly machineId?: string;
  readonly state: string;
  readonly reason?: string;
  readonly endpoint?: { readonly mode: string; readonly address: string };
  readonly self?: string;
  readonly peer?: {
    readonly name: string;
    readonly stableId: string;
    readonly tags: ReadonlyArray<string>;
    readonly allow: ReadonlyArray<RemoteGrant>;
  };
  readonly text: string;
};

const word = Schema.String.check(Schema.isPattern(/^[a-z-]{1,64}$/u));
const name = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,253}$/u));
const short = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.:[\]-]{1,64}$/u));
const tag = Schema.String.check(Schema.isPattern(/^tag:[A-Za-z0-9-]{1,64}$/u));

const isNativeSnapshot = Schema.is(
  Schema.Struct({
    version: Schema.Literal(1),
    machineId: Schema.optionalKey(name),
    remote: Schema.Struct({
      state: word,
      reason: Schema.optionalKey(word),
      trust: Schema.optionalKey(word),
      endpoint: Schema.optionalKey(Schema.Struct({ mode: word, address: short })),
      self: Schema.optionalKey(Schema.Struct({ name })),
      peer: Schema.optionalKey(
        Schema.Struct({
          name,
          stableId: short,
          tags: Schema.Array(tag),
          allow: Schema.Array(Schema.Struct({ scope: short, actions: Schema.Array(word) })),
        }),
      ),
    }),
  }),
);

export async function managedSnapshot(setup: ManagedSetup): Promise<ManagedSnapshot> {
  const { stdout } = await execute(setup.executable, ["--diagnose", setup.gatewayPath], {
    timeout: 5000,
    maxBuffer: 16_384,
    env: gatewayEnvironment(),
  });

  const value = parseJson(stdout);

  if (!isNativeSnapshot(value)) {
    throw new Error("The gateway program gave an unexpected status report");
  }

  const { state, reason, trust, endpoint, self, peer } = value.remote;
  const extra = [reason, trust === undefined ? undefined : `trust ${trust}`].filter(
    (part) => part !== undefined,
  );

  const snapshot: Types.Mutable<ManagedSnapshot> = {
    state,
    text: `Remote config snapshot: ${state}${extra.length === 0 ? "" : ` (${extra.join(", ")})`}. Checked from the saved configuration, not the live link.`,
  };

  if (value.machineId !== undefined) {
    snapshot.machineId = value.machineId;
  }

  if (reason !== undefined) {
    snapshot.reason = reason;
  }

  if (endpoint !== undefined) {
    snapshot.endpoint = endpoint;
  }

  if (self !== undefined) {
    snapshot.self = self.name;
  }

  if (peer !== undefined) {
    snapshot.peer = {
      name: peer.name,
      stableId: peer.stableId,
      tags: peer.tags,
      allow: peer.allow,
    };
  }

  return snapshot;
}

export function gatewayEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", LANG: "C" };
  const home = process.env.HOME;

  if (home !== undefined) {
    env.HOME = home;
  }

  return env;
}

async function versionRecord(executable: string) {
  if (!isAbsolute(executable)) {
    throw new Error("The gateway program path is not absolute");
  }

  const { stdout } = await execute(executable, ["--version", "--json"], {
    timeout: 5000,
    maxBuffer: 16_384,
    env: gatewayEnvironment(),
  });

  return decodeRecord(parseJson(stdout));
}

export async function gatewayVersion(executable: string): Promise<string | undefined> {
  const { version } = await versionRecord(executable);

  return typeof version === "string" && isGatewayVersion(version) ? version : undefined;
}

export async function validateExecutable(
  executable: string,
  requiredCapabilities: ReadonlyArray<string> = GATEWAY_LOCAL_SETUP_CAPABILITIES,
): Promise<void> {
  const version = await versionRecord(executable);
  const capabilities = version.capabilities;

  if (
    version.name === "pi-gateway" &&
    !(Array.isArray(version.wireVersions) && version.wireVersions.includes(GATEWAY_WIRE_VERSION))
  ) {
    throw new RefusalError(
      `the gateway program is out of date: it does not speak peers protocol v${String(GATEWAY_WIRE_VERSION)}`,
      "Run pi update to update the gateway, then choose Setup in /peers",
    );
  }

  if (
    version.name !== "pi-gateway" ||
    !Array.isArray(capabilities) ||
    !["managed-on-demand-v1", ...requiredCapabilities].every((capability) =>
      capabilities.includes(capability),
    )
  ) {
    throw new RefusalError(
      "the gateway program is out of date",
      "Run pi update, then choose Setup in /peers",
    );
  }
}

async function reachable(path: string, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);

    const finish = (value: boolean) => {
      socket.destroy();
      signal.removeEventListener("abort", abort);
      resolve(value);
    };

    const abort = () => {
      finish(false);
    };

    socket.setTimeout(150, () => {
      finish(false);
    });
    socket.once("error", () => {
      finish(false);
    });
    socket.once("connect", () => {
      finish(true);
    });
    signal.addEventListener("abort", abort, { once: true });

    if (signal.aborted) {
      abort();
    }
  });
}

export function managedLauncher(
  setup: ManagedSetup,
  reload?: () => Promise<ManagedSetup>,
): (...args: Parameters<EnsureGateway>) => Promise<{ gatewaySha256: string }> {
  return async (deadline, signal) => {
    const current = reload === undefined ? setup : await reload();
    startupDemand(deadline, signal);
    const connected = await reachable(current.socketPath, signal);
    startupDemand(deadline, signal);

    if (connected) {
      return { gatewaySha256: current.gatewaySha256 };
    }

    await validateExecutable(current.executable);
    startupDemand(deadline, signal);
    const config = await regularBytes(current.gatewayPath);

    if (config === undefined || digest(config) !== current.gatewaySha256) {
      throw new Error("gateway.json changed since setup, so the gateway was not started");
    }

    startupDemand(deadline, signal);
    await privateDirectory(dirname(current.gatewayPath));
    startupDemand(deadline, signal);
    await pruneStartupLogs(dirname(current.gatewayPath));
    startupDemand(deadline, signal);
    await pruneSupersededInstalls(dirname(current.gatewayPath), [current.executable]);
    startupDemand(deadline, signal);

    const log = await open(
      join(dirname(current.gatewayPath), `startup-${randomBytes(12).toString("hex")}.log`),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );

    try {
      const logStat = await log.stat();

      if (!logStat.isFile() || logStat.uid !== process.getuid?.() || (logStat.mode & 0o077) !== 0) {
        throw new Error("The gateway startup log is not private");
      }

      startupDemand(deadline, signal);

      const child = spawn(current.executable, ["--managed", "--config", current.gatewayPath], {
        detached: true,
        stdio: ["ignore", log.fd, log.fd],
        env: gatewayEnvironment(),
        cwd: "/",
      });

      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      child.unref();
    } finally {
      await log.close();
    }

    return { gatewaySha256: current.gatewaySha256 };
  };
}

const STARTUP_LOG = /^startup-[0-9a-f]{24}\.log$/u;

const STARTUP_LOGS_KEPT = 20;

const STARTUP_LOG_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

type StartupLog = { readonly path: string; readonly modified: number };

async function startupLog(directory: string, file: string): Promise<StartupLog | undefined> {
  const path = join(directory, file);

  try {
    const stat = await lstat(path);

    return stat.isFile() && stat.uid === process.getuid?.()
      ? { path, modified: stat.mtimeMs }
      : undefined;
  } catch {
    return undefined;
  }
}

export async function pruneStartupLogs(directory: string, now = Date.now()): Promise<number> {
  try {
    const entries = await readdir(directory);
    const files = entries.filter((file) => STARTUP_LOG.test(file));
    const found = await Promise.all(files.map(async (file) => startupLog(directory, file)));

    const newestFirst = found
      .filter((log): log is StartupLog => log !== undefined)
      .toSorted((a, b) => b.modified - a.modified);

    const stale = newestFirst.filter(
      (log, index) =>
        index >= STARTUP_LOGS_KEPT - 1 ||
        (index > 0 && now - log.modified > STARTUP_LOG_MAX_AGE_MS),
    );

    await Promise.all(stale.map(async (log) => rm(log.path, { force: true })));

    return stale.length;
  } catch {
    return 0;
  }
}

function startupDemand(deadline: number, signal: AbortSignal): void {
  if (signal.aborted || performance.now() >= deadline) {
    throw new Error("The gateway start was cancelled or timed out");
  }
}
export async function socketAbsent(path: string): Promise<boolean> {
  return lstat(path).then(
    () => false,
    (error: unknown) => errnoCode(error) === "ENOENT",
  );
}

async function restartReply(setup: ManagedSetup, fd: number, lock: AbortSignal): Promise<string> {
  lock.throwIfAborted();
  const child = spawn(setup.executable, ["--request-restart", "/dev/fd/3"], {
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore", fd],
    env: gatewayEnvironment(),
    signal: lock,
  });

  return new Promise((resolve, reject) => {
    let reply = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      reply += chunk;
      if (reply.length > 16_384) {
        child.kill("SIGKILL");
        reject(new Error("The gateway sent an oversized restart reply"));
      }
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve(reply);
      } else {
        reject(new Error("The gateway did not acknowledge the restart"));
      }
    });
  });
}

export const requestManagedRestart: Restart = async (setup, { fd, signal }) => {
  try {
    const reply = decodeRecord(parseJson(await restartReply(setup, fd, signal)));

    return reply.version === 1 && reply.state === "restart-requested"
      ? "acknowledged"
      : "uncertain";
  } catch {
    signal.throwIfAborted();

    return "uncertain";
  }
};
