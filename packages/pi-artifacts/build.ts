import { copyFile, mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { build } from "rolldown";
import { ASSETS } from "./render.ts";

const PACKAGE = fileURLToPath(new URL(".", import.meta.url));
const FUNCTIONS = ["app", "content", "cleanup"];
const LIBRARIES = [
  {
    name: ASSETS.mermaid,
    source: import.meta.resolve("mermaid/dist/mermaid.min.js"),
    manifest: "../package.json",
  },
  {
    name: ASSETS.player,
    source: import.meta.resolve("asciinema-player/dist/bundle/asciinema-player.min.js"),
    manifest: "../../package.json",
  },
  {
    name: ASSETS.playerStyle,
    source: import.meta.resolve("asciinema-player/dist/bundle/asciinema-player.css"),
    manifest: "../../package.json",
  },
];

const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);

const [folder, ...rest] = process.argv.slice(2);

if (folder === undefined || rest.length > 0) {
  throw new Error("Usage: node build.ts <new folder>");
}

const output = resolve(folder);
await mkdir(output);
await build({
  cwd: PACKAGE,
  input: Object.fromEntries(FUNCTIONS.map((name) => [name, `./server/lambda/${name}.ts`])),
  platform: "node",
  output: {
    dir: output,
    format: "esm",
    entryFileNames: "[name].mjs",
    chunkFileNames: "shared-[hash].mjs",
  },
});
await Promise.all(
  LIBRARIES.map(async ({ manifest, name, source }) => {
    const { version } = decodeManifest(await readFile(new URL(manifest, source), "utf8"));

    if (!name.includes(`-${version}.`)) {
      throw new Error(`${source} is version ${version}, but render.ts names it ${name}.`);
    }

    await copyFile(fileURLToPath(source), join(output, name));
  }),
);
