import type {
  ImageContent,
  JsonValue,
  TextContent,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { Option, Schema } from "effect";
import { hasExecutableCat } from "./output-safety-shell";

export type SuspiciousOutputKind = "binary" | "base64";

const MIN_SUSPICIOUS_CHARACTERS = 4096;
const BASE64_ALPHABET = /^[A-Za-z0-9+/]+={0,2}$/u;

const OUTSIDE_BASE64_TEXT = /[^A-Za-z0-9+/=\s]/u;

const BASH_STATUS_SUFFIX =
  /(?:^|\n\n)(?<status>Command (?:exited with code \d{1,10}|timed out after [\d.]{1,20} seconds(?:\. The shell exited with code (?:\d{1,10}|null) after [\d.]{1,20} seconds, but background processes it started kept writing output until the timeout\.)?|aborted|terminated without an exit code))$/u;

const BASH_TRUNCATION_NOTICE = /\n\n\[Showing (?:last|lines) [^\n]*\]\s*$/u;

const REPLACEMENT_CHARACTER = 65_533;
const BEL = 7;
const TAB = 9;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;
const ESCAPE_CODE = 27;
const BACKSLASH = 92;
const LEFT_BRACKET = 91;
const RIGHT_BRACKET = 93;
const ESCAPE = "\u001B";
const CHARSET_DESIGNATORS = new Set([40, 41, 42, 43, 45, 46, 47]);
const SINGLE_BYTE_ESCAPES = new Set([55, 56, 61, 62, 68, 69, 72, 77, 99]);

const BashStructuredOutput = Schema.Struct({
  output: Schema.String,
  truncated: Schema.Boolean,
  full_output_path: Schema.optionalKey(Schema.String),
  full_output_error: Schema.optionalKey(Schema.String),
  exit_code: Schema.Number,
  wall_time_seconds: Schema.Number,
});

type BashStructuredOutput = typeof BashStructuredOutput.Type;
const decodeBashStructuredOutput = Schema.decodeUnknownOption(BashStructuredOutput);

type QuarantineStatus = {
  readonly exitCode?: number;
  readonly wallTimeSeconds?: number;
  readonly suffix?: string | undefined;
};

function isControlUnit(code: number): boolean {
  if (code < 32) {
    return code !== TAB && code !== LINE_FEED && code !== CARRIAGE_RETURN;
  }

  return code === REPLACEMENT_CHARACTER;
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function advanceWhileInRange(text: string, start: number, min: number, max: number): number {
  let index = start;

  while (index < text.length) {
    const code = text.codePointAt(index);

    if (code === undefined || code < min || code > max) {
      return index;
    }

    index += 1;
  }

  return index;
}

function csiEscapeEnd(text: string, start: number): number | undefined {
  const afterParams = advanceWhileInRange(text, start + 2, 48, 63);
  const afterIntermediates = advanceWhileInRange(text, afterParams, 32, 47);
  const finalCode = text.codePointAt(afterIntermediates);

  return finalCode !== undefined && finalCode >= 64 && finalCode <= 126
    ? afterIntermediates + 1
    : undefined;
}

function oscEscapeEnd(text: string, start: number): number | undefined {
  for (let index = start + 2; index < text.length; index += 1) {
    const code = text.codePointAt(index) ?? 0;

    if (code === BEL) {
      return index + 1;
    }

    if (code === ESCAPE_CODE) {
      return text.codePointAt(index + 1) === BACKSLASH ? index + 2 : undefined;
    }
  }

  return undefined;
}

function ansiEscapeEnd(text: string, start: number): number | undefined {
  const next = text.codePointAt(start + 1);

  if (next === undefined) {
    return undefined;
  }

  if (next === LEFT_BRACKET) {
    return csiEscapeEnd(text, start);
  }

  if (next === RIGHT_BRACKET) {
    return oscEscapeEnd(text, start);
  }

  if (CHARSET_DESIGNATORS.has(next)) {
    const target = text.codePointAt(start + 2);

    return target !== undefined && isAsciiAlnum(target) ? start + 3 : undefined;
  }

  return SINGLE_BYTE_ESCAPES.has(next) ? start + 2 : undefined;
}

function stripAnsiEscapes(text: string): string {
  if (!text.includes(ESCAPE)) {
    return text;
  }

  let output = "";
  let sliceStart = 0;

  for (let index = 0; index < text.length; index += 1) {
    if (text.codePointAt(index) !== ESCAPE_CODE) {
      continue;
    }

    const end = ansiEscapeEnd(text, index);

    if (end !== undefined) {
      output += text.slice(sliceStart, index);
      sliceStart = end;
      index = end - 1;
    }
  }

  return sliceStart === 0 ? text : output + text.slice(sliceStart);
}

function controlCharacterCount(text: string): number {
  let count = 0;

  for (let index = 0; index < text.length; index += 1) {
    if (isControlUnit(text.codePointAt(index) ?? TAB)) {
      count += 1;
    }
  }

  return count;
}

function suspiciousOutputKind(text: string): SuspiciousOutputKind | undefined {
  if (text.length < MIN_SUSPICIOUS_CHARACTERS) {
    return undefined;
  }

  const plain = stripAnsiEscapes(text);
  const controlCharacters = controlCharacterCount(plain);

  if (controlCharacters >= 8 && controlCharacters / text.length >= 0.002) {
    return "binary";
  }

  if (OUTSIDE_BASE64_TEXT.test(plain)) {
    return undefined;
  }

  const compact = plain.replaceAll(/\s/gu, "");

  if (
    compact.length >= 8192 &&
    plain.length > 0 &&
    compact.length / plain.length >= 0.95 &&
    BASE64_ALPHABET.test(compact)
  ) {
    return "base64";
  }

  return undefined;
}

function trailingBashStatus(text: string): string | undefined {
  return BASH_STATUS_SUFFIX.exec(text)?.groups?.status;
}

function quarantineNotice(
  kind: SuspiciousOutputKind,
  characters: number,
  status?: QuarantineStatus,
): string {
  const label = kind === "binary" ? "Binary-like" : "Base64-like";

  const advice =
    kind === "binary"
      ? "If the current Pi tools provide shell access, use available utilities such as file, otool, or strings instead of cat for executables."
      : "If the current Pi tools can save encoded data, write it to a file instead of printing it. Check its type or size if a tool can do so.";

  const count = `${characters.toLocaleString("en-US")} characters`;

  if (status?.exitCode !== undefined) {
    const timing = status.wallTimeSeconds === undefined ? "" : ` (${status.wallTimeSeconds}s)`;

    return `[${label} bash output quarantined by pi-claude and kept out of context (${count}; exit code ${status.exitCode}${timing}). ${advice}]`;
  }

  const notice = `[${label} bash output quarantined by pi-claude and kept out of context (${count}). ${advice}]`;

  return status?.suffix === undefined ? notice : `${notice}\n\n${status.suffix}`;
}

function combineText(content: ReadonlyArray<TextContent | ImageContent>): string {
  return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

type MutableBashStructuredOutput = {
  output: string;
  truncated: boolean;
  full_output_path?: string;
  full_output_error?: string;
  exit_code: number;
  wall_time_seconds: number;
};

function replaceStructuredOutput(structured: BashStructuredOutput, output: string): JsonValue {
  const result: MutableBashStructuredOutput = {
    output,
    truncated: structured.truncated,
    exit_code: structured.exit_code,
    wall_time_seconds: structured.wall_time_seconds,
  };

  if (structured.full_output_path !== undefined) {
    result.full_output_path = structured.full_output_path;
  }

  if (structured.full_output_error !== undefined) {
    result.full_output_error = structured.full_output_error;
  }

  return result;
}

export type SanitizedBashContent = {
  readonly content: Array<TextContent | ImageContent>;
  readonly detected: SuspiciousOutputKind | undefined;
};

export type SanitizedBashToolResult = SanitizedBashContent & {
  readonly structuredContent?: JsonValue;
};

export function sanitizeBashToolResult(
  content: ReadonlyArray<TextContent | ImageContent>,
  structuredContent?: JsonValue,
): SanitizedBashToolResult {
  const structured =
    structuredContent === undefined
      ? undefined
      : Option.getOrUndefined(decodeBashStructuredOutput(structuredContent));

  const combinedText = combineText(content);
  const displayStatus = trailingBashStatus(combinedText);

  const commandOutput = combinedText
    .slice(0, combinedText.length - (displayStatus?.length ?? 0))
    .replace(BASH_TRUNCATION_NOTICE, "");

  const contentKind =
    suspiciousOutputKind(combinedText) ??
    (commandOutput === combinedText ? undefined : suspiciousOutputKind(commandOutput));

  const structuredKind =
    contentKind === undefined && structured !== undefined
      ? suspiciousOutputKind(structured.output)
      : undefined;

  const detected = contentKind ?? structuredKind;

  if (detected === undefined) {
    return { content: [...content], detected: undefined };
  }

  const characters =
    contentKind !== undefined || structured === undefined
      ? combinedText.length
      : structured.output.length;

  const status: QuarantineStatus =
    structured === undefined
      ? { suffix: displayStatus }
      : { exitCode: structured.exit_code, wallTimeSeconds: structured.wall_time_seconds };

  const notice = quarantineNotice(detected, characters, status);
  const contentBlocks: Array<TextContent | ImageContent> = [{ type: "text", text: notice }];

  if (structured === undefined) {
    return { content: contentBlocks, detected };
  }

  return {
    content: contentBlocks,
    detected,
    structuredContent: replaceStructuredOutput(structured, notice),
  };
}

export function inspectBashCommand(command: string): string | undefined {
  if (!hasExecutableCat(command)) {
    return undefined;
  }

  return 'Blocked, so the command did not run: it may print an executable, or its shell syntax cannot be checked. If the current Pi tools provide shell access, use an available utility such as file "$(which COMMAND)", otool, or strings. If a file-writing tool is available, use it for literal content.';
}

export type ContextMessage =
  | ContextEvent["messages"][number]
  | (Omit<ToolResultMessage, "content"> & { readonly content: string });

export function sanitizeContextMessages(
  messages: Readonly<ContextEvent["messages"]>,
): ContextEvent["messages"];
export function sanitizeContextMessages(
  messages: ReadonlyArray<ContextMessage>,
): Array<ContextMessage>;
export function sanitizeContextMessages(
  messages: ReadonlyArray<ContextMessage>,
): Array<ContextMessage> {
  return messages.map((message) => {
    if (message.role !== "toolResult" || message.toolName !== "bash") {
      return message;
    }

    if (!Array.isArray(message.content)) {
      return message;
    }

    const sanitized = sanitizeBashToolResult(message.content);

    return sanitized.detected ? { ...message, content: sanitized.content } : message;
  });
}
