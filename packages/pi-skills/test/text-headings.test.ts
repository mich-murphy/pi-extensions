import { readFileSync } from "node:fs";
import files from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { instructionHeading, readInstructionHeading } from "../instruction-heading.ts";
import { workspace, writeFile } from "./support/files.ts";

const instruction = "/repo/AGENTS.md";

const excludedPrefixes = [
  ["no prefix", ""],
  ["backtick example", "```\n# Fenced\n```\n"],
  ["tilde example", "~~~~\n# Tilde\n~~~~\n"],
  ["multiline comment", "<!--\n# Commented\n-->\n"],
  ["single-line comment", "<!-- # inline -->\n"],
  ["frontmatter", "---\n# not-a-heading\ntitle: x\n---\n"],
] as const;

const lineFormats = [
  ["LF", "", "\n"],
  ["CRLF", "", "\r\n"],
  ["BOM and LF", "\uFEFF", "\n"],
  ["BOM and CRLF", "\uFEFF", "\r\n"],
] as const;

const directionControls = [
  ["ALM", "\u061C"],
  ["LRM", "\u200E"],
  ["RLM", "\u200F"],
  ["LRE", "\u202A"],
  ["RLE", "\u202B"],
  ["PDF", "\u202C"],
  ["LRO", "\u202D"],
  ["RLO", "\u202E"],
  ["LRI", "\u2066"],
  ["RLI", "\u2067"],
  ["FSI", "\u2068"],
  ["PDI", "\u2069"],
] as const;

describe("Instruction heading metadata", () => {
  test.each([
    ["BOM and closing ATX hashes", "\uFEFF## Agent development ##\r\nBody", "Agent development"],
    ["three spaces and six opening hashes", "   ######\tSix\t##\n# Later", "Six"],
    ["seven opening hashes", "####### Not a title\n# Visible", "Visible"],
    ["four spaces of code indentation", "    # Code\n# Visible", "Visible"],
    ["no whitespace after the hashes", "##Joined\n# Visible", "Visible"],
    ["spaced multiple closing hashes", "# A title    ###  ", "A title"],
    ["multiple spaces in the opener", "#   ##", "##"],
    ["several hashes without an intervening space", "# C##", "C##"],
    ["a hash in a final title word", "# Project#Notes#", "Project#Notes#"],
    ["hashes attached to the title", "# C#", "C#"],
    ["dash Setext underline", "Working Agreement\n-----------------\nBody", "Working Agreement"],
    ["CRLF and equals Setext underline", "Title\r\n=====\r\nBody", "Title"],
    ["CR-only lines", "Title\r=====\rBody", "Title"],
    ["one equals marker with indentation and trailing blanks", "Title\n   =\t \nBody", "Title"],
    [
      "several equals markers with indentation and trailing blanks",
      "Title\n  ==== \t\nBody",
      "Title",
    ],
    ["one dash marker with indentation and trailing blanks", "Title\n   -\t \nBody", "Title"],
    ["several dash markers with indentation and trailing blanks", "Title\n ---- \t\nBody", "Title"],
    ["four-space underline", "Not a title\n    ===\n# Visible", "Visible"],
    ["mixed underline markers", "Not a title\n=-=\n# Visible", "Visible"],
    ["indented Setext candidate", " Not a title\n===\n# Visible", "Visible"],
    ["empty Setext candidate", "Not a title\n\n===\n# Visible", "Visible"],
    ["filename as first title", "# AGENTS.md\n# Later", ""],
    ["case-folded filename as first title", "agents.MD\n===\n# Later", ""],
    ["empty document", "", ""],
    ["plain document", "Body with no title.", ""],
  ])("extracts the first title with %s", (_case, content, expected) => {
    expect(instructionHeading(content, instruction)).toBe(expected);
  });

  test.each(
    excludedPrefixes.flatMap(([label, prefix]) =>
      lineFormats.map(([format, bom, eol]) => [
        `${label} in ${format}`,
        bom + `${prefix}# Actual title\nbody\n`.replaceAll("\n", eol),
      ]),
    ),
  )("finds the real title after %s", (_case, content) => {
    expect(instructionHeading(content, instruction)).toBe("Actual title");
  });

  test.each([
    ["fence after prose", "Inline ``` prose\n# Visible", "Visible"],
    ["mismatched long tilde fence", "~~~~~js\n~~~\n# Hidden\n~~~~~~\n# Visible", "Visible"],
    ["indented fence", "   ```js\n# Hidden\n   ```\n# Visible", "Visible"],
    ["noninitial BOM isn't removed", "\n\uFEFF# Not a heading\n# Visible", "Visible"],
    ["frontmatter closer has no suffix", "---\n---suffix\n# Hidden\n...\n# Visible", "Visible"],
    ["frontmatter closer has no prefix", "---\nprefix...\n# Hidden\n---\n# Visible", "Visible"],
    ["empty frontmatter", "---\n---\n# Visible", "Visible"],
    ["underlined equals signs at the start", "===\n---\n# Later", "==="],
    [
      "different fence characters of the same length",
      "```\n~~~\n# Example\n```\n# Real heading",
      "Real heading",
    ],
    ["wrong fence character", "~~~~\n# Example\n```\n~~~~\n# Real heading", "Real heading"],
    ["too-short closing fence", "````\n```\n# Example\n`````\n# Real heading", "Real heading"],
    ["unclosed fence", "```\n# Not a heading", ""],
    ["unclosed frontmatter", "---\nunclosed: metadata\n# Not a heading", ""],
    ["dot frontmatter closer", "\uFEFF---\n# Hidden\n... \t\n# Visible", "Visible"],
    ["dash frontmatter closer", "---\n# Hidden\n--- \t\n# Visible", "Visible"],
    ["frontmatter opener is exact", "--- \n# Visible", "Visible"],
    ["frontmatter opener is first", "\n---\n# Visible", "Visible"],
    ["inline comment on a title line", "# Example <!-- ignore -->\n# Visible", "Visible"],
    ["candidate before comment", "Example\n<!-- ignore -->\n===\n# Visible", "Visible"],
    ["candidate before fence", "Example\n```\nignored\n```\n===\n# Visible", "Visible"],
  ])("honors exclusion boundaries for %s", (_case, content, expected) => {
    expect(instructionHeading(content, instruction)).toBe(expected);
  });

  test.each([
    ["blank ATX markup", "# \t", ""],
    ["control-only ATX title", "# \u0001\n# Real", "Real"],
    ["ESC and CSI", "# a\u001b[2Jb\u009b", "a [2Jb"],
    ["adjacent Setext controls", "a\u0007\u007fb\u009b\n=====", "a  b"],
    ["empty bidi ATX followed by underline", "# \u202E\n---\n# Real\n", "Real"],
    ["empty bidi Setext followed by underline", "\u202E\n=====\n---\n# Real\n", "Real"],
  ])("returns printable metadata for %s", (_case, content, expected) => {
    expect(instructionHeading(content, instruction)).toBe(expected);
  });

  test.each(directionControls)(
    "replaces %s with a space in either heading form",
    (_case, control) => {
      expect(instructionHeading(`# Notes ${control}gnp.exe\n`, instruction)).toBe("Notes  gnp.exe");
      expect(instructionHeading(`Notes ${control}gnp.exe\n=====\n`, instruction)).toBe(
        "Notes  gnp.exe",
      );
    },
  );
});

function watchRead(handle: FileHandle) {
  return { handle, read: vi.spyOn(handle, "read") };
}

function observeReads(path: string) {
  const originalOpen = files.open;
  const opened: Array<ReturnType<typeof watchRead>> = [];
  const open = vi.spyOn(files, "open").mockImplementation(async (...args) => {
    const handle = await originalOpen(...args);
    if (args[0] === path) {
      opened.push(watchRead(handle));
    }
    return handle;
  });
  syncBuiltinESMExports();
  return {
    opened,
    async [Symbol.asyncDispose]() {
      open.mockRestore();
      syncBuiltinESMExports();
      await Promise.all(
        opened.map(async ({ handle, read }) => {
          read.mockRestore();
          await handle.close();
        }),
      );
    },
  };
}

describe("Instruction heading reads", () => {
  test.each([
    [
      "title before a large body",
      `# Exact source title\n${"body\n".repeat(20_000)}`,
      "Exact source title",
    ],
    ["title after a large body", `${"body\n".repeat(20_000)}# Too late\n`, ""],
    ["title ending at the byte limit", `${"é\n".repeat(21_843)}# Café!\n`, "Café"],
    ["title starting at the byte limit", `${"é\n".repeat(21_845)}\n# Too late\n`, ""],
  ])("reads only the UTF-8 prefix: %s", async (_case, content, expected) => {
    using fixture = workspace();
    const path = writeFile(join(fixture.cwd, "AGENTS.md"), content);
    await expect(readInstructionHeading(path)).resolves.toBe(expected);
    expect(readFileSync(path, "utf8")).toBe(content);
  });

  test("omits metadata when the source is missing", async () => {
    using fixture = workspace();
    await expect(readInstructionHeading(join(fixture.cwd, "missing.md"))).resolves.toBe("");
  });

  test.each([
    ["a successful file read", "AGENTS.md", "Fixture heading", "fulfilled"],
    ["a failed directory read", ".", "", "rejected"],
  ])("closes the opened handle after %s", async (_case, relative, heading, outcome) => {
    using fixture = workspace();
    writeFile(join(fixture.cwd, "AGENTS.md"), "# Fixture heading\n");
    const path = join(fixture.cwd, relative);
    await using reads = observeReads(path);
    await expect(readInstructionHeading(path)).resolves.toBe(heading);
    expect(reads.opened).toHaveLength(1);
    const [file] = reads.opened;
    expect(file?.read).toHaveBeenCalledTimes(1);
    expect(file?.read.mock.settledResults[0]?.type).toBe(outcome);
    expect(file?.handle.fd).toBe(-1);
  });
});
