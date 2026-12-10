import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import {
  fileArguments,
  leadingAssignments,
  NO_OPTIONS,
  parseArguments,
  shellScript,
  unwrap,
} from "./shell-arguments";
import { Lexer } from "./shell-lexer";
import type { Boundary, Command, Item } from "./shell-lexer";
import type { Word } from "./shell-word";

type Frame = {
  list: string | undefined;
  pipe: string | undefined;
  piped: boolean;
  subshell?: true;
};

const MAX_DEPTH = 3;
const FAIL_OPEN_ABOVE_COMMAND_LENGTH = 100_000;
const MAX_PATH_LENGTH = 4096;

const KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "do",
  "while",
  "until",
  "!",
  "{",
  "}",
  "time",
]);

const COMPOUND_START = new Set(["{", "while", "until", "if", "for", "case", "select"]);
const CONDITION_LOOPS = new Set(["while", "until"]);

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "ash"]);

export function pathsReadByCommand(command: string, cwd: string): ReadonlyArray<string> {
  const reads = new Set<string>();

  if (command.length > FAIL_OPEN_ABOVE_COMMAND_LENGTH) {
    return [];
  }

  analyze(command, cwd, 0, reads);

  return [...reads];
}

function analyze(source: string, cwd: string | undefined, depth: number, reads: Set<string>): void {
  if (depth > MAX_DEPTH) {
    return;
  }

  const lexer = new Lexer(source);
  lexer.lex();
  new Evaluator(cwd, depth, reads).run(lexer.items);
}

class Evaluator {
  private readonly directories: Array<string | undefined>;
  private readonly frames: Array<Frame>;
  private readonly loops: Array<{
    readonly variable?: string | undefined;
    list: ReadonlyArray<Word>;
  }> = [];

  constructor(
    cwd: string | undefined,
    private readonly depth: number,
    private readonly reads: Set<string>,
  ) {
    this.directories = [cwd];
    this.frames = [{ list: cwd, pipe: cwd, piped: false }];
  }

  run(items: ReadonlyArray<Item>): void {
    for (const item of items) {
      if (item.kind === "open") {
        this.directories.push(this.cwd);
        this.frames.push(this.frame());
      } else if (item.kind === "close") {
        if (this.directories.length > 1) {
          this.directories.pop();
        }

        this.popFrame();
      } else if (item.kind === "boundary") {
        this.boundary(item.boundary);
      } else {
        this.evaluate(item.command);
      }
    }
  }

  private get cwd(): string | undefined {
    return this.directories.at(-1);
  }

  private frame(): Frame {
    return { list: this.cwd, pipe: this.cwd, piped: false };
  }

  private popFrame(): void {
    if (this.frames.length > 1 && this.frames.pop()?.subshell && this.directories.length > 1) {
      this.directories.pop();
    }
  }

  private boundary(boundary: Boundary): void {
    const frame = this.frames.at(-1);

    if (frame === undefined) {
      return;
    }

    if (boundary === "pipe") {
      frame.piped = true;
      this.directories[this.directories.length - 1] = frame.pipe;

      return;
    }

    if (boundary === "background") {
      this.directories[this.directories.length - 1] = frame.list;
      frame.pipe = frame.list;
      frame.piped = false;

      return;
    }

    if (frame.piped) {
      this.directories[this.directories.length - 1] = frame.pipe;
    }

    frame.pipe = this.cwd;
    frame.piped = false;

    if (boundary === "semi") {
      frame.list = this.cwd;
    }
  }

  private evaluate(command: Command): void {
    for (const inner of command.substitutions) {
      analyze(inner, this.cwd, this.depth + 1, this.reads);
    }

    const words = this.withoutKeywords(command.words);

    if (words[0]?.literal === true && words[0].text === "coproc") {
      this.coproc(words, command);
    } else {
      this.evaluateWords(words, command);
    }
  }

  private coproc(words: ReadonlyArray<Word>, command: Command): void {
    const [, name, third] = words;

    const named =
      name?.literal === true &&
      /^[A-Za-z_]\w*$/u.test(name.text) &&
      third?.bare === true &&
      COMPOUND_START.has(third.text);

    const rest = words.slice(named ? 2 : 1);
    this.directories.push(this.cwd);

    if (rest[0]?.bare === true && rest[0].text === "{") {
      this.frames.push({ ...this.frame(), subshell: true });
      this.evaluateWords(this.withoutKeywords(rest.slice(1)), command);

      return;
    }

    this.evaluateWords(this.withoutKeywords(rest), command);
    this.directories.pop();
  }

  private evaluateWords(words: ReadonlyArray<Word>, command: Command): void {
    if (this.loopBoundary(words)) {
      return;
    }

    const assignments = leadingAssignments(words);

    for (const assignment of words.slice(0, assignments)) {
      const name = assignment.text.slice(0, assignment.text.indexOf("="));

      for (const loop of this.loops) {
        if (loop.variable === name) {
          loop.list = [];
        }
      }
    }

    const run = unwrap(words.slice(assignments));

    if (run[0]?.literal !== true) {
      return;
    }

    const name = basename(run[0].text);
    const args = run.slice(1);

    if (this.builtin(name, args, command)) {
      return;
    }

    const files = fileArguments(name, args);

    if (files !== undefined) {
      this.add([...files, ...command.inputs]);
    }
  }

  private withoutKeywords(words: ReadonlyArray<Word>): ReadonlyArray<Word> {
    const start = words.findIndex((word) => !(word.literal && KEYWORDS.has(word.text)));
    const keywords = start === -1 ? words : words.slice(0, start);

    for (const keyword of keywords) {
      if (CONDITION_LOOPS.has(keyword.text)) {
        this.loops.push({ list: [] });
      } else if (keyword.text === "{") {
        this.frames.push(this.frame());
      } else if (keyword.text === "}") {
        this.popFrame();
      }
    }

    return start === -1 ? [] : words.slice(start);
  }

  private loopBoundary(words: ReadonlyArray<Word>): boolean {
    const [first, binding, third] = words;

    if (first?.literal !== true) {
      return false;
    }

    if (first.text === "for") {
      const list = third?.literal === true && third.text === "in" ? words.slice(3) : [];

      const variable =
        binding?.literal === true && /^[A-Za-z_]\w*$/u.test(binding.text)
          ? binding.text
          : undefined;

      this.loops.push({ variable, list });

      return true;
    }

    if (first.text !== "done") {
      return false;
    }

    this.loops.pop();

    return true;
  }

  private builtin(name: string, args: ReadonlyArray<Word>, command: Command): boolean {
    if (name === "cd" || name === "pushd") {
      this.changeDirectory(args);
    } else if (SHELLS.has(name)) {
      const script = shellScript(args, command.heredoc.body);

      if (script !== undefined) {
        analyze(script, this.cwd, this.depth + 1, this.reads);
      }
    } else if (name === "trap") {
      this.trapAction(args);
    } else if (name === "source" || name === ".") {
      this.add(parseArguments(args, NO_OPTIONS, true).positionals.slice(0, 1));
    } else {
      return false;
    }

    return true;
  }

  private trapAction(args: ReadonlyArray<Word>): void {
    const { flags, positionals } = parseArguments(args, NO_OPTIONS);
    const [action, signal] = positionals;

    if (
      action === undefined ||
      signal === undefined ||
      ["-l", "-p", "-P"].some((f) => flags.has(f))
    ) {
      return;
    }

    if (action.text !== "-") {
      analyze(action.text, this.cwd, this.depth + 1, this.reads);
    }
  }

  private changeDirectory(args: ReadonlyArray<Word>): void {
    let index = 0;

    while (args[index]?.literal === true) {
      const option = args[index]?.text ?? "";

      if (option === "--") {
        index += 1;
        break;
      }

      if (!/^-[LP]+$/u.test(option)) {
        break;
      }

      index += 1;
    }

    const targets = args.slice(index);
    const [target] = targets;
    let next: string | undefined;

    if (targets.length === 0) {
      next = homedir();
    } else if (
      targets.length === 1 &&
      target?.literal === true &&
      target.text !== "" &&
      target.text !== "-" &&
      ((index > 0 && args[index - 1]?.text === "--") || !target.text.startsWith("-"))
    ) {
      next =
        this.loops.length === 0 || isAbsolute(target.text) ? this.resolve(target.text) : undefined;
    }

    this.directories[this.directories.length - 1] = next;
  }

  private add(words: ReadonlyArray<Word>): void {
    for (const word of words) {
      const binding =
        word.variable === undefined
          ? undefined
          : this.loops.findLast((loop) => loop.variable === word.variable);

      for (const file of binding?.list ?? [word]) {
        if (file.literal && file.text !== "" && !file.text.startsWith("-")) {
          const path = this.resolve(file.text);

          if (path !== undefined) {
            this.reads.add(path);
          }
        }
      }
    }
  }

  private resolve(path: string): string | undefined {
    if (!isAbsolute(path) && this.cwd === undefined) {
      return undefined;
    }

    const resolved = isAbsolute(path) ? resolve(path) : resolve(this.cwd ?? "", path);

    return resolved.length > MAX_PATH_LENGTH ? undefined : resolved;
  }
}
