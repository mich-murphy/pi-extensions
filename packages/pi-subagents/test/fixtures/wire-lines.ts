export async function* wireLines(stream: NodeJS.ReadableStream) {
  stream.setEncoding("utf8");
  let buffer = "";
  for await (const chunk of stream) {
    if (typeof chunk !== "string") {
      throw new TypeError("Fixture input is not UTF-8");
    }
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    yield* lines;
  }
}
