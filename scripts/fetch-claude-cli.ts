import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Schema } from "effect";

const SDK = "node_modules/@anthropic-ai/claude-agent-sdk";
const BUILDS = new Set(["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]);

const Package = Schema.Struct({ version: Schema.String });
const Manifest = Schema.Struct({
  platforms: Schema.Record(
    Schema.String,
    Schema.Struct({ binary: Schema.String, checksum: Schema.String }),
  ),
});

const readSdkFile = (name: string) => readFileSync(join(SDK, name), "utf8");
const sdk = Schema.decodeUnknownSync(Schema.fromJsonString(Package))(readSdkFile("package.json"));
const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))(
  readSdkFile("manifest.json"),
);
const build = `${process.platform}-${process.arch}`;
const expected = BUILDS.has(build) ? manifest.platforms[build] : undefined;
const destination = resolve(process.argv[2] ?? "claude-cli");

if (expected === undefined) {
  throw new Error(`No Claude Code build for ${build}`);
}

mkdirSync(destination, { recursive: true });
const archive = execFileSync(
  "npm",
  [
    "pack",
    `@anthropic-ai/claude-agent-sdk-${build}@${sdk.version}`,
    "--pack-destination",
    destination,
  ],
  { encoding: "utf8" },
)
  .trim()
  .split("\n")
  .at(-1);

if (archive === undefined || archive === "") {
  throw new Error(`npm pack produced no archive for ${build}@${sdk.version}`);
}

execFileSync("tar", [
  "xzf",
  join(destination, archive),
  "-C",
  destination,
  "--strip-components=1",
  `package/${expected.binary}`,
]);

const binary = join(destination, expected.binary);
const checksum = createHash("sha256").update(readFileSync(binary)).digest("hex");

if (checksum !== expected.checksum) {
  throw new Error(
    `${binary} has sha256 ${checksum}; the SDK manifest expects ${expected.checksum}`,
  );
}

chmodSync(binary, 0o755);
process.stdout.write(`${binary}\n`);
