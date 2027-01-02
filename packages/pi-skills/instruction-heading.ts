import { open } from "node:fs/promises";
import { basename } from "node:path";

export function instructionHeading(content: string, path: string): string {
  let previous = "";

  for (const line of proseLines(content)) {
    const atx = /^ {0,3}#{1,6}[\t ]+(?<heading>.+?)(?:[\t ]#+)?[\t ]*$/u.exec(line)?.groups
      ?.heading;

    const setext = previous !== "" && /^ {0,3}(?:=+|-+)[\t ]*$/u.test(line);
    const title = atx ?? (setext ? previous : undefined);

    if (title !== undefined) {
      const heading = printable(title);

      if (heading !== "") {
        return distinctHeading(heading, path);
      }

      previous = "";
      continue;
    }

    previous = /^\S/u.test(line) ? line : "";
  }

  return "";
}

function printable(text: string): string {
  return text.replaceAll(/\p{Cc}|\p{Bidi_Control}/gu, " ").trim();
}

function withoutFrontmatter(content: string): ReadonlyArray<string> {
  const lines = content.replace(/^\uFEFF/u, "").split(/\r\n|[\r\n]/u);

  if (lines[0] !== "---") {
    return lines;
  }

  const body = lines.slice(1);
  const end = body.findIndex((line) => /^(?:---|\.\.\.)\s*$/u.test(line));

  return body.slice(end < 0 ? body.length : end + 1);
}

function* proseLines(content: string): Generator<string> {
  let fence = "";
  let comment = false;

  for (const line of withoutFrontmatter(content)) {
    if (comment || line.includes("<!--")) {
      comment = !line.includes("-->");
      yield "";
      continue;
    }

    const marker = /^ {0,3}(?<fence>`{3,}|~{3,})/u.exec(line)?.groups?.fence;

    if (marker !== undefined) {
      if (fence === "") {
        fence = marker;
      } else if (marker.codePointAt(0) === fence.codePointAt(0) && marker.length >= fence.length) {
        fence = "";
      }

      yield "";
      continue;
    }

    if (fence === "") {
      yield line;
    }
  }
}

function distinctHeading(heading: string, path: string): string {
  return heading.toLowerCase() === basename(path).toLowerCase() ? "" : heading;
}

export async function readInstructionHeading(path: string): Promise<string> {
  try {
    const file = await open(path, "r");

    try {
      const buffer = Buffer.alloc(65_536);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);

      return instructionHeading(buffer.toString("utf8", 0, bytesRead), path);
    } finally {
      await file.close();
    }
  } catch {
    return "";
  }
}
