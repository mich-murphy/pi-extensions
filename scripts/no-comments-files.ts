import { basename, extname } from "node:path";

type CommentKind = "rust" | "hash" | "python" | "yaml" | "json";
type HashKind = "hash" | "python" | "yaml";

const LICENSE_HEADER = /^\s*(?:\*\s*)*(?:SPDX-License-Identifier:|@license\b|Copyright\b)/mu;
const BARE_URL = /^https?:\/\/\S+$/u;
const TODO_MARKER = /\b(?:TODO|FIXME|XXX)\b/u;
const URL_IN_TEXT = /https?:\/\/\S+/u;
const HAS_REASON = /\s--\s+\S/u;
const RUST_SAFETY = /^\s*SAFETY:\s+\S/u;
const SHA_PIN_TAG = /^\s*-?\s*uses:\s+\S+@[0-9a-f]{40}\s+#\s+v?\d+(?:\.\d+)*(?:-[\w.-]+)?\s*$/u;
const RENOVATE_DIRECTIVE = /^\s*renovate:\s+datasource=\S+/u;
const SHELLCHECK_OTHER = /^\s*shellcheck\s+(?:source|shell|source-path)=\S+\s*$/u;
const HASH_EXTENSIONS = new Set([".sh", ".toml", ".nix", ".ini"]);
const YAML_EXTENSIONS = new Set([".yml", ".yaml"]);
const JSON_EXTENSIONS = new Set([".json", ".jsonc"]);

type SuppressionRule = {
  readonly kinds: ReadonlySet<HashKind>;
  readonly detect: RegExp;
  readonly scoped: RegExp;
};

const SUPPRESSION_RULES: ReadonlyArray<SuppressionRule> = [
  {
    kinds: new Set(["hash", "python", "yaml"]),
    detect: /^\s*shellcheck\s+disable=/u,
    scoped: /^\s*shellcheck\s+disable=SC\d+(?:,SC\d+)*\b/u,
  },
  {
    kinds: new Set(["python"]),
    detect: /^\s*noqa\b/u,
    scoped: /^\s*noqa:\s*[A-Z]+\d+(?:,\s*[A-Z]+\d+)*\b/u,
  },
  {
    kinds: new Set(["python"]),
    detect: /^\s*type:\s*ignore\b/u,
    scoped: /^\s*type:\s*ignore\[[\w-]+(?:,\s*[\w-]+)*\]/u,
  },
];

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

function matchingSuppressionRule(text: string, kind: HashKind): SuppressionRule | undefined {
  return SUPPRESSION_RULES.find((rule) => rule.kinds.has(kind) && rule.detect.test(text));
}

function validateSuppressionDirective(text: string, kind: HashKind): string | undefined {
  const rule = matchingSuppressionRule(text, kind);
  if (rule === undefined) {
    return undefined;
  }
  if (!rule.scoped.test(text)) {
    return UNSCOPED_SUPPRESSION_MESSAGE;
  }
  return HAS_REASON.test(text) ? undefined : MISSING_REASON_MESSAGE;
}

function isValidSuppressionDirective(text: string, kind: HashKind): boolean {
  const rule = matchingSuppressionRule(text, kind);
  return rule !== undefined && rule.scoped.test(text) && HAS_REASON.test(text);
}

function isAllowedHashComment(
  text: string,
  line: string,
  lineNumber: number,
  kind: HashKind,
): boolean {
  if (lineNumber === 1 && line.startsWith("#!")) {
    return true;
  }
  if (isBareUrlOrLicense(text) || SHELLCHECK_OTHER.test(text)) {
    return true;
  }
  if (kind === "yaml" && (SHA_PIN_TAG.test(line) || RENOVATE_DIRECTIVE.test(text))) {
    return true;
  }
  return isValidSuppressionDirective(text, kind);
}

function checkHashCommentText(
  filePath: string,
  lineNumber: number,
  line: string,
  text: string,
  kind: HashKind,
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

function consumeTripleQuote(line: string, start: number, delimiter: string): number {
  for (let index = start; index < line.length; index += 1) {
    if (line[index] === "\\") {
      index += 1;
      continue;
    }
    if (line.startsWith(delimiter, index)) {
      return index + delimiter.length;
    }
  }
  return -1;
}

function consumeSingleLineQuote(
  line: string,
  start: number,
  quote: string,
  allowEscape: boolean,
): number {
  for (let index = start + 1; index < line.length; index += 1) {
    if (allowEscape && line[index] === "\\") {
      index += 1;
      continue;
    }
    if (line[index] === quote) {
      return index + 1;
    }
  }
  return line.length;
}

function canOpenQuote(line: string, index: number, ch: string, kind: HashKind): boolean {
  if (kind === "python" || ch === '"' || index === 0) {
    return true;
  }
  return /[\s:,[\]{=(]/u.test(line[index - 1] ?? "");
}

function startsHashComment(line: string, index: number, kind: HashKind): boolean {
  if (kind === "python" || index === 0) {
    return true;
  }
  return /\s/u.test(line[index - 1] ?? " ");
}

function tripleQuoteAt(line: string, index: number, kind: HashKind): string | undefined {
  if (kind !== "python") {
    return undefined;
  }
  if (line.startsWith('"""', index)) {
    return '"""';
  }
  return line.startsWith("'''", index) ? "'''" : undefined;
}

function stepTripleQuote(line: string, index: number, triple: string) {
  const after = consumeTripleQuote(line, index + 3, triple);
  return after === -1
    ? { done: true, commentIndex: -1, nextTripleQuote: triple, nextIndex: line.length }
    : { done: false, commentIndex: -1, nextTripleQuote: undefined, nextIndex: after };
}

function stepHashChar(line: string, index: number, kind: HashKind) {
  const triple = tripleQuoteAt(line, index, kind);
  if (triple !== undefined) {
    return stepTripleQuote(line, index, triple);
  }
  const ch = line[index] ?? "";
  if ((ch === '"' || ch === "'") && canOpenQuote(line, index, ch, kind)) {
    const after = consumeSingleLineQuote(line, index, ch, ch === '"' || kind === "python");
    return { done: false, commentIndex: -1, nextTripleQuote: undefined, nextIndex: after };
  }
  if (ch === "#" && startsHashComment(line, index, kind)) {
    return { done: true, commentIndex: index, nextTripleQuote: undefined, nextIndex: line.length };
  }
  return { done: false, commentIndex: -1, nextTripleQuote: undefined, nextIndex: index + 1 };
}

function scanHashCommentIndex(line: string, kind: HashKind, inTripleQuote: string | undefined) {
  let index = 0;
  if (inTripleQuote !== undefined) {
    const after = consumeTripleQuote(line, 0, inTripleQuote);
    if (after === -1) {
      return { commentIndex: -1, nextTripleQuote: inTripleQuote };
    }
    index = after;
  }

  while (index < line.length) {
    const step = stepHashChar(line, index, kind);
    if (step.done) {
      return { commentIndex: step.commentIndex, nextTripleQuote: step.nextTripleQuote };
    }
    index = step.nextIndex;
  }

  return { commentIndex: -1, nextTripleQuote: undefined };
}

function checkHashComments(filePath: string, content: string, kind: HashKind): Array<string> {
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
      const failure = checkHashCommentText(
        filePath,
        lineNumber,
        line,
        line.slice(scan.commentIndex + 1),
        kind,
      );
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
  if (isIdentChar(index > 0 ? content[index - 1] : undefined)) {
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
  return content[cursor] === '"' ? { hashes, bodyStart: cursor + 1 } : undefined;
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
  const match = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'/u.exec(
    content.slice(start, start + 16),
  );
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
  const isDoc = isOuterDoc || body.startsWith("!");
  const text = isDoc ? body.slice(1) : body;
  if (hasTodoWithoutLink(text)) {
    return `${filePath}:${lineNumber}: ${TODO_MESSAGE}`;
  }
  if (isDoc || isBareUrlOrLicense(text)) {
    return undefined;
  }
  return `${filePath}:${lineNumber}: ${RUST_COMMENT_MESSAGE}`;
}

function stepRustToken(content: string, cursor: number, lineNumber: number, filePath: string) {
  const rawString = matchRustRawString(content, cursor);
  if (rawString !== undefined) {
    const skipped = skipRustRawString(content, rawString.bodyStart, rawString.hashes);
    return { nextIndex: skipped.nextIndex, newlines: skipped.newlines, failure: undefined };
  }
  if (content[cursor] === '"') {
    const skipped = skipDoubleQuotedString(content, cursor);
    return { nextIndex: skipped.nextIndex, newlines: skipped.newlines, failure: undefined };
  }
  if (content[cursor] === "'") {
    const charEnd = matchRustCharLiteralEnd(content, cursor);
    return { nextIndex: charEnd ?? cursor + 1, newlines: 0, failure: undefined };
  }
  if (content.startsWith("//", cursor)) {
    const lineEnd = content.indexOf("\n", cursor);
    const end = lineEnd === -1 ? content.length : lineEnd;
    return {
      nextIndex: end,
      newlines: 0,
      failure: checkRustLineComment(filePath, lineNumber, content.slice(cursor, end)),
    };
  }
  if (content.startsWith("/*", cursor)) {
    const block = skipRustBlockComment(content, cursor);
    return {
      nextIndex: block.nextIndex,
      newlines: block.newlines,
      failure: checkRustBlockComment(filePath, lineNumber, block.body),
    };
  }
  return { nextIndex: cursor + 1, newlines: content[cursor] === "\n" ? 1 : 0, failure: undefined };
}

function checkRustComments(filePath: string, content: string): Array<string> {
  const problems: Array<string> = [];
  let lineNumber = 1;
  let cursor = 0;

  while (cursor < content.length) {
    const step = stepRustToken(content, cursor, lineNumber, filePath);
    if (step.failure !== undefined) {
      problems.push(step.failure);
    }
    lineNumber += step.newlines;
    cursor = step.nextIndex;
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

function stepJsonToken(content: string, cursor: number, lineNumber: number, filePath: string) {
  if (content[cursor] === '"') {
    const skipped = skipDoubleQuotedString(content, cursor);
    return { nextIndex: skipped.nextIndex, newlines: skipped.newlines, failure: undefined };
  }
  if (content.startsWith("//", cursor)) {
    const lineEnd = content.indexOf("\n", cursor);
    const end = lineEnd === -1 ? content.length : lineEnd;
    return {
      nextIndex: end,
      newlines: 0,
      failure: checkJsonCommentText(filePath, lineNumber, content.slice(cursor + 2, end)),
    };
  }
  if (content.startsWith("/*", cursor)) {
    const end = content.indexOf("*/", cursor + 2);
    const body = content.slice(cursor + 2, end === -1 ? content.length : end);
    return {
      nextIndex: end === -1 ? content.length : end + 2,
      newlines: body.split("\n").length - 1,
      failure: checkJsonCommentText(filePath, lineNumber, body),
    };
  }
  return { nextIndex: cursor + 1, newlines: content[cursor] === "\n" ? 1 : 0, failure: undefined };
}

function checkJsonComments(filePath: string, content: string): Array<string> {
  const problems: Array<string> = [];
  let lineNumber = 1;
  let cursor = 0;

  while (cursor < content.length) {
    const step = stepJsonToken(content, cursor, lineNumber, filePath);
    if (step.failure !== undefined) {
      problems.push(step.failure);
    }
    lineNumber += step.newlines;
    cursor = step.nextIndex;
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
