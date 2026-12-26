import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { Schema } from "effect";
import {
  isBinaryExpression,
  isCallExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isStringLiteral,
  isTaggedTemplateExpression,
  isTemplateExpression,
  SyntaxKind,
} from "typescript/ast";
import type {
  BinaryExpression,
  CallExpression,
  Expression,
  Identifier,
  Node,
  PropertyAccessExpression,
  SourceFile,
  TaggedTemplateExpression,
} from "typescript/ast";
import { createFileSystem } from "typescript/fs";
import { API } from "typescript/sync";

type DiffEntry = { readonly status: string; readonly path: string };
type RemovedTest = { readonly file: string; readonly title: string; readonly removedCount: number };
type CalleeInfo = {
  readonly modifier: string | undefined;
  readonly allowSingleArg: boolean;
  readonly eachTable: Expression | undefined;
  readonly skippedCalls: ReadonlyArray<CallExpression>;
};

const JS_TEST_FILE = /^packages\/.+\.(?:test|spec|live)\.[cm]?[jt]sx?$/u;
const RUST_FILE = /^packages\/.+\.rs$/u;
const PROOF_FILE = /^test-removal-proof\/.+\.json$/u;

const TEST_ROOTS = new Set(["test", "it"]);
const DIRECT_MODIFIERS = new Set(
  "concurrent effect fails flaky live only scoped scopedLive sequential skip todo".split(" "),
);
const CURRIED_MODIFIERS = new Set("each extend for layer prop runIf skipIf".split(" "));

const RUST_TEST_ATTR =
  /^#\[\s*(?:(?:::)?(?:[A-Za-z_]\w*::)*test(?=\s*[\](])|cfg_attr\s*\([^,]+,\s*(?:::)?(?:[A-Za-z_]\w*::)*test(?=\s*[()]))/u;
const RUST_FN_DECL =
  /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:default|const|async|unsafe)\s+|extern(?:\s+"[^"]*")?\s+)*fn\s+(?<name>(?:r#)?[A-Za-z_]\w*)\b/u;

const git = (args: ReadonlyArray<string>): string =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const readBlob = (ref: string, filePath: string): string => git(["show", `${ref}:${filePath}`]);

function parseNameStatus(output: string): Array<DiffEntry> {
  const parts = output.split("\0");
  const entries: Array<DiffEntry> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const path = parts[i + 1];
    if (status !== undefined && status !== "" && path !== undefined && path !== "") {
      entries.push({ status, path });
    }
  }
  return entries;
}

function isStringRawTag(expr: Expression): boolean {
  return (
    isPropertyAccessExpression(expr) &&
    isIdentifier(expr.expression) &&
    expr.expression.text === "String" &&
    expr.name.text === "raw"
  );
}

function readTaggedTitle(
  expr: TaggedTemplateExpression,
  sourceFile: SourceFile,
): string | undefined {
  return isStringRawTag(expr.tag) ? expr.template.getText(sourceFile).slice(1, -1) : undefined;
}

function readConcatenatedTitle(expr: BinaryExpression, sourceFile: SourceFile): string | undefined {
  if (expr.operatorToken.kind !== SyntaxKind.PlusToken) {
    return undefined;
  }
  const left = readTitle(expr.left, sourceFile);
  if (left === undefined) {
    return undefined;
  }
  const right = readTitle(expr.right, sourceFile);
  return right === undefined ? undefined : left + right;
}

function readTitle(expr: Expression | undefined, sourceFile: SourceFile): string | undefined {
  if (expr === undefined) {
    return undefined;
  }
  if (isParenthesizedExpression(expr)) {
    return readTitle(expr.expression, sourceFile);
  }
  if (isStringLiteral(expr)) {
    return expr.text;
  }
  if (isNoSubstitutionTemplateLiteral(expr) || isTemplateExpression(expr)) {
    return expr.getText(sourceFile).slice(1, -1);
  }
  if (isTaggedTemplateExpression(expr)) {
    return readTaggedTitle(expr, sourceFile);
  }
  if (isBinaryExpression(expr)) {
    return readConcatenatedTitle(expr, sourceFile);
  }
  return undefined;
}

function firstTitleInNode(node: Node, sourceFile: SourceFile): string | undefined {
  if (isPropertyAssignment(node)) {
    return firstTitleInNode(node.initializer, sourceFile);
  }
  if (
    isStringLiteral(node) ||
    isNoSubstitutionTemplateLiteral(node) ||
    isTemplateExpression(node) ||
    isTaggedTemplateExpression(node)
  ) {
    const title = readTitle(node, sourceFile);
    if (title !== undefined && title !== "") {
      return title;
    }
  }
  return node.forEachChild((child) => firstTitleInNode(child, sourceFile));
}

function isTableModifier(modifier: string | undefined): boolean {
  return modifier === "each" || modifier === "for";
}

function classifyIdentifierCallee(expr: Identifier): CalleeInfo | undefined {
  return TEST_ROOTS.has(expr.text)
    ? { modifier: undefined, allowSingleArg: false, eachTable: undefined, skippedCalls: [] }
    : undefined;
}

function classifyPropertyCallee(expr: PropertyAccessExpression): CalleeInfo | undefined {
  const inner = classifyCallee(expr.expression);
  if (inner === undefined) {
    return undefined;
  }
  const name = expr.name.text;
  if (DIRECT_MODIFIERS.has(name)) {
    return {
      ...inner,
      modifier: undefined,
      allowSingleArg: inner.allowSingleArg || name === "todo",
    };
  }
  return CURRIED_MODIFIERS.has(name) ? { ...inner, modifier: name } : undefined;
}

function classifyCallCallee(expr: CallExpression): CalleeInfo | undefined {
  const inner = classifyCallee(expr.expression);
  if (inner?.modifier === undefined) {
    return undefined;
  }
  return {
    ...inner,
    modifier: undefined,
    eachTable: isTableModifier(inner.modifier) ? expr.arguments[0] : inner.eachTable,
    skippedCalls: [...inner.skippedCalls, expr],
  };
}

function classifyTaggedCallee(expr: TaggedTemplateExpression): CalleeInfo | undefined {
  const inner = classifyCallee(expr.tag);
  if (inner === undefined || !isTableModifier(inner.modifier)) {
    return undefined;
  }
  return { ...inner, modifier: undefined, eachTable: expr.template };
}

function classifyCallee(expr: Expression): CalleeInfo | undefined {
  if (isParenthesizedExpression(expr)) {
    return classifyCallee(expr.expression);
  }
  if (isIdentifier(expr)) {
    return classifyIdentifierCallee(expr);
  }
  if (isPropertyAccessExpression(expr)) {
    return classifyPropertyCallee(expr);
  }
  if (isCallExpression(expr)) {
    return classifyCallCallee(expr);
  }
  if (isTaggedTemplateExpression(expr)) {
    return classifyTaggedCallee(expr);
  }
  return undefined;
}

function readDirectCallTitle(
  info: CalleeInfo,
  args: CallExpression["arguments"],
  sourceFile: SourceFile,
): string | undefined {
  const minArgs = info.allowSingleArg ? 1 : 2;
  if (args.length < minArgs) {
    return undefined;
  }
  const explicitTitle = readTitle(args[0], sourceFile);
  if (explicitTitle !== undefined) {
    return explicitTitle;
  }
  return info.eachTable === undefined ? undefined : firstTitleInNode(info.eachTable, sourceFile);
}

function readPropCallTitle(
  args: CallExpression["arguments"],
  sourceFile: SourceFile,
): string | undefined {
  if (args.length < 2) {
    return undefined;
  }
  return readTitle(args[0], sourceFile) ?? readTitle(args[1], sourceFile);
}

function extractCallTitle(
  call: CallExpression,
  sourceFile: SourceFile,
): { readonly title: string; readonly skippedCalls: ReadonlyArray<CallExpression> } | undefined {
  const info = classifyCallee(call.expression);
  if (info === undefined) {
    return undefined;
  }
  let title: string | undefined;
  if (info.modifier === undefined) {
    title = readDirectCallTitle(info, call.arguments, sourceFile);
  } else if (info.modifier === "prop") {
    title = readPropCallTitle(call.arguments, sourceFile);
  }
  return title === undefined ? undefined : { title, skippedCalls: info.skippedCalls };
}

function extractJsTitlesFromSourceFile(sourceFile: SourceFile): Array<string> {
  const titles: Array<string> = [];
  const skipped = new Set<Node>();
  const visit = (node: Node): void => {
    if (isCallExpression(node) && !skipped.has(node)) {
      const matched = extractCallTitle(node, sourceFile);
      if (matched !== undefined) {
        titles.push(matched.title);
        for (const inner of matched.skippedCalls) {
          skipped.add(inner);
        }
      }
    }
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);
  return titles;
}

function parseJsFiles(files: ReadonlyArray<readonly [string, string]>): Map<string, Array<string>> {
  const result = new Map<string, Array<string>>();
  if (files.length === 0) {
    return result;
  }
  const virtualFiles: ReadonlyArray<readonly [string, string]> = [
    [
      "/virtual/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          allowJs: true,
          jsx: "preserve",
          noLib: true,
          noResolve: true,
          types: [],
        },
        files: files.map(([path]) => path),
      }),
    ],
    ...files,
  ];
  const api = new API({ cwd: "/virtual" });
  try {
    const snapshot = api.createSnapshot({
      fileSystem: createFileSystem(virtualFiles),
      openProjects: ["/virtual/tsconfig.json"],
    });
    try {
      const program = snapshot.getProjects()[0]?.program;
      if (program !== undefined) {
        for (const [path] of files) {
          const sf = program.getSourceFile(path);
          result.set(path, sf === undefined ? [] : extractJsTitlesFromSourceFile(sf));
        }
      }
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }
  return result;
}

function matchRustFnName(line: string): string | undefined {
  return RUST_FN_DECL.exec(line)?.groups?.name;
}

function processRustLine(
  line: string,
  pendingTest: boolean,
): { readonly pendingTest: boolean; readonly name: string | undefined } {
  if (line === "" || line.startsWith("//")) {
    return { pendingTest, name: undefined };
  }
  if (RUST_TEST_ATTR.test(line)) {
    const inlineName = matchRustFnName(line.replace(/^(?:#\[[^\]]*\]\s*)+/u, ""));
    return { pendingTest: inlineName === undefined, name: inlineName };
  }
  if (!pendingTest || line.startsWith("#[")) {
    return { pendingTest, name: undefined };
  }
  return { pendingTest: false, name: matchRustFnName(line) };
}

function extractRustTestTitles(source: string): Array<string> {
  const names: Array<string> = [];
  let pendingTest = false;
  for (const rawLine of source.split("\n")) {
    const step = processRustLine(rawLine.trim(), pendingTest);
    pendingTest = step.pendingTest;
    if (step.name !== undefined) {
      names.push(step.name);
    }
  }
  return names;
}

function countTitles(titles: ReadonlyArray<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const title of titles) {
    counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  return counts;
}

function findRemovedTests(
  mergeBase: string,
  headRef: string,
  diffEntries: ReadonlyArray<DiffEntry>,
): Array<RemovedTest> {
  const jsSources: Array<readonly [string, string]> = [];
  const targets = diffEntries.filter(
    (entry) =>
      (entry.status === "M" || entry.status === "D") &&
      (JS_TEST_FILE.test(entry.path) || RUST_FILE.test(entry.path)),
  );
  for (const entry of targets) {
    if (JS_TEST_FILE.test(entry.path)) {
      jsSources.push([`/virtual/base/${entry.path}`, readBlob(mergeBase, entry.path)]);
      if (entry.status === "M") {
        jsSources.push([`/virtual/head/${entry.path}`, readBlob(headRef, entry.path)]);
      }
    }
  }
  const jsTitles = parseJsFiles(jsSources);

  const titlesFor = (slot: "base" | "head", ref: string, entry: DiffEntry): Array<string> => {
    if (JS_TEST_FILE.test(entry.path)) {
      return jsTitles.get(`/virtual/${slot}/${entry.path}`) ?? [];
    }
    return extractRustTestTitles(readBlob(ref, entry.path));
  };

  const removed: Array<RemovedTest> = [];
  for (const entry of targets) {
    const baseList = titlesFor("base", mergeBase, entry);
    const headList = entry.status === "D" ? [] : titlesFor("head", headRef, entry);
    const headCounts = countTitles(headList);
    for (const [title, baseCount] of countTitles(baseList)) {
      const headCount = headCounts.get(title) ?? 0;
      if (baseCount > headCount) {
        removed.push({ file: entry.path, title, removedCount: baseCount - headCount });
      }
    }
  }
  return removed.toSorted((left, right) => {
    const byFile = left.file.localeCompare(right.file);
    return byFile === 0 ? left.title.localeCompare(right.title) : byFile;
  });
}

const NonEmptyString = Schema.String.check(Schema.isPattern(/\S/u));
const decodeProofDocument = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      removedTests: Schema.NonEmptyArray(
        Schema.Struct({
          file: NonEmptyString,
          title: NonEmptyString,
          mutationCompare: Schema.optional(
            Schema.Struct({ command: NonEmptyString, lostMutants: Schema.Literal(0) }),
          ),
          plantedFaults: Schema.optional(
            Schema.NonEmptyArray(
              Schema.Struct({ fault: NonEmptyString, caughtBy: NonEmptyString }),
            ),
          ),
        }),
      ),
    }),
  ),
);

const testKey = (filePath: string, title: string): string => `${filePath}\0${title}`;

function parseProofFile(
  proofPath: string,
  content: string,
): { readonly covered: Set<string>; readonly errors: Array<string> } {
  const covered = new Set<string>();
  const errors: Array<string> = [];
  let document: ReturnType<typeof decodeProofDocument>;
  try {
    document = decodeProofDocument(content);
  } catch (error) {
    return {
      covered,
      errors: [`${proofPath}: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  for (const [index, entry] of document.removedTests.entries()) {
    if (entry.mutationCompare === undefined && entry.plantedFaults === undefined) {
      errors.push(
        `${proofPath}: removedTests[${index}] must include "mutationCompare" (with lostMutants: 0) and/or "plantedFaults".`,
      );
    } else {
      covered.add(testKey(entry.file, entry.title));
    }
  }
  return { covered, errors };
}

function resolveDefaultBase(): string {
  const envBase = process.env.BASE_REF ?? process.env.GITHUB_BASE_REF;
  if (envBase !== undefined && envBase !== "") {
    return envBase.includes("/") ? envBase : `origin/${envBase}`;
  }
  return "main";
}

function formatFailureMessage(
  uncovered: ReadonlyArray<RemovedTest>,
  proofErrors: ReadonlyArray<string>,
): string {
  const lines: Array<string> = [];
  if (uncovered.length > 0) {
    lines.push("Removed test cases without a valid proof entry in this PR:");
    for (const item of uncovered) {
      const suffix = item.removedCount > 1 ? ` (x${item.removedCount})` : "";
      lines.push(`- ${item.file}: ${JSON.stringify(item.title)}${suffix}`);
    }
  }
  if (proofErrors.length > 0) {
    lines.push("Invalid test-removal proof file(s):");
    for (const error of proofErrors) {
      lines.push(`- ${error}`);
    }
  }
  lines.push(
    "",
    "Add or update a tracked proof file under test-removal-proof/<name>.json in this PR.",
    'Include a top-level "removedTests" array naming every removed test by "file" and "title",',
    'with "mutationCompare": { "command": "... --compare ...", "lostMutants": 0 }',
    'and/or "plantedFaults": [{ "fault": "...", "caughtBy": "..." }].',
    'See CONTRIBUTING.md, section "Remove a test that adds no detection".',
  );
  return `${lines.join("\n")}\n`;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { base: { type: "string" }, head: { type: "string" } },
    strict: true,
  });

  const baseRef = values.base ?? resolveDefaultBase();
  const headRef = values.head ?? "HEAD";
  const mergeBase = git(["merge-base", baseRef, headRef]).trim();
  const diffEntries = parseNameStatus(
    git(["diff", "--name-status", "-z", "--no-renames", mergeBase, headRef]),
  );

  const removedTests = findRemovedTests(mergeBase, headRef, diffEntries);

  if (removedTests.length > 0) {
    const proofPaths = diffEntries
      .filter(
        (entry) => (entry.status === "A" || entry.status === "M") && PROOF_FILE.test(entry.path),
      )
      .map((entry) => entry.path);

    const covered = new Set<string>();
    const proofErrors: Array<string> = [];

    for (const proofPath of proofPaths) {
      const result = parseProofFile(proofPath, readBlob(headRef, proofPath));
      for (const key of result.covered) {
        covered.add(key);
      }
      proofErrors.push(...result.errors);
    }

    const uncovered = removedTests.filter((item) => !covered.has(testKey(item.file, item.title)));

    if (uncovered.length > 0 || proofErrors.length > 0) {
      process.stderr.write(formatFailureMessage(uncovered, proofErrors));
      process.exitCode = 1;
    }
  }
}
