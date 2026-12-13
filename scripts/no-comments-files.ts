import { basename, extname } from "node:path";

type CommentKind = "rust" | "hash" | "python" | "yaml" | "json";

const LICENSE_HEADER = /^\s*(?:\*\s*)*(?:SPDX-License-Identifier:|@license\b|Copyright\b)/mu;
const BARE_URL = /^https?:\/\/\S+$/u;
const TODO_MARKER = /\b(?:TODO|FIXME|XXX)\b/u;
const URL_IN_TEXT = /https?:\/\/\S+/u;
const HAS_REASON = /\s--\s+\S/u;
const RUST_SAFETY = /^\s*SAFETY:\s+\S/u;
const SHA_PIN_TAG = /^\s*-?\s*uses:\s+\S+@[0-9a-f]{40}\s+#\s+v?\d+(?:\.\d+)*(?:-[\w.-]+)?\s*$/u;
const RENOVATE_DIRECTIVE = /^\s*renovate:\s+datasource=\S+/u;
const SHELLCHECK_DISABLE = /^\s*shellcheck\s+disable=/u;
const SHELLCHECK_DISABLE_SCOPED = /^\s*shellcheck\s+disable=SC\d+(?:,SC\d+)*\b/u;
const SHELLCHECK_OTHER = /^\s*shellcheck\s+(?:source|shell|source-path)=\S+\s*$/u;
const PYTHON_NOQA = /^\s*noqa\b/u;
const PYTHON_NOQA_SCOPED = /^\s*noqa:\s*[A-Z]+\d+(?:,\s*[A-Z]+\d+)*\b/u;
const PYTHON_TYPE_IGNORE = /^\s*type:\s*ignore\b/u;
const PYTHON_TYPE_IGNORE_SCOPED = /^\s*type:\s*ignore\[[\w-]+(?:,\s*[\w-]+)*\]/u;
const HASH_EXTENSIONS = new Set([".sh", ".toml", ".nix", ".ini"]);
const YAML_EXTENSIONS = new Set([".yml", ".yaml"]);
const JSON_EXTENSIONS = new Set([".json", ".jsonc"]);

const TODO_MESSAGE =
  "TODO/FIXME/XXX comments without an issue URL are banned. Track the work in an issue and link it with a bare `https://...` URL, or fix it now.";

const RUST_COMMENT_MESSAGE =
  "Plain Rust comments are banned. Express the point in code, types, tests, or public API `///` doc comments; or use a bare issue/RFC URL (`// https://...`).";

const HASH_COMMENT_MESSAGE =
  "Comments are banned: they go stale and agents copy them. Express the point in code, structure, or tests, or replace the comment with a bare issue/RFC URL (`# https://...`).";

const JSON_COMMENT_MESSAGE =
  "Comments are banned in JSON/JSONC files. Express the constraint in schema, code, or tests, or use a bare issue/RFC URL (`// https://...`).";

const UNSCOPED_SUPPRESSION_MESSAGE =
  "Suppressions must name a specific rule or error code and append ` -- <reason>`.";

const MISSING_REASON_MESSAGE =
  "Suppressions need a reason: append ` -- <why this rule is wrong here>`.";

function commentKindFor(filePath: string): CommentKind | undefined {
  const name = basename(filePath);
  if (name === "package-lock.json") {
    return undefined;
  }
  if (name === "Dockerfile" || name.endsWith(".Dockerfile")) {
    return "hash";
  }
  const extension = extname(name);
  if (extension === ".rs") {
    return "rust";
  }
  if (extension === ".py") {
    return "python";
  }
  if (YAML_EXTENSIONS.has(extension)) {
    return "yaml";
  }
  if (HASH_EXTENSIONS.has(extension)) {
    return "hash";
  }
  if (JSON_EXTENSIONS.has(extension)) {
    return "json";
  }
  return undefined;
}

function hasTodoWithoutLink(text: string): boolean {
  return TODO_MARKER.test(text) && !URL_IN_TEXT.test(text);
}

function isBareUrlOrLicense(text: string): boolean {
  const stripped = text.replace(/^\s*\*?/u, "").trim();
  return BARE_URL.test(stripped) || LICENSE_HEADER.test(text);
}

function validateSuppressionDirective(
  text: string,
  kind: "hash" | "python" | "yaml",
): string | undefined {
  if (SHELLCHECK_DISABLE.test(text)) {
    if (!SHELLCHECK_DISABLE_SCOPED.test(text)) {
      return UNSCOPED_SUPPRESSION_MESSAGE;
    }
    return HAS_REASON.test(text) ? undefined : MISSING_REASON_MESSAGE;
  }
  if (kind === "python" && PYTHON_NOQA.test(text)) {
    if (!PYTHON_NOQA_SCOPED.test(text)) {
      return UNSCOPED_SUPPRESSION_MESSAGE;
    }
    return HAS_REASON.test(text) ? undefined : MISSING_REASON_MESSAGE;
  }
  if (kind === "python" && PYTHON_TYPE_IGNORE.test(text)) {
    if (!PYTHON_TYPE_IGNORE_SCOPED.test(text)) {
      return UNSCOPED_SUPPRESSION_MESSAGE;
    }
    return HAS_REASON.test(text) ? undefined : MISSING_REASON_MESSAGE;
  }
  return undefined;
}

function isAllowedHashComment(
  text: string,
  line: string,
  lineNumber: number,
  kind: "hash" | "python" | "yaml",
): boolean {
  if (lineNumber === 1 && line.startsWith("#!")) {
    return true;
  }
  if (isBareUrlOrLicense(text)) {
    return true;
  }
  if (kind === "yaml" && (SHA_PIN_TAG.test(line) || RENOVATE_DIRECTIVE.test(text))) {
    return true;
  }
  if (SHELLCHECK_OTHER.test(text)) {
    return true;
  }
  if (SHELLCHECK_DISABLE_SCOPED.test(text) && HAS_REASON.test(text)) {
    return true;
  }
  if (
    kind === "python" &&
    (PYTHON_NOQA_SCOPED.test(text) || PYTHON_TYPE_IGNORE_SCOPED.test(text)) &&
    HAS_REASON.test(text)
  ) {
    return true;
  }
  return false;
}

function checkHashCommentText(
  filePath: string,
  lineNumber: number,
  line: string,
  text: string,
  kind: "hash" | "python" | "yaml",
): string | undefined {
  const suppressionError = validateSuppressionDirective(text, kind);
  if (suppressionError !== undefined) {
    return `${filePath}:${lineNumber}: ${suppressionError}`;
  }
  if (hasTodoWithoutLink(text)) {
    return `${filePath}:${lineNumber}: ${TODO_MESSAGE}`;
  }
  if (isAllowedHashComment(text, line, lineNumber, kind)) {
    return undefined;
  }
  return `${filePath}:${lineNumber}: ${HASH_COMMENT_MESSAGE}`;
}

function scanHashCommentIndex(
  line: string,
  kind: "hash" | "python" | "yaml",
  inTripleQuote: string | undefined,
) {
  let quote: string | undefined = inTripleQuote;
  let triple = inTripleQuote !== undefined;

  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (triple && quote !== undefined) {
      if (ch === "\\" && quote !== "''") {
        index += 1;
        continue;
      }
      if (line.startsWith(quote, index)) {
        index += quote.length - 1;
        quote = undefined;
        triple = false;
      }
      continue;
    }

    if (quote !== undefined) {
      if (ch === "\\" && quote === '"') {
        index += 1;
        continue;
      }
      if (ch === "\\" && kind === "python" && quote === "'") {
        index += 1;
        continue;
      }
      if (ch === quote) {
        quote = undefined;
      }
      continue;
    }

    if (kind === "python" && (line.startsWith('"""', index) || line.startsWith("'''", index))) {
      quote = line.slice(index, index + 3);
      triple = true;
      index += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const previous = index === 0 ? " " : (line[index - 1] ?? " ");
      const canOpenQuote =
        kind === "python" || ch === '"' || index === 0 || /[\s:,[\]{=(]/u.test(previous);
      if (canOpenQuote) {
        quote = ch;
      }
      continue;
    }

    if (ch === "#") {
      const previous = index === 0 ? " " : (line[index - 1] ?? " ");
      const startsComment = kind === "python" || index === 0 || /\s/u.test(previous);
      if (startsComment) {
        return { commentIndex: index, nextTripleQuote: undefined };
      }
    }
  }

  return { commentIndex: -1, nextTripleQuote: triple ? quote : undefined };
}

function checkHashComments(
  filePath: string,
  content: string,
  kind: "hash" | "python" | "yaml",
): Array<string> {
  const lines = content.split("\n");
  const problems: Array<string> = [];
  let tripleQuote: string | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const lineNumber = index + 1;
    if (lineNumber === 1 && line.startsWith("#!")) {
      continue;
    }
    const scan = scanHashCommentIndex(line, kind, tripleQuote);
    tripleQuote = scan.nextTripleQuote;
    if (scan.commentIndex !== -1) {
      const text = line.slice(scan.commentIndex + 1);
      const failure = checkHashCommentText(filePath, lineNumber, line, text, kind);
      if (failure !== undefined) {
        problems.push(failure);
      }
    }
  }

  return problems;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/u.test(ch);
}

function matchRustRawString(content: string, index: number) {
  const prev = index > 0 ? content[index - 1] : undefined;
  if (isIdentChar(prev)) {
    return undefined;
  }
  let cursor = index;
  if (content.startsWith("br", cursor) || content.startsWith("cr", cursor)) {
    cursor += 2;
  } else if (content[cursor] === "r") {
    cursor += 1;
  } else {
    return undefined;
  }
  let hashes = 0;
  while (content[cursor] === "#") {
    hashes += 1;
    cursor += 1;
  }
  if (content[cursor] === '"') {
    return { hashes, bodyStart: cursor + 1 };
  }
  return undefined;
}

function skipRustRawString(content: string, bodyStart: number, hashes: number) {
  const closing = `"${"#".repeat(hashes)}`;
  let newlines = 0;
  for (let cursor = bodyStart; cursor < content.length; cursor += 1) {
    if (content[cursor] === "\n") {
      newlines += 1;
    }
    if (content.startsWith(closing, cursor)) {
      return { nextIndex: cursor + closing.length, newlines };
    }
  }
  return { nextIndex: content.length, newlines };
}

function skipDoubleQuotedString(content: string, start: number) {
  let newlines = 0;
  for (let cursor = start + 1; cursor < content.length; cursor += 1) {
    const ch = content[cursor];
    if (ch === "\\") {
      if (content[cursor + 1] === "\n") {
        newlines += 1;
      }
      cursor += 1;
      continue;
    }
    if (ch === "\n") {
      newlines += 1;
    }
    if (ch === '"') {
      return { nextIndex: cursor + 1, newlines };
    }
  }
  return { nextIndex: content.length, newlines };
}

function matchRustCharLiteralEnd(content: string, start: number): number | undefined {
  const slice = content.slice(start, start + 16);
  const match = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'/u.exec(slice);
  return match === null ? undefined : start + match[0].length;
}

function skipRustBlockComment(content: string, start: number) {
  let depth = 1;
  let newlines = 0;
  let cursor = start + 2;
  while (cursor < content.length && depth > 0) {
    if (content.startsWith("/*", cursor)) {
      depth += 1;
      cursor += 2;
      continue;
    }
    if (content.startsWith("*/", cursor)) {
      depth -= 1;
      cursor += 2;
      continue;
    }
    if (content[cursor] === "\n") {
      newlines += 1;
    }
    cursor += 1;
  }
  return { nextIndex: cursor, newlines, body: content.slice(start + 2, cursor - 2) };
}

function checkRustLineComment(
  filePath: string,
  lineNumber: number,
  raw: string,
): string | undefined {
  const isDoc = (raw.startsWith("///") && !raw.startsWith("////")) || raw.startsWith("//!");
  const text = isDoc ? raw.slice(3) : raw.slice(2);
  if (hasTodoWithoutLink(text)) {
    return `${filePath}:${lineNumber}: ${TODO_MESSAGE}`;
  }
  if (isDoc || isBareUrlOrLicense(text) || RUST_SAFETY.test(text)) {
    return undefined;
  }
  return `${filePath}:${lineNumber}: ${RUST_COMMENT_MESSAGE}`;
}

function checkRustBlockComment(
  filePath: string,
  lineNumber: number,
  body: string,
): string | undefined {
  const isOuterDoc = body.startsWith("*") && !body.startsWith("**") && body.length > 0;
  const isInnerDoc = body.startsWith("!");
  const isDoc = isOuterDoc || isInnerDoc;
  const text = isDoc ? body.slice(1) : body;
  if (hasTodoWithoutLink(text)) {
    return `${filePath}:${lineNumber}: ${TODO_MESSAGE}`;
  }
  if (isDoc || isBareUrlOrLicense(text)) {
    return undefined;
  }
  return `${filePath}:${lineNumber}: ${RUST_COMMENT_MESSAGE}`;
}

function checkRustComments(filePath: string, content: string): Array<string> {
  const problems: Array<string> = [];
  let lineNumber = 1;
  let cursor = 0;

  while (cursor < content.length) {
    const ch = content[cursor];
    if (ch === "\n") {
      lineNumber += 1;
      cursor += 1;
      continue;
    }

    const rawString = matchRustRawString(content, cursor);
    if (rawString !== undefined) {
      const skipped = skipRustRawString(content, rawString.bodyStart, rawString.hashes);
      lineNumber += skipped.newlines;
      cursor = skipped.nextIndex;
      continue;
    }

    if (ch === '"') {
      const skipped = skipDoubleQuotedString(content, cursor);
      lineNumber += skipped.newlines;
      cursor = skipped.nextIndex;
      continue;
    }

    if (ch === "'") {
      const charEnd = matchRustCharLiteralEnd(content, cursor);
      cursor = charEnd ?? cursor + 1;
      continue;
    }

    if (content.startsWith("//", cursor)) {
      const lineEnd = content.indexOf("\n", cursor);
      const end = lineEnd === -1 ? content.length : lineEnd;
      const failure = checkRustLineComment(filePath, lineNumber, content.slice(cursor, end));
      if (failure !== undefined) {
        problems.push(failure);
      }
      cursor = end;
      continue;
    }

    if (content.startsWith("/*", cursor)) {
      const block = skipRustBlockComment(content, cursor);
      const failure = checkRustBlockComment(filePath, lineNumber, block.body);
      if (failure !== undefined) {
        problems.push(failure);
      }
      lineNumber += block.newlines;
      cursor = block.nextIndex;
      continue;
    }

    cursor += 1;
  }

  return problems;
}

function checkJsonCommentText(
  filePath: string,
  lineNumber: number,
  text: string,
): string | undefined {
  if (hasTodoWithoutLink(text)) {
    return `${filePath}:${lineNumber}: ${TODO_MESSAGE}`;
  }
  if (isBareUrlOrLicense(text)) {
    return undefined;
  }
  return `${filePath}:${lineNumber}: ${JSON_COMMENT_MESSAGE}`;
}

function checkJsonComments(filePath: string, content: string): Array<string> {
  const problems: Array<string> = [];
  let lineNumber = 1;
  let cursor = 0;

  while (cursor < content.length) {
    const ch = content[cursor];
    if (ch === "\n") {
      lineNumber += 1;
      cursor += 1;
      continue;
    }

    if (ch === '"') {
      const skipped = skipDoubleQuotedString(content, cursor);
      lineNumber += skipped.newlines;
      cursor = skipped.nextIndex;
      continue;
    }

    if (content.startsWith("//", cursor)) {
      const lineEnd = content.indexOf("\n", cursor);
      const end = lineEnd === -1 ? content.length : lineEnd;
      const failure = checkJsonCommentText(filePath, lineNumber, content.slice(cursor + 2, end));
      if (failure !== undefined) {
        problems.push(failure);
      }
      cursor = end;
      continue;
    }

    if (content.startsWith("/*", cursor)) {
      const end = content.indexOf("*/", cursor + 2);
      const bodyEnd = end === -1 ? content.length : end;
      const body = content.slice(cursor + 2, bodyEnd);
      const failure = checkJsonCommentText(filePath, lineNumber, body);
      if (failure !== undefined) {
        problems.push(failure);
      }
      lineNumber += body.split("\n").length - 1;
      cursor = end === -1 ? content.length : end + 2;
      continue;
    }

    cursor += 1;
  }

  return problems;
}

export function checkFileComments(filePath: string, content: string): Array<string> {
  const kind = commentKindFor(filePath);
  if (kind === undefined) {
    return [];
  }
  if (kind === "rust") {
    return checkRustComments(filePath, content);
  }
  if (kind === "json") {
    return checkJsonComments(filePath, content);
  }
  return checkHashComments(filePath, content, kind);
}
