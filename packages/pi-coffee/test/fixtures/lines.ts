import type { Readable } from "node:stream";

export function readLines(input: Readable, receive: (line: string) => void): void {
  let partial = "";
  input.setEncoding("utf8").on("data", (text: string) => {
    const lines = `${partial}${text}`.split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      receive(line);
    }
  });
}
