import type { RewriteInput } from "./contract.ts";

const ESC = "\u001b";
const CSI = "\u009b";
const BEL = "\u0007";
const ANSI = new RegExp(
  String.raw`(?:${ESC}\[|${CSI})[0-?]*[ -/]*[@-~]|${ESC}\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)`,
  "gu",
);

const SHELL_KEYWORDS = new Set([
  "!",
  "{",
  "}",
  "[[",
  "]]",
  "case",
  "do",
  "done",
  "elif",
  "else",
  "esac",
  "fi",
  "for",
  "function",
  "if",
  "in",
  "select",
  "then",
  "time",
  "until",
  "while",
  "coproc",
]);
const ASSIGNMENT = /^[a-z_][a-z_0-9]*\+?=/iu;
const OPT_OUT = /^RADIUS_NO_PROCESS(?<append>\+?)=(?<value>[\s\S]*)$/u;
const ASSIGNMENT_BUILTINS = new Set(["export", "declare", "typeset", "readonly", "local"]);

export function stripAnsi(text: string) {
  return text.replaceAll(ANSI, "");
}

export function truncateText(text: string, maxLength: number) {
  if (text.length <= maxLength) {
    return text;
  }
  if (maxLength < 1) {
    return "";
  }
  const prefix = text.slice(0, maxLength - 1).replace(/[\ud800-\udbff]$/u, "");
  return `${prefix}…`;
}

const REDIRECTION = /(?:\d*(?:>>|<&|>&|<>|>\||[<>])|&>>?)/uy;
const CONNECTOR = /(?:&&|\|\||\|&|[;\n|])/uy;
const BARE = /[^'"\\`$()\t \n<>&;|]+/uy;
const DOUBLE_QUOTED = /"(?<body>(?:[^"\\`$]|\\[\s\S])*)"/uy;
const DOUBLE_ESCAPE = /\\(?<escaped>["\\$`\n])/gu;

type WordPart = { text: string; end: number; continuation?: true };
type Word = { value: string; assignment: boolean };
type Command = {
  argv: Array<string>;
  noProcess: boolean;
  unsafe: boolean;
  stdin: boolean;
};
type Pipeline = Array<Command>;

function matchAt(pattern: RegExp, text: string, index: number) {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function quoted(command: string, index: number, quote: string): WordPart | undefined {
  if (quote === "'") {
    const end = command.indexOf("'", index + 1);
    return end < 0 ? undefined : { text: command.slice(index + 1, end), end: end + 1 };
  }
  const match = matchAt(DOUBLE_QUOTED, command, index);
  if (match === null) {
    return undefined;
  }
  const text = match.groups?.body ?? "";
  return {
    text: text.replaceAll(DOUBLE_ESCAPE, (_match: string, escaped: string) =>
      escaped === "\n" ? "" : escaped,
    ),
    end: index + match[0].length,
  };
}

function escapedPart(next: string, end: number): WordPart | undefined {
  if (next === "") {
    return undefined;
  }
  return next === "\n" ? { text: "", end, continuation: true } : { text: next, end };
}

function wordPart(command: string, index: number, pathspec: boolean): WordPart | undefined {
  const char = command.charAt(index);
  const next = command.charAt(index + 1);
  if (char === "'" || char === '"') {
    return quoted(command, index, char);
  }
  if (char === "\\") {
    return escapedPart(next, index + 2);
  }
  const match = matchAt(BARE, command, index)?.[0];
  return match === undefined || (!pathspec && /[{}*?[]/u.test(match))
    ? undefined
    : { text: match, end: index + match.length };
}

function readWord(command: string, start: number, pathspec: boolean): WordPart | undefined {
  let text = "";
  let consumedWord = false;
  let end = start;
  for (
    let part = wordPart(command, end, pathspec);
    part !== undefined;
    part = wordPart(command, end, pathspec)
  ) {
    text += part.text;
    end = part.end;
    consumedWord ||= part.continuation !== true;
  }
  if (end === start) {
    return undefined;
  }
  return consumedWord ? { text, end } : { text, end, continuation: true };
}

function tokenAt(command: string, index: number, pathspec: boolean) {
  if (command.startsWith("<<", index)) {
    return undefined;
  }
  const redirect = matchAt(REDIRECTION, command, index)?.[0];
  if (redirect !== undefined) {
    if (redirect.endsWith("<") && command.charAt(index + redirect.length) === "<") {
      return undefined;
    }
    return { kind: "redirect", value: redirect, end: index + redirect.length } as const;
  }
  const connector = matchAt(CONNECTOR, command, index)?.[0];
  if (connector !== undefined) {
    return { kind: "connector", value: connector, end: index + connector.length } as const;
  }
  const word = readWord(command, index, pathspec);
  const raw = word === undefined ? "" : command.slice(index, word.end);
  return word === undefined ||
    (/^\d+(?:\\\n)+$/u.test(raw) && /^[<>]/u.test(command.slice(word.end)))
    ? undefined
    : ({
        kind: "word",
        value: word.text,
        assignment: ASSIGNMENT.test(raw.replaceAll("\\\n", "")),
        end: word.end,
        continuation: word.continuation,
      } as const);
}

function optsOut(word: string): boolean {
  const setting = OPT_OUT.exec(word)?.groups;
  return (
    setting !== undefined &&
    setting.value !== "" &&
    (setting.append === "+" || setting.value !== "0")
  );
}

function mentionsOptOut(word: string) {
  return word.includes("RADIUS_NO_PROCESS");
}

function environmentOptsOut(args: ReadonlyArray<string>) {
  let start = 0;
  while (args[start]?.startsWith("-") === true) {
    const option = args[start++] ?? "";
    if (option === "--") {
      break;
    }
    if (/^(?:-[uCa]|--unset|--chdir|--argv0)$/u.test(option)) {
      start += 1;
    } else if (!/^(?:-i|--ignore-environment|--(?:unset|chdir|argv0)=)/u.test(option)) {
      return args.some((arg) => mentionsOptOut(arg));
    }
  }
  const operands = args.slice(start);
  const firstCommand = operands.findIndex((word) => !ASSIGNMENT.test(word));
  return operands
    .slice(0, firstCommand < 0 ? operands.length : firstCommand)
    .some((word) => optsOut(word));
}

function builtinOptsOut([name, ...args]: ReadonlyArray<string>): boolean {
  if (name === "env") {
    return environmentOptsOut(args);
  }
  if (ASSIGNMENT_BUILTINS.has(name ?? "")) {
    return args.some((arg) => arg === "RADIUS_NO_PROCESS" || optsOut(arg));
  }
  return (
    !/^(?:grep|rg|egrep|fgrep|ggrep|echo|printf|git)$/u.test(name ?? "") &&
    args.some((arg) => mentionsOptOut(arg))
  );
}

function commandParts(words: ReadonlyArray<Word>, unsafe: boolean, stdin: boolean): Command {
  const first = words.findIndex(({ assignment }) => !assignment);
  const start = first < 0 ? words.length : first;
  const argv = words.slice(start).map(({ value }) => value);
  return {
    argv,
    noProcess: words.slice(0, start).some(({ value }) => optsOut(value)) || builtinOptsOut(argv),
    unsafe,
    stdin,
  };
}

function* tokens(command: string) {
  const words: Array<string> = [];
  let pathspec = false;
  for (let index = 0; index < command.length;) {
    const char = command.charAt(index);
    if (char === " " || char === "\t") {
      index += 1;
      continue;
    }
    if (char === "#") {
      const newline = command.indexOf("\n", index);
      index = newline < 0 ? command.length : newline;
      continue;
    }
    const token = tokenAt(command, index, pathspec);
    yield token;
    if (token === undefined) {
      return;
    }
    index = token.end;
    if (token.kind === "connector") {
      words.length = 0;
      pathspec = false;
    } else if (token.kind === "word") {
      pathspec ||= token.value === "--" && words[0] === "git" && words.includes("diff");
      words.push(token.value);
    }
  }
}

type Token = NonNullable<ReturnType<typeof tokenAt>>;
type Segment = { tokens: Array<Exclude<Token, { kind: "connector" }>>; connector: string };

function segments(command: string) {
  const output: Array<Segment> = [];
  let pending: Segment["tokens"] = [];
  for (const token of tokens(command)) {
    if (token === undefined) {
      return undefined;
    }
    if (token.kind === "word" && token.continuation) {
      continue;
    }
    if (token.kind !== "connector") {
      pending.push(token);
    } else if (pending.length > 0) {
      output.push({ tokens: pending, connector: token.value });
      pending = [];
    } else if (token.value !== "\n") {
      return undefined;
    }
  }
  if (pending.length > 0) {
    output.push({ tokens: pending, connector: "" });
  }
  return output;
}

function stdinRedirect(op: string) {
  return op === "<" || op === "0<";
}

function safeRedirect(op: string, destination: string, first: boolean) {
  return (
    (first && stdinRedirect(op)) ||
    (/^2>>?$/u.test(op) && destination === "/dev/null") ||
    (op === "2>&" && destination === "1")
  );
}

function readSegment(segment: Segment, previous: string, first: boolean) {
  const words: Array<Word> = [];
  let stdin = false;
  let unsafe = previous === "|&" || previous === "||";
  for (let index = 0; index < segment.tokens.length; index += 1) {
    const token = segment.tokens[index];
    if (token?.kind === "word") {
      words.push(token);
    } else if (token?.kind === "redirect") {
      const destination = segment.tokens[++index];
      if (destination?.kind !== "word") {
        return undefined;
      }
      stdin ||= stdinRedirect(token.value);
      unsafe ||= !safeRedirect(token.value, destination.value, first);
    }
  }
  return words.length === 0 ? undefined : commandParts(words, unsafe, stdin);
}

function parsePipelines(command: string) {
  const parts = segments(command);
  if (parts === undefined || /^(?:\|&?|\|\||&&)$/u.test(parts.at(-1)?.connector ?? "")) {
    return undefined;
  }
  const pipelines: Array<Pipeline> = [];
  let commands: Array<Command> = [];
  let previous = "";
  for (const segment of parts) {
    const parsed = readSegment(segment, previous, commands.length === 0);
    if (parsed === undefined) {
      return undefined;
    }
    commands.push(parsed);
    previous = segment.connector;
    if (previous !== "|" && previous !== "|&") {
      pipelines.push(commands);
      commands = [];
    }
  }
  return pipelines;
}

export function analyzeBashInvocation(command: string) {
  const parsed = parsePipelines(command);
  if (parsed === undefined) {
    return undefined;
  }
  const commands = parsed.flat();
  if (commands.some(({ argv }) => SHELL_KEYWORDS.has(argv[0] ?? ""))) {
    return undefined;
  }
  const unsafe = parsed.flatMap((pipeline, index) =>
    pipeline.some((entry) => entry.unsafe) ? [index] : [],
  );
  return {
    ...(parsed.at(-1)?.[0]?.stdin === true ? { redirectedStdin: true } : null),
    pipelines: parsed.map((pipeline) => pipeline.map(({ argv }) => argv)),
    noProcess: commands.some(({ noProcess }) => noProcess),
    ...(unsafe.length > 0 ? { unsafePipelines: unsafe } : null),
    ...(unsafe.includes(parsed.length - 1) ? { uncertainFinalOutput: true } : null),
  };
}

export type Change = (input: {
  command: string;
  invocation: NonNullable<ReturnType<typeof analyzeBashInvocation>>;
  text: string;
}) => string | undefined;

function shorterBashText(
  textOfBlock: string,
  command: string,
  change: Change,
  stripColors: boolean,
): string | undefined {
  const invocation = analyzeBashInvocation(command);
  if (invocation === undefined || invocation.noProcess) {
    return undefined;
  }
  const note =
    /\n\n\[Showing (?:lines|last) [^\n]*(?:Full output: |Could not save the full output: )[^\n]*\][\t\r\n ]*$/u.exec(
      textOfBlock,
    );
  const original = note === null ? textOfBlock : textOfBlock.slice(0, note.index);
  const rewritten = change({
    command,
    invocation,
    text: stripColors ? stripAnsi(original) : original,
  });
  if (rewritten === undefined) {
    return undefined;
  }
  const text = (stripColors ? stripAnsi(rewritten) : rewritten) + (note?.[0] ?? "");
  return text.length < textOfBlock.length ? text : undefined;
}

export function rewriteBashResultText(
  message: RewriteInput["request"]["context"]["messages"][number],
  command: string,
  change: Change,
  stripColors = true,
) {
  if (
    message.role !== "toolResult" ||
    message.toolName !== "bash" ||
    message.isError ||
    message.content.length !== 1
  ) {
    return message;
  }
  const block = message.content[0];
  if (block?.type !== "text") {
    return message;
  }
  const text = shorterBashText(block.text, command, change, stripColors);
  return text === undefined ? message : { ...message, content: [{ ...block, text }] };
}

type Message = RewriteInput["request"]["context"]["messages"][number];
type Calls = Map<string, { name: string; command: unknown }>;

function rememberCalls(outstanding: Calls, message: Message) {
  outstanding.clear();
  if (message.role !== "assistant" || ["error", "aborted"].includes(message.stopReason)) {
    return;
  }
  for (const block of message.content) {
    if (block.type === "toolCall") {
      outstanding.set(block.id, { name: block.name, command: block.arguments.command });
    }
  }
}

export function rewriteBashToolResults(input: RewriteInput, change: Change, stripColors = true) {
  const outstanding: Calls = new Map();
  const messages = input.request.context.messages.map((message) => {
    if (message.role !== "toolResult") {
      rememberCalls(outstanding, message);
      return message;
    }
    const call = outstanding.get(message.toolCallId);
    if (call?.name !== message.toolName) {
      return message;
    }
    outstanding.delete(message.toolCallId);
    return typeof call.command === "string"
      ? rewriteBashResultText(message, call.command, change, stripColors)
      : message;
  });
  return { messages };
}
