import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExecOptions, ExecResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Option, Schema } from "effect";
import type { Config } from "./config.ts";
import { RETENTION_DAYS, STORAGE_PREFIX } from "./worker/handler.ts";

const NAME = "pi-artifacts";
const RULE = "pi-artifacts-expiry";
const COMMAND_TIMEOUT_MS = 180_000;
const TOKEN_BYTES = 32;
const R2_NOT_ENABLED = "[code: 10042]";
const DEPLOYED_URL = /https:\/\/pi-artifacts\.[\w-]+\.workers\.dev/u;
const RUNNERS = [
  { command: "npx", args: ["--yes", "wrangler@4.177.0"] },
  {
    command: "nix",
    args: [
      "--extra-experimental-features",
      "nix-command flakes",
      "shell",
      "nixpkgs#wrangler",
      "-c",
      "wrangler",
    ],
  },
];

const decodeLogin = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      loggedIn: Schema.Literal(true),
      accounts: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    }),
  ),
);

type Account = { readonly id: string; readonly name: string };

export type Exec = (
  command: string,
  args: Array<string>,
  options?: ExecOptions,
) => Promise<ExecResult>;

export type SetupUi = Pick<ExtensionContext["ui"], "select" | "confirm" | "setStatus">;

export type SetupOptions = {
  readonly exec: Exec;
  readonly ui: SetupUi;
  readonly workerEntry: string;
  readonly current: Config | undefined;
};

type Wrangler = (args: ReadonlyArray<string>) => Promise<ExecResult>;

function outputOf(result: ExecResult): string {
  return stripVTControlCharacters(`${result.stdout}\n${result.stderr}`);
}

function wranglerError(step: string, result: ExecResult): Error {
  const output = outputOf(result);
  const [, message = output] = output.split("[ERROR]");
  const detail = result.killed ? "It took too long." : message.trim().slice(0, 600);

  return new Error(`Setup could not ${step}. ${detail}`);
}

async function findRunner(exec: Exec) {
  const [npx, nix] = await Promise.all(
    RUNNERS.map(async (runner) => {
      const { code } = await exec(runner.command, ["--version"], { timeout: COMMAND_TIMEOUT_MS });

      return code === 0 ? runner : undefined;
    }),
  );
  const runner = npx ?? nix;

  if (runner === undefined) {
    throw new Error("Setup runs Wrangler through npx or nix. Install Node.js or Nix first.");
  }

  return runner;
}

async function readAccounts(wrangler: Wrangler): Promise<ReadonlyArray<Account> | undefined> {
  const { stdout } = await wrangler(["whoami", "--json"]);
  const json = stdout.slice(stdout.indexOf("{"), stdout.lastIndexOf("}") + 1);

  return Option.getOrUndefined(decodeLogin(json))?.accounts;
}

async function signIn(wrangler: Wrangler, ui: SetupUi): Promise<ReadonlyArray<Account>> {
  const accounts = await readAccounts(wrangler);

  if (accounts !== undefined) {
    return accounts;
  }

  ui.setStatus(NAME, "artifacts: sign in to Cloudflare in your browser");
  const login = await wrangler(["login"]);
  const signedIn = await readAccounts(wrangler);

  if (signedIn === undefined) {
    throw wranglerError("sign in to Cloudflare", login);
  }

  return signedIn;
}

async function chooseAccount(
  accounts: ReadonlyArray<Account>,
  ui: SetupUi,
): Promise<Account | undefined> {
  if (accounts.length <= 1) {
    return accounts[0];
  }

  const labels = accounts.map(({ id, name }) => `${name} (${id})`);
  const choice = await ui.select("Which Cloudflare account should hold artifacts?", labels);

  return accounts.find((_account, index) => labels[index] === choice);
}

async function createBucket(wrangler: Wrangler, account: Account): Promise<void> {
  const result = await wrangler(["r2", "bucket", "create", NAME]);

  if (result.code === 0) {
    return;
  }

  if (outputOf(result).includes(R2_NOT_ENABLED)) {
    throw new Error(
      `R2 is not turned on for this account. Turn it on at https://dash.cloudflare.com/${account.id}/r2, and then run /artifacts setup again.`,
    );
  }

  const existing = await wrangler(["r2", "bucket", "info", NAME]);

  if (existing.code !== 0) {
    throw wranglerError("create the bucket", result);
  }
}

async function readRule(wrangler: Wrangler): Promise<string | undefined> {
  const result = await wrangler(["r2", "bucket", "lifecycle", "list", NAME]);

  if (result.code !== 0) {
    throw wranglerError("read the cleanup rules", result);
  }

  return outputOf(result)
    .split(/\n\s*\n/u)
    .find((block) => new RegExp(`^name:\\s+${RULE}$`, "mu").test(block));
}

function isExpiryRule(rule: string | undefined): boolean {
  return (
    rule !== undefined &&
    /^enabled:\s+Yes$/mu.test(rule) &&
    new RegExp(`^prefix:\\s+${STORAGE_PREFIX}$`, "mu").test(rule) &&
    new RegExp(`^action:\\s+Expire objects after ${RETENTION_DAYS} days$`, "mu").test(rule)
  );
}

async function ensureExpiry(wrangler: Wrangler): Promise<void> {
  const existing = await readRule(wrangler);

  if (isExpiryRule(existing)) {
    return;
  }

  if (existing !== undefined) {
    const removed = await wrangler(["r2", "bucket", "lifecycle", "remove", NAME, "--name", RULE]);

    if (removed.code !== 0) {
      throw wranglerError("replace the cleanup rule", removed);
    }
  }

  const added = await wrangler([
    "r2",
    "bucket",
    "lifecycle",
    "add",
    NAME,
    RULE,
    STORAGE_PREFIX,
    "--expire-days",
    String(RETENTION_DAYS),
    "--force",
  ]);

  if (added.code !== 0 || !isExpiryRule(await readRule(wrangler))) {
    throw wranglerError(`set the ${RETENTION_DAYS}-day cleanup rule`, added);
  }
}

async function deploy(wrangler: Wrangler): Promise<string> {
  const result = await wrangler(["deploy"]);
  const url = DEPLOYED_URL.exec(outputOf(result))?.[0];

  if (result.code !== 0 || url === undefined) {
    throw wranglerError("deploy the Worker", result);
  }

  return url;
}

function workerConfig(workerEntry: string, account: Account, token: string): string {
  return JSON.stringify({
    name: NAME,
    main: workerEntry,
    account_id: account.id,
    compatibility_date: "2026-11-01",
    workers_dev: true,
    preview_urls: false,
    send_metrics: false,
    r2_buckets: [{ binding: "BUCKET", bucket_name: NAME }],
    vars: { TOKEN_SHA256: createHash("sha256").update(token).digest("hex") },
  });
}

export async function setUp(options: SetupOptions): Promise<Config | undefined> {
  const { current, exec, ui, workerEntry } = options;
  const directory = await mkdtemp(join(tmpdir(), "pi-artifacts-"));

  try {
    ui.setStatus(NAME, "artifacts: starting Wrangler");
    const runner = await findRunner(exec);
    const run = async (args: ReadonlyArray<string>): Promise<ExecResult> =>
      exec(runner.command, [...runner.args, ...args], {
        cwd: directory,
        timeout: COMMAND_TIMEOUT_MS,
      });
    const account = await chooseAccount(await signIn(run, ui), ui);

    if (account === undefined) {
      return undefined;
    }

    const agreed = await ui.confirm(
      `Set up artifacts on ${account.name}?`,
      `This creates an R2 bucket and a Worker, both named ${NAME}, and replaces a Worker that already has that name. Anyone with an artifact's link can open it. Files are deleted after ${RETENTION_DAYS} days.${
        current === undefined
          ? " If another computer already publishes here, cancel and copy its pi-artifacts.json instead, because setup replaces its token."
          : ""
      }`,
    );

    if (!agreed) {
      return undefined;
    }

    const token = current?.token ?? randomBytes(TOKEN_BYTES).toString("base64url");
    const configFile = join(directory, "wrangler.json");
    await writeFile(configFile, workerConfig(workerEntry, account, token));
    const wrangler: Wrangler = async (args) => run([...args, "--config", configFile]);

    ui.setStatus(NAME, "artifacts: creating the bucket");
    await createBucket(wrangler, account);
    ui.setStatus(NAME, `artifacts: setting the ${RETENTION_DAYS}-day cleanup rule`);
    await ensureExpiry(wrangler);
    ui.setStatus(NAME, "artifacts: deploying the Worker");

    return { version: 1, url: await deploy(wrangler), token };
  } finally {
    ui.setStatus(NAME, undefined);
    await rm(directory, { recursive: true, force: true });
  }
}
