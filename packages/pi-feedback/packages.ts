import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PACKAGES_DIR = fileURLToPath(new URL("..", import.meta.url));

let own: ReadonlySet<string> | undefined;

export function ownPackages(): ReadonlySet<string> {
  own ??= new Set(readdirSync(PACKAGES_DIR).filter((name) => name.startsWith("pi-")));

  return own;
}
