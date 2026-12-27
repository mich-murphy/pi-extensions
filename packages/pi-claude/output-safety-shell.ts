type Word = { text: string; discovered: boolean; discoveredInside: boolean; quoted: boolean };

type Heredoc = { delimiter: string; quoted: boolean; tabs: boolean };

type Redirects = { input: boolean; inside: boolean };

type Scope = { discovered: boolean; blocked: boolean };

const WORD_END = /[\s;&|()<>]/u;
const FILE_DESCRIPTOR = /\d+(?=[<>])/uy;
const REDIRECT = /<<<|<>|<&|>>|>&|>\||[<>]/uy;
const GROUP_PREFIXES = new Set(["!", "if", "then", "elif", "else", "do", "while", "until"]);
const BEFORE_CLOSING_BRACE = new Set([...GROUP_PREFIXES, "fi", "done", "esac"]);

type WrapperOptions = { flags: ReadonlyArray<string>; values: ReadonlyArray<string> };

const WRAPPERS = new Map<string, WrapperOptions>(
  Object.entries({
    command: { flags: ["-p"], values: [] },
    env: { flags: ["-i", "--ignore-environment"], values: ["-u", "--unset"] },
    sudo: { flags: ["-n", "-E", "-H"], values: ["-u", "-g"] },
    exec: { flags: ["-c", "-l"], values: ["-a"] },
    nohup: { flags: [], values: [] },
    time: { flags: ["-p"], values: [] },
  }),
);

function wrapperName(text: string): string {
  return text.replace(/^\/(?:usr\/)?bin\/(?<wrapper>env|sudo|nohup)$/u, "$<wrapper>");
}

function assignment(word: Word | undefined): boolean {
  return word !== undefined && /^[A-Za-z_]\w*=/u.test(word.text);
}

function wrapperEnd(words: ReadonlyArray<Word>, start: number, name: string): number {
  const options = WRAPPERS.get(name);

  if (!options) {
    return start;
  }

  let offset = start + 1;

  while (offset < words.length) {
    const text = words[offset]?.text ?? "";

    if (text === "--") {
      return offset + 1;
    }

    if (!text.startsWith("-") || text === "-") {
      break;
    }

    const width = optionWidth(words, offset, name, options);

    if (width === 0) {
      return start;
    }

    offset += width;
  }

  return offset;
}

function optionWidth(
  words: ReadonlyArray<Word>,
  offset: number,
  name: string,
  options: WrapperOptions,
): number {
  const text = words[offset]?.text ?? "";

  if (options.flags.includes(text) || (name === "env" && text.startsWith("--unset="))) {
    return 1;
  }

  return options.values.includes(text) && words[offset + 1] !== undefined ? 2 : 0;
}

function commandWords(words: ReadonlyArray<Word>): ReadonlyArray<Word> {
  let offset = 0;
  let shellPrefixes = true;

  while (offset < words.length) {
    const word = words[offset];
    const text = word?.text ?? "";

    if (shellPrefixes && (GROUP_PREFIXES.has(text) || assignment(word))) {
      offset += 1;
      continue;
    }

    shellPrefixes &&= text === "time" && word?.quoted === false;
    const name = wrapperName(text);
    const end = wrapperEnd(words, offset, name);

    if (end === offset) {
      break;
    }

    offset = end;

    if (name === "env") {
      while (assignment(words[offset])) {
        offset += 1;
      }
    }
  }

  return words.slice(offset);
}

function isDiscovery(words: ReadonlyArray<Word>): boolean {
  const name = words[0]?.text.split("/").at(-1);

  if (name === "which") {
    return true;
  }

  if (words[0]?.text !== "command") {
    return false;
  }

  let offset = 1;

  while (words[offset]?.text === "-p") {
    offset += 1;
  }

  return words[offset]?.text === "-v";
}

function onlyReserved(words: ReadonlyArray<Word>, reserved: ReadonlySet<string>): boolean {
  let index = words.length - 1;

  while (index >= 0) {
    const word = words[index];

    if (word === undefined || word.quoted || !reserved.has(word.text)) {
      return false;
    }

    index -= 1;
  }

  return true;
}

function endsScope(character: string, stop: string, words: ReadonlyArray<Word>): boolean {
  return character === stop && (stop !== "}" || onlyReserved(words, BEFORE_CLOSING_BRACE));
}

function inspectCommand(words: ReadonlyArray<Word>, redirects: Readonly<Redirects>): Scope {
  const executable = commandWords(words);
  const name = executable[0]?.text.split("/").at(-1);

  return {
    blocked:
      name === "cat" && (redirects.input || executable.slice(1).some((word) => word.discovered)),
    discovered:
      isDiscovery(executable) ||
      redirects.inside ||
      words.some((word) => word.discovered || word.discoveredInside),
  };
}

export function hasExecutableCat(source: string): boolean {
  return new ShellScan(source).scan().blocked;
}

const MAX_SHELL_NESTING_DEPTH_BEFORE_REFUSING = 100;

class ShellScan {
  private position = 0;
  private blocked = false;

  constructor(private readonly source: string) {}

  scan(stop = "", depth = 0, heredocs: Array<Heredoc> = []): Scope {
    if (depth > MAX_SHELL_NESTING_DEPTH_BEFORE_REFUSING) {
      this.blocked = true;
      this.position = this.source.length;

      return { discovered: false, blocked: true };
    }

    let words: Array<Word> = [];
    let discovered = false;
    let redirects: Redirects = { input: false, inside: false };

    const finish = () => {
      const command = inspectCommand(words, redirects);
      this.blocked ||= command.blocked;
      discovered ||= command.discovered;
      words = [];
      redirects = { input: false, inside: false };
    };

    const group = (close: string) => {
      finish();
      const inner = this.scan(close, depth + 1, heredocs);
      discovered ||= inner.discovered;
    };

    while (this.position < this.source.length) {
      const character = this.source[this.position] ?? "";

      if (endsScope(character, stop, words)) {
        this.position += 1;
        break;
      }

      if (character === "\n") {
        finish();
        this.position += 1;
        this.readHeredocs(heredocs, depth);
      } else if (character === "(") {
        this.position += 1;
        group(")");
      } else if (";&|)".includes(character)) {
        finish();
        this.position += 1;
      } else if (!this.skipToken(heredocs, redirects, depth, stop)) {
        const word = this.word(depth, false, stop);

        if (this.reservedBrace(word, words)) {
          group("}");
        } else {
          words.push(word);
        }
      }
    }

    finish();

    return { discovered, blocked: this.blocked };
  }

  private reservedBrace(word: Word, words: ReadonlyArray<Word>): boolean {
    return !word.quoted && word.text === "{" && onlyReserved(words, GROUP_PREFIXES);
  }

  private skipToken(
    heredocs: Array<Heredoc>,
    redirects: Redirects,
    depth: number,
    stop: string,
  ): boolean {
    const character = this.source[this.position] ?? "";
    FILE_DESCRIPTOR.lastIndex = this.position;
    const descriptor = FILE_DESCRIPTOR.exec(this.source);

    if (descriptor) {
      this.position += descriptor[0].length;

      return true;
    }

    if (this.source.startsWith("\\\n", this.position)) {
      this.position += 2;
    } else if (/\s/u.test(character)) {
      this.position += 1;
    } else if (character === "#") {
      this.skipComment();
    } else if (
      this.source.startsWith("<<", this.position) &&
      !this.source.startsWith("<<<", this.position)
    ) {
      heredocs.push(this.heredocDelimiter(depth));
    } else if ("<>".includes(character) && !this.atProcessSubstitution()) {
      this.redirect(redirects, depth, stop);
    } else {
      return false;
    }

    return true;
  }

  private skipComment(): void {
    const end = this.source.indexOf("\n", this.position);
    this.position = end < 0 ? this.source.length : end;
  }

  private skipSpace(): void {
    while (this.position < this.source.length) {
      if (this.source.startsWith("\\\n", this.position)) {
        this.position += 2;
      } else if (/[ \t]/u.test(this.source[this.position] ?? "")) {
        this.position += 1;
      } else {
        return;
      }
    }
  }

  private atProcessSubstitution(): boolean {
    return (
      this.source.startsWith("<(", this.position) || this.source.startsWith(">(", this.position)
    );
  }

  private word(depth: number, delimiter = false, stop = ""): Word {
    const result: Word = { text: "", discovered: false, discoveredInside: false, quoted: false };
    let quote = "";

    while (this.position < this.source.length) {
      const character = this.source[this.position] ?? "";

      if (!quote && !delimiter && this.atProcessSubstitution()) {
        this.position += 2;
        const { discovered } = this.scan(")", depth + 1);
        result.discoveredInside ||= discovered;
        result.text += "\0";
        continue;
      }

      if (!quote && (WORD_END.test(character) || (character === stop && stop !== "}"))) {
        break;
      }

      this.position += 1;
      quote = this.piece(character, quote, result, delimiter, depth);
    }

    return result;
  }

  private piece(
    character: string,
    quote: string,
    result: Word,
    delimiter: boolean,
    depth: number,
  ): string {
    if (
      delimiter &&
      !quote &&
      character === "$" &&
      /['"]/u.test(this.source[this.position] ?? "")
    ) {
      result.quoted = true;
      result.text += this.dollarDelimiter();

      return "";
    }

    if (delimiter && !quote && this.isExpansion(character)) {
      this.blocked = true;
    }

    if (character === quote) {
      return "";
    }

    if (!quote && (character === "'" || character === '"')) {
      result.quoted = true;

      return character;
    }

    if (character === "\\" && quote !== "'") {
      result.quoted ||= this.source[this.position] !== "\n";
      result.text += this.escape(quote);
    } else if (!delimiter && quote !== "'" && this.isExpansion(character)) {
      this.expandInto(result, character, depth);
    } else {
      result.text += character;
    }

    return quote;
  }

  private expandInto(result: Word, character: string, depth: number): void {
    const printsPastWord = character === "$" && this.source.startsWith("{|", this.position);
    const { discovered } = this.expansion(character, depth);
    result[printsPastWord ? "discoveredInside" : "discovered"] ||= discovered;
    result.text += "\0";
  }

  private dollarDelimiter(): string {
    const quote = this.source[this.position] ?? "";
    this.position += 1;
    this.blocked ||= quote === '"';
    let text = "";

    while (this.position < this.source.length) {
      const character = this.source[this.position] ?? "";
      this.position += 1;

      if (character === quote) {
        return text;
      }

      if (character === "\\") {
        this.blocked = true;
      }

      text += character;
    }

    this.blocked = true;

    return text;
  }

  private escape(quote: string): string {
    const next = this.source[this.position] ?? "";

    if (quote === '"' && !'$`"\\\n'.includes(next)) {
      return "\\";
    }

    this.position += 1;

    return next === "\n" ? "" : next;
  }

  private heredocDelimiter(depth: number): Heredoc {
    this.position += 2;
    const tabs = this.source[this.position] === "-";

    if (tabs) {
      this.position += 1;
    }

    this.skipSpace();
    const delimiter = this.word(depth, true);

    return { delimiter: delimiter.text, quoted: delimiter.quoted, tabs };
  }

  private redirect(redirects: Redirects, depth: number, stop: string): void {
    REDIRECT.lastIndex = this.position;
    const operator = REDIRECT.exec(this.source)?.[0] ?? "";
    this.position += operator.length;
    this.skipSpace();
    const target = this.word(depth, false, stop);
    const hereString = operator === "<<<";
    redirects.input ||= target.discovered && operator.startsWith("<") && !hereString;
    redirects.inside ||= target.discoveredInside || (target.discovered && hereString);
  }

  private isExpansion(character: string): boolean {
    return (
      character === "`" ||
      (character === "$" && (this.source[this.position] === "(" || this.atFunctionSubstitution()))
    );
  }

  private atFunctionSubstitution(): boolean {
    return (
      this.source[this.position] === "{" && /[ \t\n|]/u.test(this.source[this.position + 1] ?? "")
    );
  }

  private expansion(character: string, depth: number): Scope {
    if (character === "$") {
      if (this.source[this.position] === "{") {
        this.position += 2;

        return this.scan("}", depth + 1);
      }

      this.position += 1;

      if (this.source[this.position] === "(") {
        this.position += 1;

        return this.arithmetic(depth + 1);
      }
    }

    return this.scan(character === "`" ? "`" : ")", depth + 1);
  }

  private arithmetic(depth: number): Scope {
    if (depth > MAX_SHELL_NESTING_DEPTH_BEFORE_REFUSING) {
      this.blocked = true;
      this.position = this.source.length;

      return { discovered: false, blocked: true };
    }

    let parentheses = 0;
    let discovered = false;

    while (this.position < this.source.length) {
      const character = this.source[this.position] ?? "";
      this.position += 1;

      if (character === "\\") {
        this.position += 1;
      } else if (this.isExpansion(character)) {
        const nested = this.expansion(character, depth);
        discovered ||= nested.discovered;
      } else if (character === "(") {
        parentheses += 1;
      } else if (character === ")") {
        if (parentheses === 0 && this.source[this.position] === ")") {
          this.position += 1;
          break;
        }

        parentheses -= 1;
      }
    }

    return { discovered, blocked: this.blocked };
  }

  private readHeredocs(heredocs: Array<Heredoc>, depth: number): void {
    for (const heredoc of heredocs.splice(0)) {
      const body = this.heredocBody(heredoc);

      if (!heredoc.quoted) {
        this.heredocExpansions(body, depth);
      }
    }
  }

  private line(): string {
    const end = this.source.indexOf("\n", this.position);
    const next = end < 0 ? this.source.length : end + 1;
    const line = this.source.slice(this.position, end < 0 ? next : end);
    this.position = next;

    return line;
  }

  private heredocBody(heredoc: Heredoc): string {
    const lines: Array<string> = [];

    while (this.position < this.source.length) {
      let line = this.line();

      while (
        !heredoc.quoted &&
        /(?:^|[^\\])(?:\\\\)*\\$/u.test(line) &&
        this.position < this.source.length
      ) {
        line = line.slice(0, -1) + this.line();
      }

      const stripped = heredoc.tabs ? line.replace(/^\t+/u, "") : line;

      if (stripped === heredoc.delimiter) {
        break;
      }

      lines.push(stripped);
    }

    return lines.join("\n");
  }

  private heredocExpansions(body: string, depth: number): void {
    const scanner = new ShellScan(body);

    while (scanner.position < body.length) {
      const character = body[scanner.position] ?? "";
      scanner.position += 1;

      if (character === "\\" && /[$`\\\n]/u.test(body[scanner.position] ?? "")) {
        scanner.position += 1;
      } else if (scanner.isExpansion(character)) {
        scanner.expansion(character, depth);
      }
    }

    this.blocked ||= scanner.blocked;
  }
}
