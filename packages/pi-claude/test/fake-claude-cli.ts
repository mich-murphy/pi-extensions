import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option, Schema } from "effect";

export type FakeClaudeBehaviour = {
  readonly version: string;
  readonly usage?: unknown;
  readonly turn?: ReadonlyArray<unknown>;
  readonly observeEnvironment?: ReadonlyArray<string>;
};

export type FakeClaude = {
  readonly path: string;
  readonly directory: string;
  readonly spawnedWith: () => ReadonlyArray<ReadonlyArray<string>>;
  readonly controlRequests: () => ReadonlyArray<Schema.JsonObject>;
};

const readControlLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ request: Schema.JsonObject })),
);

const SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const behaviour = JSON.parse(fs.readFileSync(path.join(__dirname, "behaviour.json"), "utf8"));
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log(behaviour.version + " (Claude Code)");
  process.exit(0);
}
fs.appendFileSync(path.join(__dirname, "spawned.jsonl"), JSON.stringify(args) + "\\n");
const record = (entry) => {
  if (behaviour.observeEnvironment === undefined) return;
  fs.appendFileSync(path.join(__dirname, "observed.jsonl"), JSON.stringify(entry) + "\\n");
};
if (behaviour.observeEnvironment !== undefined) {
  record({
    type: "environment",
    present: Object.fromEntries(behaviour.observeEnvironment.map((key) => [key, key in process.env])),
    marker: process.env.PI_SPAWN_FIXTURE_MARKER === "synthetic-marker",
  });
  process.on("exit", () => record({ type: "exit" }));
  process.on("SIGTERM", () => process.exit(0));
}
const respond = (requestId, response) =>
  console.log(JSON.stringify({
    type: "control_response",
    response: { subtype: "success", request_id: requestId, response },
  }));
let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  const lines = buffered.split("\\n");
  buffered = lines.pop();
  for (const line of lines.filter(Boolean)) {
    const message = JSON.parse(line);
    fs.appendFileSync(path.join(__dirname, "stdin.jsonl"), line + "\\n");
    if (message.type === "user") {
      record({ type: "user" });
      for (const reply of behaviour.turn ?? []) console.log(JSON.stringify(reply));
      continue;
    }
    if (message.type !== "control_request") continue;
    const subtype = message.request.subtype;
    if (subtype === "get_usage" && behaviour.usage === undefined) {
      console.log(JSON.stringify({
        type: "control_response",
        response: { subtype: "error", request_id: message.request_id, error: "usage unavailable" },
      }));
    } else {
      respond(
        message.request_id,
        subtype === "get_usage" ? behaviour.usage : subtype === "initialize" ? { hook_on_failure_supported: true } : {},
      );
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

export function installFakeClaude(behaviour: FakeClaudeBehaviour): FakeClaude {
  const directory = mkdtempSync(join(tmpdir(), "claude-fake-cli-"));
  const path = join(directory, "claude");
  writeFileSync(join(directory, "behaviour.json"), JSON.stringify(behaviour));
  writeFileSync(path, SCRIPT);
  chmodSync(path, 0o755);

  return {
    path,
    directory,
    controlRequests: () => {
      try {
        return readFileSync(join(directory, "stdin.jsonl"), "utf8")
          .split("\n")
          .filter(Boolean)
          .flatMap((line) => {
            const message = readControlLine(line);

            return Option.isSome(message) ? [message.value.request] : [];
          });
      } catch {
        return [];
      }
    },
    spawnedWith: () => {
      const log = join(directory, "spawned.jsonl");

      try {
        return readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line): ReadonlyArray<string> => {
            const args: unknown = JSON.parse(line);

            return Array.isArray(args) ? args.map(String) : [];
          });
      } catch {
        return [];
      }
    },
  };
}
