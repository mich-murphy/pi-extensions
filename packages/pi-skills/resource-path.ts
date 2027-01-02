import { isAbsolute, relative, resolve, sep } from "node:path";
import { Brand, Schema } from "effect";

export type ResourcePath = Brand.Branded<string, "ResourcePath">;

const brandPath = Brand.nominal<ResourcePath>();
const pathWithoutNul = Schema.String.check(Schema.makeFilter((path) => !path.includes("\0")));

export function resourcePathId(path: string, cwd: string = sep): ResourcePath {
  return brandPath(pathWithoutNul.make(resolve(cwd, path)));
}

export function parseResourcePath(path: string): ResourcePath | undefined {
  return isAbsolute(path) && !path.includes("\0") ? resourcePathId(path) : undefined;
}

export function pathIsInsideOrEqual(path: string, parent: string): boolean {
  const difference = relative(parent, path);

  return difference !== ".." && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}
