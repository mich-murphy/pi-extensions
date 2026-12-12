import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";

const EXACT = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u;
const PI_SCOPE = "@earendil-works/";

const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
);

const manifests = [
  "package.json",
  ...readdirSync("packages", { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("pi-"))
    .map((entry) => join("packages", entry.name, "package.json")),
];

const problems = manifests.flatMap((path) => {
  const manifest = decodeManifest(readFileSync(path, "utf8"));
  const isExtension = path !== "package.json";
  const installed = Object.entries({ ...manifest.dependencies, ...manifest.devDependencies });
  const unpinned = installed
    .filter(([, version]) => !EXACT.test(version) && !version.startsWith("file:"))
    .map(
      ([name, version]) =>
        `${path}: ${name}@${version} is not an exact version. Pin it, for example "1.2.3".`,
    );
  const bundledPi = isExtension
    ? installed
        .filter(([name]) => name.startsWith(PI_SCOPE))
        .map(
          ([name]) => `${path}: move ${name} to peerDependencies with range "*"; Pi supplies it.`,
        )
    : [];
  const rangedPeers = Object.entries(manifest.peerDependencies ?? {})
    .filter(([name, version]) => name.startsWith(PI_SCOPE) && version !== "*")
    .map(
      ([name, version]) => `${path}: peer ${name}@${version} must use range "*"; Pi supplies it.`,
    );
  return [...unpinned, ...bundledPi, ...rangedPeers];
});

for (const problem of problems) {
  process.stderr.write(`${problem}\n`);
}

if (problems.length > 0) {
  process.exitCode = 1;
}
