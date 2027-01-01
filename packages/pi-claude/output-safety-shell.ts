type Word = { text: string; discovered: boolean; discoveredInside: boolean; quoted: boolean };

type Heredoc = { delimiter: string; quoted: boolean; tabs: boolean };

type Redirects = { input: boolean; inside: boolean };

type Scope = { discovered: boolean; blocked: boolean };

const LINE_CONTENT = /[^\n]*/uy;
const WORD_END = /[\s;&|()<>]/u;
const FILE_DESCRIPTOR = /\d+(?=[<>])/uy;
const REDIRECT = /<<<|<>|<&|>>|>&|>\||[<>]/uy;
const GROUP_PREFIXES = new Set(["!", "if", "then", "elif", "else", "do", "while", "until"]);
const BEFORE_CLOSING_BRACE = new Set([...GROUP_PREFIXES, "fi", "done", "esac"]);

type WrapperOptions = ReadonlyMap<string, 1 | 2>;

const ENV_OPTIONS: WrapperOptions = new Map([
  ["-i", 1],
  ["--ignore-environment", 1],
  ["-u", 2],
  ["--unset", 2],
]);
const SUDO_OPTIONS: WrapperOptions = new Map([
  ["-n", 1],
  ["-E", 1],
  ["-H", 1],
  ["-u", 2],
  ["-g", 2],
]);
const NOHUP_OPTIONS: WrapperOptions = new Map();

const WRAPPERS = new Map<string, WrapperOptions>(
  Object.entries({
    command: new Map([["-p", 1]]),
    env: ENV_OPTIONS,
    "/bin/env": ENV_OPTIONS,
    "/usr/bin/env": ENV_OPTIONS,
    sudo: SUDO_OPTIONS,
    "/bin/sudo": SUDO_OPTIONS,
    "/usr/bin/sudo": SUDO_OPTIONS,
    exec: new Map([
      ["-c", 1],
      ["-l", 1],
      ["-a", 2],
    ]),
    nohup: NOHUP_OPTIONS,
    "/bin/nohup": NOHUP_OPTIONS,
    "/usr/bin/nohup": NOHUP_OPTIONS,
    time: new Map([["-p", 1]]),
  }),
);

function assignment(word: Word | undefined): boolean {
  return word !== undefined && /^[A-Za-z_]\w*=/u.test(word.text);
}

function wrapperEnd(words: ReadonlyArray<Word>, start: number, options: WrapperOptions): number {
  let offset = start + 1;

  for (let word = words[offset]; word !== undefined; word = words[offset]) {
    const { text } = word;

    if (text === "--") {
      return offset + 1;
    }

    if (!text.startsWith("-")) {
      break;
    }

    const width = options.get(text);

    if (width !== undefined) {
      offset += width;
    } else if (options === ENV_OPTIONS && text.startsWith("--unset=")) {
      offset += 1;
    } else {
      return start;
    }
  }

  return offset;
}

function commandWords(words: ReadonlyArray<Word>): ReadonlyArray<Word> {
  let offset = 0;
  let shellPrefixes = true;

  for (let word = words[offset]; word !== undefined; word = words[offset]) {
    const { text } = word;

    if (shellPrefixes && (GROUP_PREFIXES.has(text) || assignment(word))) {
      offset += 1;
      continue;
    }

    shellPrefixes &&= text === "time" && !word.quoted;
    const options = WRAPPERS.get(text);

    if (options === undefined) {
      break;
    }

    const end = wrapperEnd(words, offset, options);

    if (end === offset) {
      break;
    }

    offset = end;

    if (options === ENV_OPTIONS) {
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
  return words.every((word) => !word.quoted && reserved.has(word.text));
}

function endsScope(
  character: string,
  stop: string | undefined,
  words: ReadonlyArray<Word>,
): boolean {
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

function continuesLine(line: string): boolean {
  let odd = false;

  for (let offset = line.length - 1; line[offset] === "\\"; offset -= 1) {
    odd = !odd;
  }

  return odd;
}

export function hasExecutableCat(source: string): boolean {
  return new ShellScan(source).hasExecutableCat();
}

const MAX_SHELL_NESTING_DEPTH_BEFORE_REFUSING = 100;

class ShellScan {
  private position = 0;
  private blocked = false;

  constructor(private readonly source: string) {}

  private get current(): string {
    return this.source.charAt(this.position);
  }

  hasExecutableCat(): boolean {
    this.scan();

    return this.blocked;
  }

  private refuseNesting(): false {
    this.blocked = true;
    this.position = this.source.length;

    return false;
  }

  private scan(stop?: string, depth = 0, heredocs: Array<Heredoc> = []): boolean {
    if (depth > MAX_SHELL_NESTING_DEPTH_BEFORE_REFUSING) {
      return this.refuseNesting();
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
      discovered ||= inner;
    };

    for (let character = this.current; character; character = this.current) {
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

    return discovered;
  }

  private reservedBrace(word: Word, words: ReadonlyArray<Word>): boolean {
    return !word.quoted && word.text === "{" && onlyReserved(words, GROUP_PREFIXES);
  }

  private skipToken(
    heredocs: Array<Heredoc>,
    redirects: Redirects,
    depth: number,
    stop: string | undefined,
  ): boolean {
    const character = this.source.charAt(this.position);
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
      this.position = this.lineEnd();
    } else if (
      this.source.startsWith("<<", this.position) &&
      !this.source.startsWith("<<<", this.position)
    ) {
      heredocs.push(this.heredocDelimiter(depth));
    } else {
      return !this.atProcessSubstitution() && this.redirect(redirects, depth, stop);
    }

    return true;
  }

  private lineEnd(): number {
    LINE_CONTENT.lastIndex = this.position;
    LINE_CONTENT.test(this.source);

    return LINE_CONTENT.lastIndex;
  }

  private skipSpace(): void {
    while (true) {
      if (this.source.startsWith("\\\n", this.position)) {
        this.position += 2;
      } else if (/[ \t]/u.test(this.source.charAt(this.position))) {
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

  private word(depth: number, delimiter: boolean, stop?: string): Word {
    const result: Word = { text: "", discovered: false, discoveredInside: false, quoted: false };
    let quote = "";

    for (let character = this.current; character; character = this.current) {
      if (!quote && !delimiter && this.atProcessSubstitution()) {
        this.position += 2;
        const discovered = this.scan(")", depth + 1);
        result.discoveredInside ||= discovered;
        result.text += "\0";
        continue;
      }

      if (!quote && (WORD_END.test(character) || (stop === "`" && character === stop))) {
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
    if (delimiter && !quote && character === "$" && /['"]/u.test(this.current)) {
      result.quoted = true;
      this.readDollarDelimiter(result);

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
    const printsPastWord = this.source.startsWith("${|", this.position - 1);
    const discovered = this.expansion(character, depth);
    result[printsPastWord ? "discoveredInside" : "discovered"] ||= discovered;
    result.text += "\0";
  }

  private readDollarDelimiter(result: Word): void {
    const quote = this.current;
    const start = this.position + 1;
    const end = this.source.indexOf(quote, start);

    if (end === -1) {
      this.blocked = true;
      this.position = this.source.length;

      return;
    }

    const text = this.source.slice(start, end);
    this.position = end + 1;
    this.blocked ||= quote === '"' || text.includes("\\");
    result.text += text;
  }

  private escape(quote: string): string {
    const next = this.source.charAt(this.position);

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

  private redirect(redirects: Redirects, depth: number, stop: string | undefined): boolean {
    REDIRECT.lastIndex = this.position;
    const match = REDIRECT.exec(this.source);

    if (match === null) {
      return false;
    }

    const operator = match[0];
    this.position = REDIRECT.lastIndex;
    this.skipSpace();
    const target = this.word(depth, false, stop);
    const hereString = operator === "<<<";
    redirects.input ||= target.discovered && operator.startsWith("<") && !hereString;
    redirects.inside ||= target.discoveredInside || (target.discovered && hereString);

    return true;
  }

  private isExpansion(character: string): boolean {
    return (
      character === "`" ||
      (character === "$" && (this.source[this.position] === "(" || this.atFunctionSubstitution()))
    );
  }

  private atFunctionSubstitution(): boolean {
    return (
      this.source[this.position] === "{" && /[ \t\n|]/u.test(this.source.charAt(this.position + 1))
    );
  }

  private expansion(character: string, depth: number): boolean {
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

  private arithmetic(depth: number): boolean {
    if (depth > MAX_SHELL_NESTING_DEPTH_BEFORE_REFUSING) {
      return this.refuseNesting();
    }

    let parentheses = 0;
    let discovered = false;

    for (let character = this.current; character; character = this.current) {
      this.position += 1;

      if (character === "\\") {
        this.position += 1;
      } else if (this.isExpansion(character)) {
        const nested = this.expansion(character, depth);
        discovered ||= nested;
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

    return discovered;
  }

  private readHeredocs(heredocs: Array<Heredoc>, depth: number): void {
    for (const heredoc of heredocs.splice(0)) {
      const body = [...this.heredocLines(heredoc)].join("\n");

      if (!heredoc.quoted) {
        this.heredocExpansions(body, depth);
      }
    }
  }

  private line(): string {
    const start = this.position;
    const end = this.lineEnd();
    this.position = Math.min(end + 1, this.source.length);

    return this.source.slice(start, end);
  }

  private *heredocLines(heredoc: Heredoc): Generator<string> {
    while (this.current) {
      let line = this.line();

      while (!heredoc.quoted && this.current && continuesLine(line)) {
        line = line.slice(0, -1) + this.line();
      }

      const stripped = heredoc.tabs ? line.replace(/^\t+/u, "") : line;

      if (stripped === heredoc.delimiter) {
        break;
      }

      yield stripped;
    }
  }

  private heredocExpansions(body: string, depth: number): void {
    const scanner = new ShellScan(body);

    for (let character = scanner.current; character; character = scanner.current) {
      scanner.position += 1;

      if (character === "\\" && /[$`\\]/u.test(scanner.current)) {
        scanner.position += 1;
      } else if (scanner.isExpansion(character)) {
        scanner.expansion(character, depth);
      }
    }

    this.blocked ||= scanner.blocked;
  }
}
