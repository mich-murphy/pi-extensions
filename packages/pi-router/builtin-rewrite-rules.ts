import type { RewriteInput } from "./contract.ts";
import type { Change } from "./rewriter-helpers.ts";
import { rewriteBashToolResults, truncateText } from "./rewriter-helpers.ts";

const GREP_NAMES = new Set(["grep", "rg", "egrep", "fgrep", "ggrep"]);
function hasAnsi(text: string) {
  return text.includes("\u001b") || text.includes("\u009b");
}

function gitArgs([git, ...args]: ReadonlyArray<string>, name: string) {
  if (git !== "git") {
    return undefined;
  }
  let index = 0;
  while (args[index]?.startsWith("-") === true) {
    const option = args[index++] ?? "";
    if (option === "-C") {
      index += 1;
    } else if (!/^(?:-P|--no-pager|-C.+)$/u.test(option)) {
      return undefined;
    }
  }
  return args[index] === name ? args.slice(index + 1) : undefined;
}

function linesOf(text: string) {
  return text.replace(/\n$/u, "").split("\n");
}

function joined(lines: ReadonlyArray<string>, original: string) {
  return lines.join("\n") + (original.endsWith("\n") ? "\n" : "");
}

type DiffLine = { line: string; originals: number; protected: boolean };

function hunkSize(line: string) {
  const match = /^@@ -\d+(?:,(?<old>\d+))? \+\d+(?:,(?<next>\d+))? @@/u.exec(line);
  return match === null
    ? undefined
    : { old: Number(match.groups?.old ?? 1), next: Number(match.groups?.next ?? 1) };
}

function hunkLine(line: string, hunk: NonNullable<ReturnType<typeof hunkSize>>) {
  const prefix = line[0];
  const old = prefix === "-" || prefix === " ";
  const next = prefix === "+" || prefix === " ";
  if ((!old && !next) || (old && hunk.old === 0) || (next && hunk.next === 0)) {
    return undefined;
  }
  hunk.old -= Number(old);
  hunk.next -= Number(next);
  return prefix === " " ? "context" : "change";
}

const PATCH_HEADER =
  /^(?:diff --git |index |--- |\+\+\+ |(?:new |deleted )file mode |(?:old|new) mode |(?:dis)?similarity index |(?:rename|copy) (?:from|to) )/u;
const NO_NEWLINE = String.raw`\ No newline at end of file`;

function diffRows(lines: ReadonlyArray<string>) {
  let hunk: ReturnType<typeof hunkSize>;
  let fileHeader = 0;
  return lines.map((line) => {
    const header = hunkSize(line);
    if (header !== undefined) {
      if (hunk !== undefined && (hunk.old !== 0 || hunk.next !== 0)) {
        return "invalid";
      }
      hunk = header;
      return "patch";
    }
    const part = hunk === undefined ? undefined : hunkLine(line, hunk);
    if (part !== undefined) {
      return part;
    }
    if (/^[+ -]/u.test(line)) {
      const expected = ["--- ", "+++ "][fileHeader++];
      return hunk === undefined && expected !== undefined && line.startsWith(expected)
        ? "patch"
        : "invalid";
    }
    return hunk === undefined && PATCH_HEADER.test(line) ? "patch" : "outside";
  });
}

function shrinkDiffSection(lines: ReadonlyArray<string>) {
  const rows = diffRows(lines);
  if (rows.includes("invalid")) {
    return undefined;
  }
  let changed = 0;
  let omitted = 0;
  const retained: Array<DiffLine> = [];
  for (const [index, line] of lines.entries()) {
    const kind = rows[index];
    if (kind === "change" && ++changed > 100) {
      if (lines[index + 1] === NO_NEWLINE) {
        return undefined;
      }
      omitted += 1;
    } else {
      retained.push({ line, originals: 1, protected: kind === "outside" });
    }
  }
  if (omitted > 0) {
    retained.push({
      line: `[${omitted} more changed lines in this file]`,
      originals: omitted,
      protected: false,
    });
  }
  return retained;
}

function lineWindow(args: ReadonlyArray<string>) {
  return (
    args.every((arg) => !/\s/u.test(arg)) &&
    /^(?:(?:-n |--lines[= ]|-n?)?[+-]?\d+|-q|--quiet)?(?: ?--)?$/u.test(args.join(" "))
  );
}

function stdinFilter([name, ...args]: ReadonlyArray<string>, diff: boolean): boolean {
  if (name === "head" || name === "tail") {
    return lineWindow(args);
  }
  if (name === "cat") {
    return (
      /^(?:-u )*(?:-- )?(?:- )?$/u.test(args.map((arg) => `${arg} `).join("")) &&
      args.every((arg) => !/\s/u.test(arg))
    );
  }
  if (name === "sed") {
    return (
      diff &&
      /^(?:-n )?(?:-e )?\d+(?:,(?:\d+|\$))?[pd]$/u.test(args.join(" ")) &&
      args.every((arg) => !/\s/u.test(arg))
    );
  }
  return (
    name === "sort" &&
    !diff &&
    args.every((arg) => /^-[bdfghinMruV]+$|^--(?:reverse|unique)$/u.test(arg))
  );
}

function diffInvocation([first, ...pipes]: ReadonlyArray<ReadonlyArray<string>>): boolean {
  const args = gitArgs(first ?? [], "diff");
  const end = args?.indexOf("--") ?? -1;
  return (
    args !== undefined &&
    (end < 0 ? args : args.slice(0, end)).every(
      (arg) =>
        !arg.startsWith("-") ||
        /^(?:-p|-U\d+|--unified=\d+|--no-color|--cached|--staged|--no-ext-diff|--no-textconv)$/u.test(
          arg,
        ),
    ) &&
    pipes.every((argv) => stdinFilter(argv, true))
  );
}

function shrinkDiff(lines: ReadonlyArray<string>): Array<string> | undefined {
  const sections: Array<Array<string>> = [[]];
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      sections.push([]);
    }
    sections.at(-1)?.push(line);
  }
  const parsed = sections.map((section) => shrinkDiffSection(section));
  if (parsed.some((section) => section === undefined)) {
    return undefined;
  }
  const shortened = parsed.flatMap((section, file) =>
    (section ?? []).map((entry) => ({ ...entry, file })),
  );
  if (shortened.length <= 500) {
    return shortened.map(({ line }) => line);
  }
  const omitted = shortened.slice(499);
  if (omitted.some((entry) => entry.protected)) {
    return undefined;
  }
  const files = new Set(omitted.map(({ file }) => file)).size;
  let originals = 0;
  for (const entry of omitted) {
    originals += entry.originals;
  }
  return [
    ...shortened.slice(0, 499).map(({ line }) => line),
    `[${originals} more lines in ${files} files]`,
  ];
}

function silentSetup([name, ...args]: ReadonlyArray<string>): boolean {
  if (name === "cd") {
    return args.length === 1 && /^[^-\r\n][^\r\n]*$/u.test(args[0] ?? "");
  }
  if (name === "export") {
    return args.length > 0 && args.every((arg) => /^[a-zA-Z_]\w*=[^\r\n]*$/u.test(arg));
  }
  if (name === "set") {
    return (
      args.every((arg) => !/\s/u.test(arg)) &&
      /^(?:-[eu]+|-[eu]*o (?:pipefail|errexit|nounset))$/u.test(args.join(" "))
    );
  }
  return name === undefined;
}

function finalOutput(invocation: Parameters<Change>[0]["invocation"]) {
  if (invocation.uncertainFinalOutput === true || invocation.unsafePipelines !== undefined) {
    return [];
  }
  return invocation.pipelines
    .slice(0, -1)
    .every(([argv, ...rest]) => argv !== undefined && rest.length === 0 && silentSetup(argv))
    ? (invocation.pipelines.at(-1) ?? [])
    : [];
}

const compactDiff: Change = ({ invocation, text }) => {
  if (
    invocation.redirectedStdin === true ||
    hasAnsi(text) ||
    !diffInvocation(finalOutput(invocation))
  ) {
    return undefined;
  }
  const lines = linesOf(text);
  if (
    lines.length < 25 ||
    !lines.some((line) => /^(?:diff --git|@@) /u.test(line)) ||
    lines.some((line) => /^(?:diff --(?:cc|combined) |@@@)/u.test(line))
  ) {
    return undefined;
  }
  const output = shrinkDiff(lines);
  return output === undefined ? undefined : joined(output, text);
};

const STATUS_SECTIONS = new Map([
  ["Changes to be committed:", "staged"],
  ["Changes not staged for commit:", "unstaged"],
  ["Unmerged paths:", "unmerged"],
  ["Untracked files:", "untracked"],
]);
const STATUS_CODES = new Map([
  ["modified", "M"],
  ["new file", "A"],
  ["deleted", "D"],
  ["renamed", "R"],
  ["copied", "C"],
  ["typechange", "T"],
  ["both deleted", "DD"],
  ["added by us", "AU"],
  ["deleted by them", "UD"],
  ["added by them", "UA"],
  ["deleted by us", "DU"],
  ["both added", "AA"],
  ["both modified", "UU"],
]);
const STATUS_PREFIX = new Map([
  ["staged", /^[MADRCT]$/u],
  ["unstaged", /^[MDT]$/u],
  ["unmerged", /^[ADU]{2}$/u],
]);

function fileStatus(section: string, line: string) {
  if (section === "untracked") {
    return `?? ${line.slice(1)}`;
  }
  const label = /^\t(?<label>[^:]+):/u.exec(line)?.groups?.label ?? "";
  const code = STATUS_CODES.get(label);
  const padding = `\t${`${label}:`.padEnd(section === "unmerged" ? 17 : 12)}`;
  if (
    code === undefined ||
    STATUS_PREFIX.get(section)?.test(code) !== true ||
    !line.startsWith(padding) ||
    line.length === padding.length
  ) {
    return undefined;
  }
  const prefix = section === "unstaged" ? ` ${code}` : code.padEnd(2);
  return `${prefix} ${line.slice(padding.length)}`;
}

const STATUS_HINTS = new Map([
  [
    "staged",
    /^ {2}\(use "git (?:restore --staged|rm --cached|reset HEAD) <file>\.\.\." to unstage\)$/u,
  ],
  [
    "unstaged",
    /^ {2}\(use "git (?:add(?:\/rm)? <file>\.\.\." to update what will be committed|(?:restore|checkout --) <file>\.\.\." to discard changes in working directory)\)$/u,
  ],
  [
    "unmerged",
    /^ {2}\(use "git (?:restore --staged <file>\.\.\." to unstage|add <file>\.\.\." to mark resolution|add\/rm <file>\.\.\." as appropriate to mark resolution)\)$/u,
  ],
  ["untracked", /^ {2}\(use "git add <file>\.\.\." to include in what will be committed\)$/u],
]);
const STATUS_END = new Map([
  [
    'no changes added to commit (use "git add" and/or "git commit -a")',
    "no changes added to commit",
  ],
  ["nothing to commit, working tree clean", "nothing to commit, working tree clean"],
  [
    'nothing added to commit but untracked files present (use "git add" to track)',
    "nothing added to commit but untracked files present",
  ],
  ['nothing to commit (create/copy files and use "git add" to track)', "nothing to commit"],
]);
const STATUS_HEADER = /^(?:On branch [^\s]+|HEAD detached (?:at|from) [^\s]+)$/u;
const TRACKING = [
  [/^(?:No commits yet|Your branch is up to date with '[^']+'\.)$/u],
  [
    /^Your branch is ahead of '[^']+' by (?:1 commit|(?:[2-9]|[1-9]\d+) commits)\.$/u,
    undefined,
    '  (use "git push" to publish your local commits)',
  ],
  [
    /^Your branch is behind '[^']+' by (?:1 commit|(?:[2-9]|[1-9]\d+) commits), and can be fast-forwarded\.$/u,
    undefined,
    '  (use "git pull" to update your local branch)',
  ],
  [
    /^Your branch and '[^']+' have diverged,$/u,
    /^and have [1-9]\d* and [1-9]\d* different commits each, respectively\.$/u,
    '  (use "git pull" if you want to integrate the remote branch with yours)',
  ],
] as const;

function statusSection(section: string, lines: ReadonlyArray<string>) {
  let consumed = 0;
  const hints = STATUS_HINTS.get(section);
  const seen = new Set<string>();
  while (hints?.test(lines[consumed] ?? "") === true) {
    const hint = lines[consumed++] ?? "";
    if (seen.has(hint)) {
      return undefined;
    }
    seen.add(hint);
  }
  const entries: Array<string> = [];
  while (lines[consumed]?.startsWith("\t") === true) {
    const line = lines[consumed++] ?? "";
    const entry = fileStatus(section, line);
    if (entry === undefined || line.length < 2) {
      return undefined;
    }
    entries.push(entry);
  }
  if (entries.length === 0) {
    return undefined;
  }
  const limit = section === "untracked" ? 10 : 15;
  const rest = entries.length - limit;
  return {
    consumed,
    output: [...entries.slice(0, limit), ...(rest > 0 ? [`[${rest} more]`] : [])],
  };
}

function statusStart(lines: ReadonlyArray<string>) {
  const branch = lines[0] ?? "";
  if (!STATUS_HEADER.test(branch)) {
    return undefined;
  }
  const start = lines[1] === "" ? 2 : 1;
  const tracking = TRACKING.find(
    ([first, more]) =>
      first.test(lines[start] ?? "") && (more === undefined || more.test(lines[start + 1] ?? "")),
  );
  const branchLine = branch.replace(/^On branch /u, "## ");
  if (tracking === undefined) {
    return { end: start, output: [branchLine] };
  }
  const [, more, hint] = tracking;
  const afterFacts = start + (more === undefined ? 1 : 2);
  const afterHint = afterFacts + Number(hint !== undefined && lines[afterFacts] === hint);
  return {
    end: afterHint + Number(lines[afterHint] === ""),
    output: [branchLine, ...lines.slice(1, afterFacts)],
  };
}

const STATUS_ORDER = ["staged", "unmerged", "unstaged", "untracked"];

function shrinkStatus(lines: ReadonlyArray<string>) {
  const start = statusStart(lines);
  if (start === undefined) {
    return undefined;
  }
  const { output } = start;
  let last = -1;
  let index = start.end;
  while (index < lines.length) {
    const line = lines[index++] ?? "";
    const fact = STATUS_END.get(line);
    if (fact !== undefined && index === lines.length) {
      return [...output, fact];
    }
    const section = STATUS_SECTIONS.get(line) ?? "";
    const order = STATUS_ORDER.indexOf(section);
    if (order <= last) {
      return undefined;
    }
    const parsed = statusSection(section, lines.slice(index));
    if (parsed === undefined) {
      return undefined;
    }
    output.push(...parsed.output);
    index += parsed.consumed;
    index += Number(lines[index] === "");
    last = order;
  }
  return last < 0 ? undefined : output;
}

const compactStatus: Change = ({ invocation, text }) => {
  const [argv, ...pipes] = finalOutput(invocation);
  const args = gitArgs(argv ?? [], "status");
  if (
    pipes.length > 0 ||
    invocation.redirectedStdin === true ||
    hasAnsi(text) ||
    args?.every((arg) =>
      /^(?:--long|--no-ahead-behind|--untracked-files=(?:no|normal|all))$/u.test(arg),
    ) !== true
  ) {
    return undefined;
  }
  const output = shrinkStatus(linesOf(text));
  return output === undefined ? undefined : joined(output, text);
};

const SEARCH_FLAGS = new Map(
  Object.entries({
    "with-filename": "H",
    "no-filename": "h",
    "line-number": "n",
    "no-line-number": "N",
    "ignore-case": "i",
    "fixed-strings": "F",
    "invert-match": "v",
    "word-regexp": "w",
    regexp: "e",
    file: "f",
    "max-count": "m",
    recursive: "r",
    "dereference-recursive": "R",
    glob: "g",
    type: "t",
    "smart-case": "S",
    "case-sensitive": "s",
  }),
);

type Search = { flags: string; paths: Array<string> };

const GNU_SEARCH = /^(?<simple>[HhniFvwxEGsIarR]*)(?:(?<operand>[efm])(?<suffix>.*))?$/su;
const RG_SEARCH = /^(?<simple>[HhnNiFvwxSsu]*)(?:(?<operand>[efmgt])(?<suffix>.*))?$/su;

function optionFlags(
  flags: string,
  attached: string | undefined,
  args: Array<string>,
  rg: boolean,
) {
  const parsed = (rg ? RG_SEARCH : GNU_SEARCH).exec(flags)?.groups;
  if (parsed === undefined) {
    return undefined;
  }
  const { simple = "", operand, suffix = "" } = parsed;
  if (operand === undefined) {
    return attached === undefined ? simple : undefined;
  }
  const value = attached ?? (suffix === "" ? args.shift() : suffix);
  return value === undefined || (operand === "m" && !/^\d+$/u.test(value))
    ? undefined
    : `${simple}${operand}`;
}

function searchOption(arg: string, args: Array<string>, rg: boolean) {
  if (
    arg === "--color=never" ||
    (rg && /^--(?:hidden|no-ignore|no-heading|no-config)$/u.test(arg))
  ) {
    return "";
  }
  if (!arg.startsWith("--")) {
    const flags = arg.slice(1);
    return rg && /^[HnNiFvwxSsu]*h/u.test(flags)
      ? undefined
      : optionFlags(flags, undefined, args, rg);
  }
  const { name = "", attached } =
    /^--(?<name>[^=]+)(?:=(?<attached>[\s\S]*))?$/u.exec(arg)?.groups ?? {};
  const flags = SEARCH_FLAGS.get(name);
  return flags === undefined || (!rg && name === "case-sensitive")
    ? undefined
    : optionFlags(flags, attached, args, rg);
}

function searchArgs(args: Array<string>, rg: boolean): Search | undefined {
  let flags = "";
  const operands: Array<string> = [];
  let options = true;
  for (let arg = args.shift(); arg !== undefined; arg = args.shift()) {
    if (options && arg === "--") {
      options = false;
    } else if (options && arg.startsWith("-") && arg !== "-") {
      const parsed = searchOption(arg, args, rg);
      if (parsed === undefined) {
        return undefined;
      }
      flags += parsed;
    } else {
      operands.push(arg);
    }
  }
  const patterns = /[ef]/u.test(flags);
  return patterns || operands.length > 0
    ? { flags, paths: patterns ? operands : operands.slice(1) }
    : undefined;
}

type Frame = {
  files: ReadonlyArray<string>;
  kind: "line" | "file" | "both" | "plain";
  roots?: ReadonlyArray<string>;
};

function grepCommand(
  [argv, ...pipes]: ReadonlyArray<ReadonlyArray<string>>,
  invocation: Parameters<Change>[0]["invocation"],
) {
  const [name, ...args] = argv ?? [];
  if (!GREP_NAMES.has(name ?? "") || !pipes.every((pipe) => stdinFilter(pipe, false))) {
    return undefined;
  }
  const rg = name === "rg";
  const search = searchArgs(args, rg);
  if (
    search === undefined ||
    search.paths.some((path) => hasAnsi(path) || /[:\r\n~]/u.test(path))
  ) {
    return undefined;
  }
  const stdin = invocation.redirectedStdin === true;
  const standalone = invocation.pipelines.length === 1 && pipes.length === 0;
  return searchFrame(search, rg, stdin, standalone);
}

function plainSearch(
  paths: ReadonlyArray<string>,
  filename: string | undefined,
): Frame | undefined {
  if (paths.length === 0 || paths.includes("-") || filename === "h") {
    return undefined;
  }
  return filename === "H" || paths.length > 1 ? { kind: "plain", files: paths } : undefined;
}

function searchFrame(
  { flags, paths }: Search,
  rg: boolean,
  stdin: boolean,
  standalone: boolean,
): Frame | undefined {
  const filename = flags.match(/[Hh]/gu)?.at(-1);
  const numbered = flags.match(/[nN]/gu)?.at(-1) === "n";
  const recursive = /[rR]/u.test(flags);
  if (!numbered) {
    return !rg && !recursive && standalone && !stdin ? plainSearch(paths, filename) : undefined;
  }
  if ((stdin && paths.length > 0) || (paths.length > 1 && paths.includes("-"))) {
    return undefined;
  }
  return rg ? rgFrame(paths, filename, stdin) : gnuFrame(paths, filename, recursive);
}

function pathRoot(path: string) {
  return path === "." || path === "./" ? "" : `${path.replace(/^\.\//u, "").replace(/\/$/u, "")}/`;
}

function rgFrame(
  paths: ReadonlyArray<string>,
  filename: string | undefined,
  stdin: boolean,
): Frame | undefined {
  if (stdin || paths[0] === "-") {
    return { kind: filename === "H" ? "file" : "line", files: [] };
  }
  if (filename === "h") {
    return undefined;
  }
  return {
    kind: paths.length === 1 && filename === undefined ? "both" : "file",
    files: paths,
    roots: paths.map((path) => pathRoot(path)),
  };
}

function gnuFrame(
  paths: ReadonlyArray<string>,
  filename: string | undefined,
  recursive: boolean,
): Frame | undefined {
  const single = paths.length <= 1 && !recursive;
  if (filename === "h" && !single) {
    return undefined;
  }
  if (recursive) {
    return {
      kind: "file",
      files: filename === "H" || paths.length > 1 ? paths : [],
      roots: paths.map((path) => pathRoot(path)),
    };
  }
  return single && filename !== "H" ? { kind: "line", files: [] } : { kind: "file", files: paths };
}

function inNumberedScope(name: string, { files, roots }: Frame) {
  return roots === undefined || roots.length === 0
    ? files.length === 0
    : roots.some((root) => name.startsWith(root));
}

function couldBeFileMatch(line: string, frame: Frame) {
  const file = /^[^\r\n]+?(?=:[1-9]\d*:)/u.exec(line)?.[0];
  return file !== undefined && inNumberedScope(file.replace(/^\.\//u, ""), frame);
}

function numberedFile(line: string, frame: Frame) {
  const { files, roots } = frame;
  const match = /^(?<file>[^:\r\n]+):[1-9]\d*:(?<text>.*)$/su.exec(line)?.groups;
  const file = match?.file;
  if (file === undefined) {
    return undefined;
  }
  const name = file.replace(/^\.\//u, "");
  if (files.includes(file) || (roots !== undefined && files.includes(name))) {
    return file;
  }
  const ambiguous = /(?:^|:)[1-9]\d*:/u.test(match?.text ?? "");
  return !ambiguous && inNumberedScope(name, frame) ? file : undefined;
}

function matchFile(line: string, frame: Frame) {
  const { kind, files } = frame;
  if (kind === "plain") {
    const colon = line.indexOf(":");
    const file = line.slice(0, colon);
    return colon >= 0 && files.includes(file) ? file : undefined;
  }
  if ((kind === "line" || kind === "both") && /^[1-9]\d*:/u.test(line)) {
    return "";
  }
  return kind === "line" ? undefined : numberedFile(line, frame);
}

type MatchCount = { last: number; shown: number; omitted: number };
type KeptMatch = { line: string; file: string | undefined };

function omittedMatches(count: number, file: string) {
  const label = `[${count} more matches`;
  return file === "" ? `${label}]` : `${label} in ${truncateText(file, 250 - label.length - 5)}]`;
}

function shrinkMatches(
  lines: ReadonlyArray<string>,
  files: ReadonlyArray<string | undefined>,
): Array<string> {
  const kept: Array<KeptMatch> = [];
  const counts = new Map<string, MatchCount>();
  let omitted = 0;
  let shown = 0;
  for (const [index, line] of lines.entries()) {
    const file = files[index];
    if (file === undefined) {
      kept.push({ line, file });
      continue;
    }
    const count = counts.get(file) ?? { last: -1, shown: 0, omitted: 0 };
    counts.set(file, count);
    if (count.shown >= 25) {
      count.omitted += 1;
    } else if (shown >= 200) {
      omitted += 1;
    } else {
      count.last = kept.length;
      count.shown += 1;
      shown += 1;
      kept.push({ line: truncateText(line, 250), file });
    }
  }
  const output = kept.flatMap(({ line, file }, index) => {
    const count = file === undefined ? undefined : counts.get(file);
    return count?.last === index && count.omitted > 0
      ? [line, omittedMatches(count.omitted, file ?? "")]
      : [line];
  });
  if (omitted > 0) {
    output.push(`[${omitted} more matches]`);
  }
  return output;
}

const compactGrep: Change = ({ invocation, text }) => {
  const format = grepCommand(finalOutput(invocation), invocation);
  const lines = linesOf(text);
  if (format === undefined || lines.length < 30 || hasAnsi(text)) {
    return undefined;
  }
  const files = lines.map((line) => matchFile(line, format));
  if (
    (format.kind === "plain" && files.includes(undefined)) ||
    ((format.kind === "file" || format.kind === "both") &&
      lines.some((line, i) => files[i] === undefined && couldBeFileMatch(line, format))) ||
    (format.kind === "both" &&
      files.includes("") &&
      files.some((file) => file !== undefined && file !== ""))
  ) {
    return undefined;
  }
  return files.filter((file) => file !== undefined).length * 10 >= lines.length * 9
    ? joined(shrinkMatches(lines, files), text)
    : undefined;
};

export function applyBuiltinRewriteRules(
  input: RewriteInput,
  { enabled }: { enabled: ReadonlyArray<string> },
) {
  let { messages } = input.request.context;
  for (const [id, change] of Object.entries({
    compact_git_diff: compactDiff,
    compact_git_status: compactStatus,
    compact_grep: compactGrep,
  })) {
    if (enabled.includes(id)) {
      ({ messages } = rewriteBashToolResults(
        {
          ...input,
          request: { ...input.request, context: { ...input.request.context, messages } },
        },
        change,
        false,
      ));
    }
  }
  return { messages };
}
