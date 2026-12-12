import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";

const EXACT = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/u;
const PI_SCOPE = "@earendil-works/";
const PACKAGE_DIR = /^pi-[a-z]+$/u;
const SKILLS = ".agents/skills";

const Versions = Schema.optional(Schema.Record(Schema.String, Schema.String));
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      dependencies: Versions,
      devDependencies: Versions,
      peerDependencies: Versions,
    }),
  ),
);

type Manifest = ReturnType<typeof decodeManifest>;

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

function pinProblems(path: string, manifest: Manifest) {
  return Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })
    .filter(([, version]) => !EXACT.test(version) && !version.startsWith("file:"))
    .map(
      ([name, version]) =>
        `${path}: ${name}@${version} is not an exact version. Pin it, for example "1.2.3".`,
    );
}

function peerProblems(path: string, manifest: Manifest) {
  const bundled = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })
    .filter((name) => name.startsWith(PI_SCOPE))
    .map((name) => `${path}: move ${name} to peerDependencies with range "*"; Pi supplies it.`);
  const ranged = Object.entries(manifest.peerDependencies ?? {})
    .filter(([name, version]) => name.startsWith(PI_SCOPE) && version !== "*")
    .map(
      ([name, version]) => `${path}: peer ${name}@${version} must use range "*"; Pi supplies it.`,
    );
  return [...bundled, ...ranged];
}

function namingProblems(dir: string, manifest: Manifest) {
  const dirName = dir.split("/").at(-1) ?? "";
  const badDir = PACKAGE_DIR.test(dirName)
    ? []
    : [`${dir}: name the directory pi-<word>, one lowercase word that says what it does.`];
  const badName =
    manifest.name === dirName
      ? []
      : [`${dir}/package.json: "name" is ${manifest.name ?? "missing"}; it must equal ${dirName}.`];
  return [...badDir, ...badName];
}

function manifestProblems(dir: string) {
  const path = join(dir, "package.json");
  const manifest = decodeManifest(readFileSync(path, "utf8"));
  const shared = pinProblems(path, manifest);
  return dir === "."
    ? shared
    : [...shared, ...peerProblems(path, manifest), ...namingProblems(dir, manifest)];
}

function scriptProblems(path: string) {
  const lines = readFileSync(path, "utf8").split("\n");
  return verifyScriptRules.flatMap((rule) =>
    lines.flatMap((line, index) =>
      rule.pattern.test(line) ? [`${path}:${index + 1}: ${rule.message}`] : [],
    ),
  );
}

function skillProblems(skill: string) {
  const scripts = join(SKILLS, skill, "scripts");
  return existsSync(scripts)
    ? readdirSync(scripts)
        .filter((file) => file.endsWith(".py"))
        .flatMap((file) => scriptProblems(join(scripts, file)))
    : [];
}

const packageDirs = directories("packages")
  .filter((entry) => entry.name.startsWith("pi-"))
  .map((entry) => join("packages", entry.name));

const problems = [
  ...[".", ...packageDirs].flatMap((dir) => manifestProblems(dir)),
  ...directories(SKILLS).flatMap((skill) => skillProblems(skill.name)),
];

for (const problem of problems) {
  process.stderr.write(`${problem}\n`);
}

if (problems.length > 0) {
  process.exitCode = 1;
}
