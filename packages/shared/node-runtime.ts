export function nodeEvenWhenPiIsBunCompiled(): string {
  return process.versions.bun === undefined ? process.execPath : "node";
}
