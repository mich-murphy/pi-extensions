import { homedir } from "node:os";
import { expandBraces } from "./shell-braces";
import type { Piece, Word } from "./shell-word";

export type Command = {
  readonly words: ReadonlyArray<Word>;
  readonly inputs: ReadonlyArray<Word>;
  readonly substitutions: ReadonlyArray<string>;
  readonly heredoc: HereDocument;
};

export type Item =
  | { readonly kind: "command"; readonly command: Command }
  | { readonly kind: "open" }
  | { readonly kind: "close" }
  | { readonly kind: "boundary"; readonly boundary: Boundary };

export type Boundary = "and" | "semi" | "pipe" | "background";

const WORD_END = new Set([" ", "\t", "\r", "\n", "|", "&", ";", "(", ")", "<", ">"]);

const OPERATORS = [
  "<<<",
  "&>>",
  "<<",
  "&&",
  "||",
  "|&",
  ";;",
  "&>",
  ">>",
  ">&",
  "<&",
  ">|",
  "<>",
  "|",
  "&",
  ";",
  "(",
  ")",
  "<",
  ">",
] as const;

const OUTPUT_REDIRECTS = new Set(["<<<", "&>>", "&>", ">>", ">&", "<&", ">|", ">"]);

const MAX_BRACE_WORDS_PER_COMMAND = 4096;
const MAX_DEFAULT_NESTING = 8;

const PARAMETER_DEFAULT =
  /^(?<name>[A-Za-z_]\w*(?:\[[^\]]*\])?|\d+|[@*?$!#-])(?<operator>:?[-=+])(?<word>.*)$/su;

const EXACT_VARIABLE = /^\$(?:(?<bare>[A-Za-z_]\w*)|\{(?<braced>[A-Za-z_]\w*)\})$/u;
const DEFAULTED_VARIABLE = /^\$\{(?<name>[A-Za-z_]\w*):?[-=]/u;
const NAME = /[A-Za-z_]\w*/uy;
const FILE_DESCRIPTOR = /\d+(?=[<>])/uy;

const BACKTICK_ESCAPE = /\\(?<char>[`$\\])/gu;
const QUOTED_BACKTICK_ESCAPE = /\\(?<char>[`$"\\])/gu;

type Open = "(" | "{" | '"';

type Scan = {
  readonly open: Array<Open>;
  parens: number;
  span: number;
};

export type HereDocument = { body: string | undefined };

export class Lexer {
  readonly items: Array<Item> = [];
  private substitutions: Array<string> = [];
  private index = 0;
  private words: Array<Word> = [];
  private inputs: Array<Word> = [];
  private heredoc: HereDocument = { body: undefined };
  private readonly pending: Array<{
    readonly heredoc: HereDocument;
    readonly delimiter: string;
    readonly quoted: boolean;
    readonly substitutions: Array<string>;
  }> = [];

  private braceBudget = MAX_BRACE_WORDS_PER_COMMAND;

  constructor(
    private readonly source: string,
    private readonly nesting = 0,
  ) {}

  lex(): void {
    while (this.index < this.source.length) {
      const char = this.source.charAt(this.index);

      if (char === " " || char === "\t" || char === "\r") {
        this.index += 1;
      } else if (char === "\\" && this.source.charAt(this.index + 1) === "\n") {
        this.index += 2;
      } else if (char === "#") {
        const end = this.source.indexOf("\n", this.index);
        this.index = end === -1 ? this.source.length : end;
      } else if (char === "\n") {
        this.newline();
      } else if ((char === "<" || char === ">") && this.source.charAt(this.index + 1) === "(") {
        this.index += 2;
        this.substitutions.push(this.scan("("));
        this.words.push({ text: "", literal: false });
      } else {
        this.operatorOrWord();
      }
    }

    this.flush();
  }

  private newline(): void {
    this.index += 1;
    this.flush();
    const last = this.items.at(-1);

    const continues =
      last?.kind === "boundary" && (last.boundary === "pipe" || last.boundary === "and");

    if (!continues) {
      this.items.push({ kind: "boundary", boundary: "semi" });
    }

    this.readHeredocBodies();
  }

  private operatorOrWord(): void {
    FILE_DESCRIPTOR.lastIndex = this.index;

    if (FILE_DESCRIPTOR.test(this.source)) {
      this.index = FILE_DESCRIPTOR.lastIndex;
    }

    const operator = OPERATORS.find((candidate) => this.source.startsWith(candidate, this.index));

    if (operator === undefined) {
      this.words.push(...this.wordList());

      return;
    }

    this.index += operator.length;

    if (operator === "(" || operator === ")") {
      this.flush();
      this.items.push({ kind: operator === "(" ? "open" : "close" });
    } else if (operator === "<" || operator === "<>") {
      this.inputs.push(this.target());
    } else if (operator === "<<") {
      const dash = this.source.charAt(this.index) === "-";
      this.index += dash ? 1 : 0;
      const start = this.index;
      const delimiter = this.target().text;
      this.pending.push({
        heredoc: this.heredoc,
        delimiter,
        quoted: /['"\\]/u.test(this.source.slice(start, this.index)),
        substitutions: this.substitutions,
      });
    } else if (OUTPUT_REDIRECTS.has(operator)) {
      this.target();
    } else {
      this.flush();
      this.items.push({ kind: "boundary", boundary: boundaryOf(operator) });
    }
  }

  private target(): Word {
    while (this.source.charAt(this.index) === " " || this.source.charAt(this.index) === "\t") {
      this.index += 1;
    }

    return this.word();
  }

  private flush(): void {
    if (this.words.length > 0 || this.inputs.length > 0) {
      this.items.push({
        kind: "command",
        command: {
          words: this.words,
          inputs: this.inputs,
          substitutions: this.substitutions,
          heredoc: this.heredoc,
        },
      });
    }

    this.words = [];
    this.inputs = [];
    this.substitutions = [];
    this.heredoc = { body: undefined };
  }

  private readHeredocBodies(): void {
    for (const { heredoc, delimiter, quoted, substitutions } of this.pending.splice(0)) {
      const lines: Array<string> = [];

      while (this.index < this.source.length) {
        const end = this.source.indexOf("\n", this.index);
        const line = this.source.slice(this.index, end === -1 ? undefined : end);
        this.index = end === -1 ? this.source.length : end + 1;

        if (line.replace(/^\t+/u, "") === delimiter) {
          break;
        }

        lines.push(line);
      }

      heredoc.body = lines.join("\n");

      if (!quoted) {
        substitutions.push(...Lexer.expansionsIn(heredoc.body));
      }
    }
  }

  private word(): Word {
    const [first, second] = this.wordList();

    return second === undefined && first !== undefined ? first : { text: "", literal: false };
  }

  private wordList(): ReadonlyArray<Word> {
    const start = this.index;
    const pieces: Array<Piece> = [];

    while (this.index < this.source.length && !WORD_END.has(this.source.charAt(this.index))) {
      const char = this.source.charAt(this.index);
      const part = this.wordPart(start);
      pieces.push({ ...part, plain: part.text === char && !"\\'\"$`".includes(char) });
    }

    const single = this.single(pieces, start);

    if (!pieces.some((piece) => piece.plain && piece.text === "{")) {
      return [single];
    }

    const expansion = expandBraces(pieces, 0);
    this.braceBudget -= expansion?.length ?? 0;

    if (expansion === undefined || this.braceBudget < 0) {
      return [{ text: single.text, literal: false }];
    }

    return expansion.map((expanded) => joinPieces(expanded));
  }

  private single(pieces: ReadonlyArray<Piece>, start: number): Word {
    const word = joinPieces(pieces);

    return { ...word, variable: this.variableOf(this.source.slice(start, this.index), word) };
  }

  private variableOf(raw: string, word: Word): string | undefined {
    const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
    const exact = EXACT_VARIABLE.exec(unquoted)?.groups;

    if (exact !== undefined) {
      return word.literal ? undefined : (exact.bare ?? exact.braced);
    }

    const name = DEFAULTED_VARIABLE.exec(unquoted)?.groups?.name;

    if (name === undefined) {
      return undefined;
    }

    const probe = new Lexer(unquoted.slice(2));
    probe.scan("{");

    return probe.index === unquoted.length - 2 ? name : undefined;
  }

  private wordPart(start: number): Word {
    const char = this.source.charAt(this.index);

    switch (char) {
      case "\\": {
        const text = this.source.charAt(this.index + 1);
        this.index += 2;

        return { text: text === "\n" ? "" : text, literal: true };
      }

      case "'": {
        return this.singleQuoted();
      }

      case '"': {
        return this.doubleQuoted();
      }

      case "$": {
        return this.dollar();
      }

      case "`": {
        this.backtick(false);

        return { text: "", literal: false };
      }

      default: {
        break;
      }
    }

    this.index += 1;

    if (char === "~" && this.index - 1 === start) {
      return this.tildeEndsAt(this.index)
        ? { text: homedir(), literal: true }
        : { text: char, literal: false };
    }

    return { text: char, literal: !"*?[".includes(char) };
  }

  private singleQuoted(): Word {
    const end = this.source.indexOf("'", this.index + 1);
    const text = this.source.slice(this.index + 1, end === -1 ? undefined : end);
    this.index = end === -1 ? this.source.length : end + 1;

    return { text, literal: end !== -1 };
  }

  private tildeEndsAt(index: number): boolean {
    const next = this.source.charAt(index);

    return next === "/" || next === "" || WORD_END.has(next);
  }

  private doubleQuoted(): Word {
    let text = "";
    let literal = true;
    this.index += 1;

    while (this.index < this.source.length) {
      const char = this.source.charAt(this.index);

      if (char === '"') {
        this.index += 1;

        return { text, literal };
      }

      if (char === "\\" && this.source.charAt(this.index + 1) === "\n") {
        this.index += 2;
      } else if (char === "\\" && '$`"\\'.includes(this.source.charAt(this.index + 1))) {
        text += this.source.charAt(this.index + 1);
        this.index += 2;
      } else if (char === "$") {
        const expansion = this.dollar(true);
        text += expansion.text;
        literal &&= expansion.literal;
      } else if (char === "`") {
        this.backtick(true);
        literal = false;
      } else {
        text += char;
        this.index += 1;
      }
    }

    return { text, literal: false };
  }

  private substitution(inner: string): void {
    if (!inner.startsWith("(")) {
      this.substitutions.push(inner);

      return;
    }

    const probe = new Lexer(inner.slice(1));
    probe.scan("(");

    if (probe.index < inner.length - 1) {
      this.substitutions.push(inner);
    } else {
      this.substitutions.push(...Lexer.expansionsIn(inner));
    }
  }

  static expansionsIn(text: string): ReadonlyArray<string> {
    const lexer = new Lexer(text);

    while (lexer.index < text.length) {
      lexer.expansionStep();
    }

    return lexer.substitutions;
  }

  private expansionStep(): void {
    const char = this.source.charAt(this.index);
    const next = this.source.charAt(this.index + 1);

    if (char === "\\") {
      this.index += 2;
    } else if (char === "`") {
      this.backtick(false);
    } else if (char === "$" && (next === "(" || next === "{")) {
      this.index += 2;

      if (next === "(") {
        this.substitutions.push(this.scan("("));
      } else {
        this.scan("{");
      }
    } else {
      this.index += 1;
    }
  }

  private dollar(quoted = false): Word {
    const next = this.source.charAt(this.index + 1);

    if (next === "(") {
      this.index += 2;
      this.substitution(this.scan("("));

      return { text: "", literal: false };
    }

    if (next === "{") {
      this.index += 2;

      return this.parameter(this.scan("{"), quoted);
    }

    NAME.lastIndex = this.index + 1;
    const name = NAME.exec(this.source)?.[0];

    if (name !== undefined) {
      this.index += 1 + name.length;

      return home(name);
    }

    if (next === "" || WORD_END.has(next) || next === '"') {
      this.index += 1;

      return { text: "$", literal: true };
    }

    this.index += 2;

    return { text: "", literal: false };
  }

  private parameter(inner: string, quoted: boolean): Word {
    const groups = PARAMETER_DEFAULT.exec(inner)?.groups;

    if (groups?.word === undefined) {
      return home(inner);
    }

    if (groups.name === "HOME" && groups.operator?.endsWith("+") !== true) {
      return home("HOME");
    }

    return this.defaultWord(groups.word, quoted);
  }

  private defaultWord(text: string, quoted: boolean): Word {
    if (this.nesting >= MAX_DEFAULT_NESTING) {
      return { text: "", literal: false };
    }

    const lexer = new Lexer(text, this.nesting + 1);
    const pieces: Array<Word> = [];
    let splits = false;

    while (lexer.index < text.length) {
      const char = lexer.source.charAt(lexer.index);
      const part = quoted ? lexer.quotedPart() : lexer.wordPart(0);
      splits ||= !quoted && part.text === char && /\s/u.test(char);
      pieces.push(part);
    }

    const word = joinPieces(pieces.map((piece) => ({ ...piece, plain: false })));

    return splits ? { text: word.text, literal: false } : word;
  }

  private quotedPart(): Word {
    const char = this.source.charAt(this.index);
    const next = this.source.charAt(this.index + 1);

    if (char === "'" || (char === "\\" && !'$`"\\\n'.includes(next))) {
      this.index += 1;

      return { text: char, literal: true };
    }

    return this.wordPart(0);
  }

  private backtick(inDoubleQuotes: boolean): void {
    const end = this.backtickEnd(this.index);
    const inner = this.source.slice(this.index + 1, end === -1 ? undefined : end);
    this.substitutions.push(
      inner.replaceAll(inDoubleQuotes ? QUOTED_BACKTICK_ESCAPE : BACKTICK_ESCAPE, "$<char>"),
    );
    this.index = end === -1 ? this.source.length : end + 1;
  }

  private backtickEnd(open: number): number {
    for (let index = open + 1; index < this.source.length; index += 1) {
      const char = this.source.charAt(index);

      if (char === "\\") {
        index += 1;
      } else if (char === "`") {
        return index;
      }
    }

    return -1;
  }

  private scan(base: "(" | "{"): string {
    const start = this.index;
    const scan: Scan = { open: [base], parens: base === "(" ? 1 : 0, span: -1 };

    while (this.index < this.source.length) {
      const char = this.source.charAt(this.index);
      const top = scan.open.at(-1);

      if (char === "\\") {
        this.index += 2;
      } else if (char === "`") {
        this.scanBacktick(scan, top === '"');
      } else if (char === "'" && top !== '"') {
        const end = this.source.indexOf(char, this.index + 1);
        this.index = end === -1 ? this.source.length : end + 1;
      } else if (this.scanStep(scan, char, top)) {
        return this.source.slice(start, this.index - 1);
      }
    }

    this.collect(scan, this.source.length);

    return this.source.slice(start);
  }

  private scanStep(scan: Scan, char: string, top: Open | undefined): boolean {
    const next = this.source.charAt(this.index + 1);

    if (char === "$" && (next === "(" || next === "{")) {
      scan.open.push(next);
      this.index += 2;

      if (next === "(") {
        this.enterParen(scan);
      }

      return false;
    }

    this.index += 1;

    if (char === '"') {
      this.toggleQuote(scan, top);
    } else if (char === "(" && top === "(") {
      scan.open.push("(");
      this.enterParen(scan);
    } else if (char === ")" && top === "(") {
      scan.open.pop();
      scan.parens -= 1;
      this.collect(scan, this.index - 1);
    } else if (char === "}" && top === "{") {
      scan.open.pop();
    }

    return scan.open.length === 0;
  }

  private toggleQuote(scan: Scan, top: Open | undefined): void {
    if (top === '"') {
      scan.open.pop();
    } else {
      scan.open.push('"');
    }
  }

  private enterParen(scan: Scan): void {
    scan.parens += 1;

    if (scan.parens === 1) {
      scan.span = this.index;
    }
  }

  private collect(scan: Scan, end: number): void {
    if (scan.span !== -1 && (scan.parens === 0 || end === this.source.length)) {
      this.substitution(this.source.slice(scan.span, end));
      scan.span = -1;
    }
  }

  private scanBacktick(scan: Scan, inDoubleQuotes: boolean): void {
    if (scan.parens > 0) {
      const end = this.backtickEnd(this.index);
      this.index = end === -1 ? this.source.length : end + 1;
    } else {
      this.backtick(inDoubleQuotes);
    }
  }
}

function boundaryOf(operator: string): Boundary {
  if (operator === "|" || operator === "|&") {
    return "pipe";
  }

  if (operator === "&") {
    return "background";
  }

  return operator === "&&" || operator === "||" ? "and" : "semi";
}

function home(name: string): Word {
  return name === "HOME" ? { text: homedir(), literal: true } : { text: "", literal: false };
}

function joinPieces(pieces: ReadonlyArray<Piece>): Word {
  return {
    text: pieces.map((piece) => piece.text).join(""),
    literal: pieces.every((piece) => piece.literal),
    bare: pieces.every((piece) => piece.plain),
  };
}
