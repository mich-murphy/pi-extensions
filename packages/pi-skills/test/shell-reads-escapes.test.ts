import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, test, vi } from "vitest";
import { pathsReadByCommand } from "../shell-reads";

const cwd = "/repo";

function reads(command: string): ReadonlyArray<string> {
  return pathsReadByCommand(command, cwd).toSorted();
}

function paths(...names: Array<string>): ReadonlyArray<string> {
  return names.map((name) => resolve(cwd, name)).toSorted();
}

describe("escapes inside command substitutions", () => {
  test("a $( ) nested in double quotes keeps its own quotes", () => {
    assert.deepEqual(reads(String.raw`echo $(cat "$(cat ")")")`), paths(")"));
    assert.deepEqual(reads(String.raw`echo $(cat "a$(cat "\")")")`), paths('")'));
    assert.deepEqual(reads(String.raw`echo "$(cat "a)b")"`), paths("a)b"));
  });

  test("a backtick substitution inside $( ) keeps its parenthesis", () => {
    assert.deepEqual(reads('echo $(cat a `cat ")"` b)'), paths(")", "a", "b"));
    assert.deepEqual(reads('echo $(cat "`cat \\")\\"`")'), paths(")"));
  });
});

describe("escapes inside backticks", () => {
  test("an escaped backtick does not close the substitution", () => {
    assert.deepEqual(reads("echo `echo \\`cat f\\``"), paths("f"));
    assert.deepEqual(reads("echo `echo \\`cat 'a b'\\`; cat c`"), paths("a b", "c"));
  });
});

describe("parameter expansions", () => {
  const hidden: ReadonlyArray<string> = [
    "echo ${x:-`cat secret`}",

    "echo ${x:-'}'} ; cat secret",
  ];

  test.each(hidden)("%s", (command) => {
    assert.deepEqual(reads(command), paths("secret"));
  });
});

describe("arithmetic expansions and heredoc bodies", () => {
  const hidden: ReadonlyArray<string> = [
    "echo ${x:-$((cat secret) )}",

    "cat <<EOF\n`cat secret`\nEOF",
    "cat <<EOF\n${x:-$(cat secret)}\nEOF",
  ];

  test.each(hidden)("%j", (command) => {
    assert.deepEqual(reads(command), paths("secret"));
  });

  const seen: ReadonlyArray<string> = ['cat <<EOF\n"\nEOF\ncat secret'];

  test.each(seen)("%j", (command) => {
    assert.deepEqual(reads(command), paths("secret"));
  });

  const literal: ReadonlyArray<string> = [
    "cat <<EOF\n\\$(cat secret)\nEOF",

    "echo $((cat secret))",
  ];

  test.each(literal)("%j reads nothing", (command) => {
    assert.deepEqual(reads(command), []);
  });

  test("a quote in a heredoc body does not start a string", () => {
    assert.deepEqual(reads('cat <<EOF\n"$(cat ")")"\nEOF'), paths(")"));
  });

  test("nested arithmetic expansions are lexed in work linear in the command length", () => {
    const depth = 100;
    const body = `${"$(( $(cat a) + ".repeat(depth)}1${" ))".repeat(depth)}`;
    const command = `echo ${body}`;
    const charAt = vi.spyOn(String.prototype, "charAt");

    try {
      assert.deepEqual(reads(command), paths("a"));
      assert.ok(charAt.mock.calls.length < 50 * command.length);
    } finally {
      charAt.mockRestore();
    }
  });

  test("deeply nested arithmetic stays bounded and keeps the read", () => {
    const body = `${"$(( $(cat a) + ".repeat(5000)}1${" ))".repeat(5000)}`;
    assert.deepEqual(reads(`echo ${body}`), paths("a"));
  });
});
