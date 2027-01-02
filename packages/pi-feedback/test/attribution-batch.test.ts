import { describe, expect, test } from "vitest";
import { isParallelBatch, isReadOnlyTool } from "../batch.ts";
import { createNestedTracker } from "../nested.ts";
import type { ToolSource } from "../owner.ts";
import { builtin } from "./support/index.ts";

const file = "/tmp/project-123/item-123";
const dir = "/tmp/project-123";
const missing = `ENOENT: '${file}'`;
const extensionRead = {
  name: "read",
  sourceInfo: { path: "/extensions/read.ts", source: "extension" },
};
const hint = { ...extensionRead, annotations: { readOnlyHint: true } };
const peerName = "read";
const failing = (path = file) => ({ id: "target", name: "read", args: { files: [{ path }] } });
const peer = (reference: string, id = "peer") => ({
  id,
  name: peerName,
  args: { inputs: [[{ target: `copy '${reference}'` }]] },
});

describe("parallel batch attribution", () => {
  test.each([
    ["exact file, unknown writer", file, missing, undefined, "peer", true],
    ["exact directory, non-annotated extension read", dir, missing, extensionRead, "peer", true],
    ["args-only nested path", file, "cannot find requested item", extensionRead, "peer", true],
    [
      "shallow directory",
      "/tmp",
      "ENOENT: '/tmp/item-123'",
      extensionRead,
      "peer",
      false,
      "/tmp/item-123",
    ],
    ["sibling directory", "/tmp/project-123-old/item-123", missing, extensionRead, "peer", false],
    ["longer filename", `${file}-old`, missing, extensionRead, "peer", false],
    ["same ending under another root", `/elsewhere${file}`, missing, extensionRead, "peer", false],
    ["same ending under a dashed root", `/else-${file}`, missing, extensionRead, "peer", false],
    ["same ending under home", `~${file}`, missing, extensionRead, "peer", false],
    ["same ending under a variable", `$ROOT${file}`, missing, extensionRead, "peer", false],
    ["directory under another root", `/elsewhere${dir}`, missing, extensionRead, "peer", false],
    ["braced variable", `\${ROOT}${file}`, missing, extensionRead, "peer", false],
    ["command substitution", `$(pwd)${file}`, missing, extensionRead, "peer", false],
    ["redirect", `echo x >${file}`, missing, extensionRead, "peer", true],
    ["long option value", `--out=${file}`, missing, extensionRead, "peer", true],
    ["short option value", `-o${file}`, missing, extensionRead, "peer", true],
    ["file URL", `file://${file}`, missing, extensionRead, "peer", true],
    ["file URL with a host", `file://localhost${file}`, missing, extensionRead, "peer", true],
    ["combined short options", `tar -cf${file} src`, missing, extensionRead, "peer", true],
    ["escaped slash", `touch \\${file}`, missing, extensionRead, "peer", true],
    ["piped command", `/bin/cat|${file}`, missing, extensionRead, "peer", true],
    ["escaped newline", String.raw`/bin/cat\n${file}`, missing, extensionRead, "peer", true],
    ["second mention is exact", `/elsewhere${file} ${file}`, missing, extensionRead, "peer", true],
    ["self only", file, missing, extensionRead, "target", false],
    ["builtin read", file, missing, builtin("read", false), "peer", false],
    ["annotated extension", file, missing, hint, "peer", false],
    ["otherwise valid permission error", file, `EACCES: '${file}'`, extensionRead, "peer", false],
  ] satisfies ReadonlyArray<
    readonly [string, string, string, ToolSource | undefined, string, boolean, string?]
  >)(
    "needs a plausible competing writer: %s",
    (_, reference, error, metadata, id, expected, failedPath = file) => {
      const target = failing(failedPath);
      expect(
        isParallelBatch(target, error, [target, peer(reference, id)], () =>
          isReadOnlyTool(metadata),
        ),
      ).toBe(expected);
    },
  );

  test("ignores trailing prose ellipses in a missing-file diagnostic", () => {
    const target = { id: "target", name: "read", args: {} };
    expect(
      isParallelBatch(target, `Cannot find ${file}...`, [target, peer(file)], () => false),
    ).toBe(true);
  });

  test("matches a writer path at the start of an independent argument", () => {
    const target = failing();
    const writer = {
      id: "writer",
      name: "write",
      args: { label: "output", file, contents: "payload" },
    };
    expect(isParallelBatch(target, missing, [target, writer], () => false)).toBe(true);
  });

  test("matches a very long failed path", { timeout: 2000 }, () => {
    const long = `${file}${".".repeat(100_000)}a`;
    const calls = [failing(long), peer(long)];
    expect(isParallelBatch(failing(long), missing, calls, () => false)).toBe(true);
  });

  test("checks long repeated paths without rescanning them", { timeout: 2000 }, () => {
    const calls = [failing(), peer(file.repeat(8000))];
    expect(isParallelBatch(failing(), missing, calls, () => false)).toBe(false);
  });

  test.each(["read", "ls", "grep", "find", "bash"])(
    "recognizes read-only builtin metadata for %s",
    (name) => {
      expect(isReadOnlyTool(builtin(name, false))).toBe(name !== "bash");
      expect(isReadOnlyTool({ ...extensionRead, name })).toBe(false);
    },
  );

  test.each(["ENOENT", "no such file", "not found", "does not exist", "cannot find"])(
    "requires an absolute path even for %s",
    (error) => {
      const scalarArgs = { ...failing(), args: { values: [6, true, null, "./item-123"] } };
      const calls = [scalarArgs, peer(file)];
      expect(isParallelBatch(scalarArgs, `${error}: ${file}.`, calls, () => false)).toBe(true);
      expect(isParallelBatch(scalarArgs, error, calls, () => false)).toBe(false);
    },
  );
});

const child = { toolCallId: "target", toolName: "read", parentToolCallId: "root" };
const rootEnd = { toolCallId: "root", toolName: "codemode", isError: true };
const missingChild = "ENOENT: no such file 'p/1.txt'";
const rethrow = `Script failed\nScript error:\n${missingChild}`;

describe("nested call tracking", () => {
  test("batches overlapping children in start order, excluding finished, later and foreign calls", () => {
    const tracker = createNestedTracker();
    const earlier = { ...child, toolCallId: "earlier" };
    const foreign = { ...child, toolCallId: "foreign", parentToolCallId: "other" };
    const writer = { ...child, toolCallId: "writer", toolName: "bash" };
    const late = { ...child, toolCallId: "late" };
    tracker.start({ ...earlier, args: {} });
    expect(tracker.end({ ...earlier, isError: false }, "")).toStrictEqual({
      suppressed: false,
      batch: [{ id: "earlier", name: "read", args: {} }],
    });
    tracker.start({ ...child, args: ["not an object"] });
    tracker.start({ ...writer, args: { command: "copy" } });
    tracker.start({ ...foreign, args: {} });
    expect(tracker.end({ ...child, isError: true }, missingChild)).toStrictEqual({
      suppressed: false,
      batch: [
        { id: "target", name: "read", args: {} },
        { id: "writer", name: "bash", args: { command: "copy" } },
      ],
    });
    tracker.start({ ...late, args: {} });
    expect(tracker.end({ ...writer, isError: false }, "").batch?.map(({ id }) => id)).toStrictEqual(
      ["target", "writer", "late"],
    );
    expect(tracker.end({ ...late, isError: false }, "").batch?.map(({ id }) => id)).toStrictEqual([
      "writer",
      "late",
    ]);
    expect(tracker.end({ ...late, toolCallId: "untracked", isError: false }, "")).toStrictEqual({
      suppressed: false,
      batch: [],
    });
  });

  test("does not suppress an unrelated parent error after a blank child error", () => {
    const tracker = createNestedTracker();
    tracker.start({ ...child, args: {} });
    tracker.end({ ...child, isError: true }, " \n\t");
    expect(tracker.end(rootEnd, "independent parent failure")).toStrictEqual({
      suppressed: false,
      batch: undefined,
    });
  });

  test("does not suppress a successful parent even when its output repeats an error", () => {
    const tracker = createNestedTracker();
    tracker.start({ ...child, args: {} });
    tracker.end({ ...child, isError: true }, missingChild);
    expect(tracker.end({ ...rootEnd, isError: false }, rethrow)).toStrictEqual({
      suppressed: false,
      batch: undefined,
    });
    expect(tracker.end(rootEnd, rethrow)).toStrictEqual({ suppressed: false, batch: undefined });
  });

  test("bounds the nested tracker's retained starts and child errors", () => {
    const tracker = createNestedTracker();
    const starts = Array.from({ length: 256 }, (_, index) => ({
      ...child,
      toolCallId: `kept-${index}`,
      args: {},
    }));
    for (const event of starts) {
      tracker.start(event);
    }
    tracker.start({ ...child, args: {} });
    expect(
      tracker
        .end({ ...child, toolCallId: "kept-255", isError: true }, "last retained")
        .batch?.map(({ id }) => id),
    ).toStrictEqual(starts.map(({ toolCallId }) => toolCallId));
    for (const event of starts.slice(0, -1)) {
      tracker.end({ ...event, isError: true }, `child error [${event.toolCallId}]`);
    }
    expect(tracker.end({ ...child, isError: true }, "child error [overflow]")).toStrictEqual({
      suppressed: false,
      batch: [],
    });
    expect(tracker.end(rootEnd, "child error [overflow]").suppressed).toBe(false);
  });

  test("evicts the oldest nested scope only after a newer scope exceeds capacity", () => {
    const tracker = createNestedTracker();
    for (const index of Array.from({ length: 65 }, (_, n) => n)) {
      const event = { ...child, parentToolCallId: `root-${index}` };
      tracker.start({ ...event, args: {} });
      tracker.end({ ...event, isError: true }, "child failure");
    }
    expect(tracker.end({ ...rootEnd, toolCallId: "root-1" }, "child failure").suppressed).toBe(
      true,
    );
    expect(tracker.end({ ...rootEnd, toolCallId: "root-0" }, "child failure").suppressed).toBe(
      false,
    );
    expect(tracker.end({ ...rootEnd, toolCallId: "root-64" }, "child failure").suppressed).toBe(
      true,
    );
  });

  test.each([
    ["direct rethrow", true, missingChild, rethrow, true],
    [
      "trimmed and wrapped rethrow",
      true,
      ` \n${missingChild}\t `,
      `Script failed\nScript error:\nError: ${missingChild}\n    at run (eval:1:1)`,
      true,
    ],
    ["independent failure", true, missingChild, "Script failed\nScript error:\nboom", false],
    ["successful child", false, missingChild, rethrow, false],
    [
      "blank failure fallback",
      true,
      " \n\t",
      'Script failed\nScript error:\nTool "read" failed',
      true,
    ],
  ] as const)(
    "suppresses only the same parent's repeated failure: %s",
    (_, isError, diagnostic, parentDiagnostic, suppressed) => {
      const tracker = createNestedTracker();
      tracker.start({ ...child, args: {} });
      tracker.end({ ...child, isError }, diagnostic);
      expect(tracker.end({ ...rootEnd, toolCallId: "foreign" }, parentDiagnostic)).toStrictEqual({
        suppressed: false,
        batch: undefined,
      });
      expect(tracker.end(rootEnd, parentDiagnostic)).toStrictEqual({
        suppressed,
        batch: undefined,
      });
      expect(tracker.end(rootEnd, parentDiagnostic)).toStrictEqual({
        suppressed: false,
        batch: undefined,
      });
      tracker.start({ ...child, args: {} });
      tracker.end({ ...child, isError: true }, "A new child error");
      expect(tracker.end(rootEnd, parentDiagnostic)).toStrictEqual({
        suppressed: false,
        batch: undefined,
      });
    },
  );
});
