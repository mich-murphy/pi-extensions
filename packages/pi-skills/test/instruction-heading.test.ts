import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { instructionHeading, readInstructionHeading } from "../instruction-heading";

const directories: Array<string> = [];

function openDescriptors(): number {
  return readdirSync("/dev/fd").length;
}

describe("instruction headings", () => {
  afterEach(() => {
    for (const path of directories.splice(0)) {
      rmSync(path, { recursive: true, force: true });
    }
  });

  test.each([
    ["\uFEFF## Agent development ##\r\nBody", "Agent development"],

    ["Working Agreement\n-----------------\nBody", "Working Agreement"],

    ["~~~~\n# Example\n```\n~~~~\n# Real heading", "Real heading"],

    ["    # Code\n# Visible", "Visible"],
    ["# AGENTS.md\n# Later", ""],

    ["---\nunclosed: metadata\n# Not a heading", ""],
  ])("extracts source text from %j", (content, expected) => {
    expect(instructionHeading(content, "/repo/AGENTS.md")).toBe(expected);
  });

  test.each([
    ["Title\r\n=====\r\nBody", "Title"],

    ["# a\u001b[2Jb\u009b", "a [2Jb"],
  ])("never returns a blank or control-character heading for %j", (content, expected) => {
    const heading = instructionHeading(content, "/repo/AGENTS.md");
    expect(heading).toBe(expected);
    expect(heading).toBe(heading.trim());
    expect(heading).not.toMatch(/\p{Cc}/u);
  });

  test("reads a bounded prefix and treats unavailable metadata as optional", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-heading-"));
    directories.push(directory);
    const path = join(directory, "AGENTS.md");
    writeFileSync(path, `# Exact source title\n${"body\n".repeat(20_000)}`);
    await expect(readInstructionHeading(path)).resolves.toBe("Exact source title");
    await expect(readInstructionHeading(join(directory, "missing.md"))).resolves.toBe("");
    writeFileSync(path, `${"body\n".repeat(20_000)}# Too late\n`);
    await expect(readInstructionHeading(path)).resolves.toBe("");
  });

  test("closes the file after reading its heading", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-heading-"));
    directories.push(directory);
    const path = join(directory, "AGENTS.md");
    writeFileSync(path, "# Title\n");
    const before = openDescriptors();

    for (let read = 0; read < 20; read += 1) {
      await expect(readInstructionHeading(path)).resolves.toBe("Title");
    }

    expect(openDescriptors()).toBe(before);
  });
});
