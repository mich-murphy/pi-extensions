import { readFileSync } from "node:fs";
import type { ExecResult } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import type { Exec } from "../setup.ts";

const EXPIRY_RULE = "pi-artifacts-expiry";
const API_ERROR = "\u001B[31m✘ \u001B[41;31m[\u001B[41;97mERROR\u001B[41;31m]\u001B[0m \u001B[1m";

const decodeWorkerConfig = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      main: Schema.String,
      account_id: Schema.String,
      vars: Schema.Struct({ TOKEN_SHA256: Schema.String }),
    }),
  ),
);

export type Rule = { readonly name: string; readonly prefix: string; readonly action: string };

export type CloudflareState = {
  runners: ReadonlyArray<string>;
  loggedIn: boolean;
  loginWorks: boolean;
  r2: boolean;
  bucket: boolean;
  ignoresNewRules: boolean;
  deployWorks: boolean;
  accounts: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  rules: Array<Rule>;
};

function done(stdout: string): ExecResult {
  return { stdout, stderr: "", code: 0, killed: false, truncated: false };
}

function failed(message: string): ExecResult {
  return {
    stdout: "",
    stderr: `\n${API_ERROR}A request to the Cloudflare API failed.\u001B[0m\n\n  ${message}\n`,
    code: 1,
    killed: false,
    truncated: false,
  };
}

function ruleTable(rules: ReadonlyArray<Rule>): string {
  return rules
    .map(
      ({ action, name, prefix }) =>
        `name:     ${name}\nenabled:  Yes\nprefix:   ${prefix}\naction:   ${action}`,
    )
    .join("\n\n");
}

export function fakeCloudflare(overrides: Partial<CloudflareState> = {}) {
  const state: CloudflareState = {
    runners: ["npx", "nix"],
    loggedIn: true,
    loginWorks: true,
    r2: true,
    bucket: false,
    ignoresNewRules: false,
    deployWorks: true,
    accounts: [{ id: "a".repeat(32), name: "Test" }],
    rules: [
      {
        name: "Default Multipart Abort Rule",
        prefix: "(all prefixes)",
        action: "Abort incomplete multipart uploads after 7 days",
      },
    ],
    ...overrides,
  };
  const calls: Array<string> = [];
  const deployed: Array<ReturnType<typeof decodeWorkerConfig>> = [];

  const answers: Readonly<Record<string, (args: ReadonlyArray<string>) => ExecResult>> = {
    "whoami --json": () =>
      state.loggedIn
        ? done(JSON.stringify({ loggedIn: true, accounts: state.accounts }, undefined, 4))
        : { ...failed(""), stdout: '\n{"loggedIn":false}\n' },
    login: () => {
      state.loggedIn = state.loginWorks;

      return state.loginWorks ? done("Successfully logged in.") : failed("Timed out waiting");
    },
    "r2 bucket create": () => {
      if (!state.r2) {
        return failed("Please enable R2 through the Cloudflare Dashboard. [code: 10042]");
      }

      if (state.bucket) {
        return failed("The bucket you tried to create already exists. [code: 10073]");
      }

      state.bucket = true;

      return done("Created bucket 'pi-artifacts'");
    },
    "r2 bucket info": () => (state.bucket ? done("name: pi-artifacts") : failed("No such bucket")),
    "r2 bucket lifecycle list": () =>
      done(`Listing lifecycle rules for bucket 'pi-artifacts'...\n${ruleTable(state.rules)}\n`),
    "r2 bucket lifecycle remove": () => {
      state.rules = state.rules.filter(({ name }) => name !== EXPIRY_RULE);

      return done("removed");
    },
    "r2 bucket lifecycle add": (args) => {
      if (!state.ignoresNewRules) {
        state.rules.push({
          name: args[5] ?? "",
          prefix: args[6] ?? "",
          action: `Expire objects after ${args[8] ?? ""} days`,
        });
      }

      return done("Added lifecycle rule");
    },
    deploy: (args) => {
      if (!state.deployWorks) {
        return failed("The Worker is broken. [code: 10021]");
      }

      deployed.push(decodeWorkerConfig(readFileSync(args.at(-1) ?? "", "utf8")));

      return done("Deployed pi-artifacts triggers\n  https://pi-artifacts.mich.workers.dev\n");
    },
  };

  const exec: Exec = async (command, args) => {
    if (args[0] === "--version") {
      return state.runners.includes(command) ? done("1.0") : failed("spawn ENOENT");
    }

    const wrangler = args.slice(args.findIndex((arg) => arg.startsWith("wrangler")) + 1);
    const line = wrangler.join(" ");
    const known = Object.keys(answers).find((prefix) => line.startsWith(prefix));
    calls.push(`${command}: ${known ?? line}`);

    return known === undefined
      ? failed("unknown command")
      : (answers[known]?.(wrangler) ?? failed("unknown command"));
  };

  return { state, calls, deployed, exec };
}
