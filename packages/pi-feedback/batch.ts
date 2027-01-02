import { dirname } from "node:path";
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import { isOneOf } from "../shared/is-one-of.ts";
import type { ToolSource } from "./owner.ts";
import { mentions } from "./path-start.ts";

const READ_ONLY_BUILTINS = new Set(["read", "ls", "grep", "find"] as const);
const MISSING_PATH = /ENOENT|no such file|not found|does not exist|cannot find/iu;
const ABSOLUTE_PATH = /(?<![\w/~.])\/[^\s'"`,;:()[\]{}<>]+/gu;
const MIN_DIRECTORY_DEPTH = 2;

export type BatchCall = { readonly id: string; readonly name: string; readonly args: JsonObject };

export function isReadOnlyTool(tool: ToolSource | undefined): boolean {
  if (tool === undefined) {
    return false;
  }

  return (
    tool.annotations?.readOnlyHint === true ||
    (tool.sourceInfo.source === "builtin" && isOneOf(READ_ONLY_BUILTINS, tool.name))
  );
}

function* stringsIn(value: JsonValue): Generator<string> {
  if (typeof value === "string") {
    yield value;
  } else if (typeof value === "object" && value !== null) {
    for (const item of Object.values<JsonValue>(value)) {
      yield* stringsIn(item);
    }
  }
}

function pathsIn(texts: ReadonlyArray<string>): Array<string> {
  return texts.flatMap((text) =>
    [...text.matchAll(ABSOLUTE_PATH)].map((match) => match[0].replace(/(?<!\.)\.+$/u, "")),
  );
}

function deepEnough(directory: string): boolean {
  return directory.split("/").filter((segment) => segment !== "").length >= MIN_DIRECTORY_DEPTH;
}

export function isParallelBatch(
  failing: BatchCall,
  error: string,
  batch: ReadonlyArray<BatchCall>,
  readOnly: (name: string) => boolean,
): boolean {
  if (!MISSING_PATH.test(error)) {
    return false;
  }

  const writers = batch
    .filter((call) => call.id !== failing.id && !readOnly(call.name))
    .flatMap((call) => [...stringsIn(call.args)]);

  return pathsIn([error, ...stringsIn(failing.args)]).some((path) => {
    const directory = dirname(path);

    return writers.some(
      (text) => mentions(text, path) || (deepEnough(directory) && mentions(text, directory)),
    );
  });
}
