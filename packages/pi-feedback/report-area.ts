import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, sep } from "node:path";
import { Option, Schema } from "effect";
import type { InstalledPackage } from "./owner.ts";

export const PI_AREA = "pi";

export const FIXED_AREAS: ReadonlyArray<string> = [PI_AREA, "instructions", "environment"];

const MCP_NAMESPACE = /^mcp__(?<server>.+)$/u;

const Area = Schema.String.pipe(Schema.check(Schema.isPattern(/^[^\s\p{Cc}]{1,100}$/u)));
const isArea = Schema.is(Area);

export type AreaTool = {
  readonly sourceInfo: { readonly path: string };
  readonly namespace?: { readonly name: string };
};

export type AreaCommand = {
  readonly source: string;
  readonly sourceInfo: { readonly path: string };
};

export type AreaSources = {
  readonly getAllTools: () => ReadonlyArray<AreaTool>;
  readonly getCommands: () => ReadonlyArray<AreaCommand>;
  readonly getPendingNamespaces: () => ReadonlyArray<{
    readonly namespace: { readonly name: string };
  }>;
};

export type AreaSettings = {
  readonly packagesDir: string;
  readonly ownPackages: ReadonlyArray<string>;
};

const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ name: Schema.String })),
);

type Manifest = { readonly found: boolean; readonly name?: string };

function readManifest(dir: string): Manifest {
  let text: string;

  try {
    text = readFileSync(join(dir, "package.json"), "utf8");
  } catch {
    return { found: false };
  }

  const decoded = decodeManifest(text);

  return Option.isSome(decoded) ? { found: true, name: decoded.value.name } : { found: true };
}

function isSyntheticPath(path: string): boolean {
  return path.startsWith("builtin:") || path.startsWith("<");
}

function mcpArea(namespace: string | undefined): string | undefined {
  const server = MCP_NAMESPACE.exec(namespace ?? "")?.groups?.server;

  return server === undefined ? undefined : `mcp:${server}`;
}

function fileArea(path: string): string {
  const { name, dir } = parse(path);

  return `extension:${name === "index" && basename(dir) !== "" ? basename(dir) : name}`;
}

function byCodeUnit(a: string, b: string): number {
  return Number(a > b) - Number(a < b);
}

export function sameAreas(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length === b.length && a.every((area, index) => area === b[index]);
}

export function createAreas(sources: AreaSources, settings: AreaSettings) {
  const own: ReadonlySet<string> = new Set(settings.ownPackages);
  const manifests = new Map<string, Manifest>();

  const manifestAt = (dir: string): Manifest => {
    const known = manifests.get(dir) ?? readManifest(dir);
    manifests.set(dir, known);

    return known;
  };

  const packageOf = (file: string): InstalledPackage | undefined => {
    let current = dirname(file);

    while (basename(current) !== "node_modules") {
      const manifest = manifestAt(current);
      const parent = dirname(current);

      if (manifest.found || parent === current) {
        return manifest.name === undefined ? undefined : { name: manifest.name, dir: current };
      }

      current = parent;
    }

    return undefined;
  };

  const ownPackageAt = (path: string): string | undefined => {
    const inside = relative(settings.packagesDir, path);
    const name = inside.split(sep)[0] ?? "";

    return inside.startsWith("..") || isAbsolute(inside) || !own.has(name) ? undefined : name;
  };

  const pathArea = (path: string): string => {
    if (isSyntheticPath(path)) {
      return PI_AREA;
    }

    const named = isAbsolute(path) ? (ownPackageAt(path) ?? packageOf(path)?.name) : undefined;

    return named !== undefined && isArea(named) ? named : fileArea(path);
  };

  const toolArea = (tool: AreaTool): string =>
    mcpArea(tool.namespace?.name) ?? pathArea(tool.sourceInfo.path);

  const installedAt = (path: string): InstalledPackage | undefined => {
    if (isSyntheticPath(path) || !isAbsolute(path) || ownPackageAt(path) !== undefined) {
      return undefined;
    }

    return packageOf(path);
  };

  const toolPackage = (tool: AreaTool): InstalledPackage | undefined =>
    mcpArea(tool.namespace?.name) === undefined ? installedAt(tool.sourceInfo.path) : undefined;

  const packageNamed = (name: string): InstalledPackage | undefined => {
    const paths = [
      ...sources
        .getAllTools()
        .flatMap((tool) => (toolPackage(tool) === undefined ? [] : [tool.sourceInfo.path])),
      ...sources
        .getCommands()
        .flatMap((command) => (command.source === "extension" ? [command.sourceInfo.path] : [])),
    ];

    return paths.map((path) => installedAt(path)).find((found) => found?.name === name);
  };

  const list = (): ReadonlyArray<string> => {
    const found = new Set<string>();

    for (const tool of sources.getAllTools()) {
      found.add(toolArea(tool));
    }

    for (const command of sources.getCommands()) {
      if (command.source === "extension") {
        found.add(pathArea(command.sourceInfo.path));
      }
    }

    for (const { namespace } of sources.getPendingNamespaces()) {
      found.add(mcpArea(namespace.name) ?? PI_AREA);
    }

    const fixed = new Set(FIXED_AREAS);
    const named = [...found]
      .filter((area) => !fixed.has(area) && isArea(area))
      .toSorted(byCodeUnit);

    return [...FIXED_AREAS, ...named];
  };

  return { list, toolArea, toolPackage, packageNamed };
}
