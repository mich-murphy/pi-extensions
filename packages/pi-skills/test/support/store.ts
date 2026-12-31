import { Result } from "effect";
import { resourcePathId } from "../../resource-path.ts";
import type { ToggleOverrides, ToggleValue } from "../../resources.ts";
import type { ToggleStateError, ToggleStateResult, ToggleStateStore } from "../../state.ts";

export function overrides(
  files: ReadonlyArray<readonly [string, ToggleValue]> = [],
  repositories: ToggleOverrides["repositories"] = new Map(),
): ToggleOverrides {
  return {
    files: new Map(files.map(([path, value]) => [resourcePathId(path, "/"), value])),
    repositories,
  };
}

export type StateWrite = Parameters<ToggleStateStore["set"]>;

export class MemoryStore implements ToggleStateStore {
  reads = 0;
  readonly writes: Array<StateWrite> = [];
  loadError: ToggleStateError | undefined;
  updateError: ToggleStateError | undefined;
  onWrite: ((write: StateWrite, current: ToggleOverrides) => ToggleStateResult) | undefined;

  state: ToggleOverrides;

  constructor(state = overrides()) {
    this.state = state;
  }

  load(): ToggleStateResult {
    this.reads += 1;
    return this.loadError ? Result.fail(this.loadError) : Result.succeed(this.state);
  }

  set(...write: StateWrite): ToggleStateResult {
    this.writes.push(write);
    if (this.updateError) {
      return Result.fail(this.updateError);
    }
    const result = this.onWrite?.(write, this.state) ?? this.setAbsolute(...write);
    if (Result.isSuccess(result)) {
      this.state = result.success;
    }
    return result;
  }

  private setAbsolute(id: StateWrite[0], value: StateWrite[1]): ToggleStateResult {
    const files = new Map(this.state.files);
    if (value === "default") {
      files.delete(id);
    } else {
      files.set(id, value);
    }
    return Result.succeed({ files, repositories: this.state.repositories });
  }
}
