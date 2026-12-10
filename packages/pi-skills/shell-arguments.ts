import { basename } from "node:path";
import type { Word } from "./shell-word";

export type Options = { readonly short: string; readonly long: ReadonlyArray<string> };

export type Arguments = {
  readonly flags: ReadonlySet<string>;
  readonly values: ReadonlyMap<string, string>;
  readonly positionals: ReadonlyArray<Word>;
};

const ASSIGNMENT = /^[A-Za-z_]\w*=/u;

export const NO_OPTIONS: Options = { short: "", long: [] };

const PRINTERS: ReadonlyMap<string, Options> = new Map(
  Object.entries({
    cat: NO_OPTIONS,
    tac: NO_OPTIONS,
    nl: NO_OPTIONS,
    head: { short: "nc", long: ["--lines", "--bytes"] },
    tail: { short: "nc", long: ["--lines", "--bytes"] },
    less: NO_OPTIONS,
    more: NO_OPTIONS,
    bat: { short: "lr", long: ["--language", "--line-range"] },
    batcat: { short: "lr", long: ["--language", "--line-range"] },
    strings: NO_OPTIONS,
    xxd: NO_OPTIONS,
    od: NO_OPTIONS,
    base64: NO_OPTIONS,
    cut: { short: "bcdf", long: [] },
    fold: { short: "w", long: [] },
    diff: { short: "UCxX", long: [] },
    hexdump: { short: "nse", long: [] },
    sort: { short: "kotST", long: ["--key", "--field-separator", "--output", "--buffer-size"] },
    uniq: { short: "fsw", long: [] },
    paste: { short: "d", long: ["--delimiters"] },
    rev: NO_OPTIONS,
    column: { short: "csoWNRTH", long: [] },
    fmt: { short: "wpgt", long: [] },
    expand: { short: "t", long: [] },
    unexpand: { short: "t", long: [] },
    pr: { short: "ehiwlnoNsSTm", long: [] },
    comm: NO_OPTIONS,
  }),
);

const SEARCH_OPTIONS: ReadonlyMap<string, Options> = new Map(
  Object.entries({
    grep: { short: "efmABC", long: ["--regexp", "--file", "--include", "--exclude"] },
    rg: {
      short: "efgtTmABCMj",
      long: ["--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--max-count"],
    },
  }),
);

const SILENT_SEARCH = new Set([
  "-l",
  "-L",
  "-c",
  "-q",
  "--files",
  "--files-with-matches",
  "--files-without-match",
  "--count",
  "--count-matches",
  "--quiet",
  "--type-list",
]);

const SED_OPTIONS: Options = { short: "efl", long: ["--expression", "--file"] };
const AWK_OPTIONS: Options = { short: "Fvf", long: [] };

const WRAPPERS: ReadonlyMap<string, { readonly options: Options; readonly skip: number }> = new Map(
  Object.entries({
    env: { options: { short: "uCS", long: [] }, skip: 0 },
    sudo: { options: { short: "ugCDhpT", long: [] }, skip: 0 },
    nohup: { options: NO_OPTIONS, skip: 0 },
    exec: { options: NO_OPTIONS, skip: 0 },
    command: { options: NO_OPTIONS, skip: 0 },
    nice: { options: { short: "n", long: [] }, skip: 0 },
    timeout: { options: { short: "sk", long: [] }, skip: 1 },
    stdbuf: { options: { short: "ioe", long: [] }, skip: 0 },
    xargs: { options: { short: "IndPLsEa", long: [] }, skip: 0 },
  }),
);

export function leadingAssignments(words: ReadonlyArray<Word>): number {
  const index = words.findIndex((word) => !ASSIGNMENT.test(word.text));

  return index === -1 ? words.length : index;
}

export function unwrap(words: ReadonlyArray<Word>): ReadonlyArray<Word> {
  let remaining = words;

  for (;;) {
    const [first] = remaining;
    const wrapper = first?.literal === true ? WRAPPERS.get(basename(first.text)) : undefined;

    if (wrapper === undefined) {
      return remaining;
    }

    const rest = remaining.slice(1);
    const parsed = parseArguments(rest, wrapper.options, true);

    if (
      basename(first?.text ?? "") === "command" &&
      (parsed.flags.has("-v") || parsed.flags.has("-V"))
    ) {
      return [];
    }

    const positional = parsed.positionals;
    const after = positional.slice(wrapper.skip);
    remaining = after.slice(leadingAssignments(after));
  }
}

export function parseArguments(
  args: ReadonlyArray<Word>,
  options: Options,
  stopAtPositional = false,
): Arguments {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positionals: Array<Word> = [];
  let ended = false;

  for (let index = 0; index < args.length; index += 1) {
    const word = args[index];
    const next = args[index + 1];

    if (word === undefined) {
      break;
    }

    if (ended || isPositional(word)) {
      positionals.push(word);
      ended ||= stopAtPositional;
    } else if (word.text === "--") {
      ended = true;
    } else {
      const parseOption = word.text.startsWith("--") ? longOption : shortCluster;
      index += parseOption(word.text, next, options, flags, values);
    }
  }

  return { flags, values, positionals };
}

function isPositional(word: Word): boolean {
  return !word.literal || !word.text.startsWith("-") || word.text === "-";
}

function longOption(
  option: string,
  next: Word | undefined,
  options: Options,
  flags: Set<string>,
  values: Map<string, string>,
): number {
  const separator = option.indexOf("=");
  const name = separator === -1 ? option : option.slice(0, separator);
  flags.add(name);

  if (separator !== -1) {
    values.set(name, option.slice(separator + 1));

    return 0;
  }

  if (!options.long.includes(name)) {
    return 0;
  }

  values.set(name, next?.text ?? "");

  return 1;
}

function shortCluster(
  cluster: string,
  next: Word | undefined,
  options: Options,
  flags: Set<string>,
  values: Map<string, string>,
): number {
  for (let index = 1; index < cluster.length; index += 1) {
    const flag = `-${cluster.charAt(index)}`;
    flags.add(flag);

    if (options.short.includes(cluster.charAt(index))) {
      const attached = cluster.slice(index + 1);
      values.set(flag, attached === "" ? (next?.text ?? "") : attached);

      return attached === "" ? 1 : 0;
    }
  }

  return 0;
}

export function fileArguments(
  name: string,
  args: ReadonlyArray<Word>,
): ReadonlyArray<Word> | undefined {
  const printer = PRINTERS.get(name);

  if (printer !== undefined) {
    return parseArguments(args, printer).positionals;
  }

  const search = SEARCH_OPTIONS.get(name === "rg" ? "rg" : name.replace(/^[ef]grep$/u, "grep"));

  if (search !== undefined) {
    const parsed = parseArguments(args, search);

    return [...parsed.flags].some((flag) => SILENT_SEARCH.has(flag))
      ? undefined
      : withoutProgram(parsed, ["-e", "-f", "--regexp", "--file"]);
  }

  if (name === "dd") {
    return ddInputs(args);
  }

  if (name === "sed") {
    const parsed = parseArguments(args, SED_OPTIONS);

    return [...parsed.flags].some((flag) => flag === "-i" || flag === "--in-place")
      ? undefined
      : withoutProgram(parsed, ["-e", "-f", "--expression", "--file"]);
  }

  if (name === "awk" || name === "gawk" || name === "mawk") {
    const parsed = parseArguments(args, AWK_OPTIONS);

    if (parsed.flags.has("-i")) {
      return undefined;
    }

    return withoutProgram(parsed, ["-f"]).filter((word) => !ASSIGNMENT.test(word.text));
  }

  return undefined;
}

function ddInputs(args: ReadonlyArray<Word>): ReadonlyArray<Word> {
  return args.flatMap((word) =>
    word.literal && word.text.startsWith("if=")
      ? [{ text: word.text.slice(3), literal: true }]
      : [],
  );
}

function withoutProgram(
  parsed: Arguments,
  programOptions: ReadonlyArray<string>,
): ReadonlyArray<Word> {
  return programOptions.some((option) => parsed.values.has(option))
    ? parsed.positionals
    : parsed.positionals.slice(1);
}

export function shellScript(
  args: ReadonlyArray<Word>,
  heredoc: string | undefined,
): string | undefined {
  const parsed = parseArguments(args, { short: "o", long: [] });

  if (parsed.flags.has("-c")) {
    const [script] = parsed.positionals;

    return script?.literal === true ? script.text : undefined;
  }

  return parsed.positionals.length === 0 ? heredoc : undefined;
}
