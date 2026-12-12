import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";

const EXACT = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u;
const PI_SCOPE = "@earendil-works/";
const PACKAGE_DIR = /^pi-[a-z]+$/u;
const VERIFY_SCRIPTS = ".agents/skills";

const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
);

const verifyScriptRules = [
  {
    pattern: /\b(?:pkill|killall|pgrep)\b/u,
    message:
      "stops processes by name. Record the PIDs or private tmux socket you started and stop only those.",
  },
  {
    pattern: /dict\(os\.environ\)|\*\*os\.environ|os\.environ\.copy\(\)|\bprintenv\b/u,
    message:
      "passes or prints the whole environment. Build the environment from an explicit allowlist of names.",
  },
  {
    pattern: /\.credentials\.json|\.claude\/\.|\.ssh\b|\.netrc/u,
    message: "reads credentials. Verification runs use a scratch home with no credentials.",
  },
];

const directories = (path: string) =>
  readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory());

const packageDirs = directories("packages")
  .map((entry) => entry.name)
  .filter((name) => name.startsWith("pi-") || name.startsWith("pi_"));

const manifestProblems = ["", ...packageDirs.map((name) => join("packages", name))].flatMap(
  (dir) => {
    const path = join(dir, "package.json");
    const manifest = decodeManifest(readFileSync(path, "utf8"));
    const isExtension = dir !== "";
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
    const dirName = dir.split("/").at(-1) ?? "";
    const naming = isExtension
      ? [
          ...(PACKAGE_DIR.test(dirName)
            ? []
            : [`${dir}: name the directory pi-<word>, one lowercase word that says what it does.`]),
          ...(manifest.name === dirName
            ? []
            : [
                `${path}: "name" is ${manifest.name ?? "missing"}; it must equal the directory name ${dirName}.`,
              ]),
        ]
      : [];
    return [...unpinned, ...bundledPi, ...rangedPeers, ...naming];
  },
);

const verifyProblems = directories(VERIFY_SCRIPTS).flatMap((skill) => {
  const scripts = join(VERIFY_SCRIPTS, skill.name, "scripts");
  if (!existsSync(scripts)) {
    return [];
  }
  return readdirSync(scripts)
    .filter((file) => file.endsWith(".py"))
    .flatMap((file) => {
      const path = join(scripts, file);
      const lines = readFileSync(path, "utf8").split("\n");
      return verifyScriptRules.flatMap((rule) =>
        lines.flatMap((line, index) =>
          rule.pattern.test(line) ? [`${path}:${index + 1}: ${rule.message}`] : [],
        ),
      );
    });
});

const problems = [...manifestProblems, ...verifyProblems];

for (const problem of problems) {
  process.stderr.write(`${problem}\n`);
}

if (problems.length > 0) {
  process.exitCode = 1;
}
