import { readFile } from "node:fs/promises";
import { vi } from "vitest";
import { z } from "zod";

export type StderrOptions = {
  readonly isTTY?: boolean;
  readonly writeError?: Error;
};

export async function withStderr<T>(
  run: (writes: ReadonlyArray<string>) => Promise<T>,
  { isTTY, writeError }: StderrOptions = {},
): Promise<T> {
  const stderr = process.stderr;
  const saved = Object.getOwnPropertyDescriptor(stderr, "isTTY");
  const writes: Array<string> = [];
  const spy = vi.spyOn(stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    if (writeError !== undefined) {
      throw writeError;
    }
    return true;
  });
  try {
    Object.defineProperty(stderr, "isTTY", { value: isTTY, configurable: true });
    return await run(writes);
  } finally {
    spy.mockRestore();
    if (saved === undefined) {
      Reflect.deleteProperty(stderr, "isTTY");
    } else {
      Object.defineProperty(stderr, "isTTY", saved);
    }
  }
}

export async function readDiagnosticRows(path: string) {
  const text = await readFile(path, "utf8");
  const lines = text.split("\n");
  if (lines.pop() !== "") {
    throw new Error("test fixture: diagnostic file did not end with a newline");
  }
  return lines.map((line) => z.json().parse(JSON.parse(line)));
}
