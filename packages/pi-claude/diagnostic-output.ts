import process from "node:process";
import { Result } from "effect";

export function writeRedirectedDiagnostic(line: string): void {
  if (process.stderr.isTTY) {
    return;
  }

  Result.try(() => process.stderr.write(line));
}
