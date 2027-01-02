import { readdirSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGES_DIR = fileURLToPath(new URL("..", import.meta.url));

let own: ReadonlySet<string> | undefined;

export function ownPackageAt(
  path: string,
  packagesDir: string,
  allowed: ReadonlySet<string | undefined>,
): string | undefined {
  const root = join(packagesDir, sep);
  const target = normalize(path);

  if (!target.startsWith(root)) {
    return undefined;
  }

  const [name] = target.slice(root.length).split(sep, 1);

  return allowed.has(name) ? name : undefined;
}

export function ownPackages(): ReadonlySet<string> {
  own ??= new Set(readdirSync(PACKAGES_DIR).filter((name) => name.startsWith("pi-")));

  return own;
}
