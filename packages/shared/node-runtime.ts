export type NodeRuntime = {
  readonly executable: string;
  readonly env: Readonly<Record<string, string>>;
};

export function nodeEvenWhenPiIsBunCompiled(): NodeRuntime {
  return {
    executable: process.execPath,
    env: process.versions.bun === undefined ? {} : { BUN_BE_BUN: "1" },
  };
}
