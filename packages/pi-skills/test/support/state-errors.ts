import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
import { Result } from "effect";
import { vi } from "vitest";
import { resourcePathId } from "../../resource-path.ts";
import { ToggleStateFile } from "../../state.ts";
import type { ToggleStateResult } from "../../state.ts";

export function unavailableState(
  operation: "load" | "update",
  path: string,
  code: string,
  cause = new Error("injected filesystem failure"),
) {
  const error = Object.assign(cause, { code, syscall: operation === "load" ? "open" : "mkdir" });
  const store = new ToggleStateFile(path);
  using scope = new DisposableStack();
  scope.defer(syncBuiltinESMExports);
  const read = fs.readFileSync;
  const mkdir = fs.mkdirSync;
  scope.use(
    vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (operation === "load" && file === path) {
        throw error;
      }
      return read(file, options);
    }),
  );
  scope.use(
    vi.spyOn(fs, "mkdirSync").mockImplementation((directory, options) => {
      if (operation === "update" && directory === dirname(path)) {
        throw error;
      }
      return mkdir(directory, options);
    }),
  );
  syncBuiltinESMExports();
  const failure = stateFailure(
    operation === "load" ? store.load() : store.set(resourcePathId("/unused.md", "/"), "disabled"),
  );
  if (failure._tag !== "ToggleStateUnavailable") {
    throw new Error("Expected unavailable state");
  }
  return failure;
}

export function stateFailure(result: ToggleStateResult) {
  if (Result.isSuccess(result)) {
    throw new Error("Expected state operation to fail");
  }
  return result.failure;
}

export function readStateFixture(path: string, bytes: string) {
  const read = fs.readFileSync;
  using scope = new DisposableStack();
  scope.defer(syncBuiltinESMExports);
  scope.use(
    vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      return file === path ? bytes : read(file, options);
    }),
  );
  syncBuiltinESMExports();
  return stateFailure(new ToggleStateFile(path).load());
}
