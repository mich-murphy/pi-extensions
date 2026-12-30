import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { resolveAllowlist } from "../allowlist.ts";
import { TOOL_NAMES } from "../contract.ts";
import { inventory } from "./fixtures/child-input.ts";
import { runReal } from "./fixtures/run-real.ts";

const decodeAnswer = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ tools: Schema.Array(Schema.String) })),
);
const outcomeTools = (outcome: { text: string } | undefined) =>
  decodeAnswer(outcome?.text ?? "").tools;
const messaging = ["codemode", TOOL_NAMES.send, TOOL_NAMES.answer, TOOL_NAMES.list];
const excluded = ["--exclude-tools", "mcp__*"];
const checkMcp = `const check = async (name) => { try { return await tools[name]({}); } catch { return "unavailable " + name; } }; return [await check("mcp__desk__ping"), await check("mcp__desk__pong"), await check("mcp__other__ping")];`;

const expectations = [
  {
    name: "inherit everything",
    selectors: null,
    reported: ["read", "step", ...messaging, "mcp__desk", "mcp__other"],
    direct: ["codemode", "read", "step"],
    calls: ["desk:ping", "desk:pong", "other:ping"],
  },
  { name: "empty", selectors: [], reported: [], direct: [], calls: [] },
  {
    name: "codemode only",
    selectors: ["codemode"],
    reported: messaging,
    direct: ["codemode"],
    calls: [],
  },
  {
    name: "direct read",
    selectors: ["read"],
    reported: ["read", ...messaging],
    direct: ["codemode", "read"],
    calls: [],
  },
  {
    name: "entire namespace",
    selectors: ["mcp__desk"],
    reported: [...messaging, "mcp__desk"],
    direct: ["codemode"],
    calls: ["desk:ping", "desk:pong"],
  },
  {
    name: "namespace member and unknown names",
    selectors: ["mcp__desk__ping", "nothing"],
    reported: [],
    direct: [],
    calls: [],
  },
  {
    name: "mixed known and unknown names",
    selectors: ["read", "nothing"],
    reported: ["read", ...messaging],
    direct: ["codemode", "read"],
    calls: [],
  },
];

describe("tool allowlists", () => {
  test("excludes implicit MCP registration while retaining direct read and messaging", () => {
    expect(resolveAllowlist(inventory, ["read"], false)).toStrictEqual({
      selectors: ["read"],
      reported: ["read", ...messaging],
      rpcArgs: ["--tools", ["read", ...messaging].join(","), ...excluded],
      allowedCallableTools: ["read", ...messaging.slice(1)],
    });
  });

  test.each([
    [null, null],
    [[], []],
    [
      ["read", "nothing", "mcp__desk__ping", "mcp__desk"],
      ["read", "mcp__desk"],
    ],
  ] as const)("persists only recognized selectors from %j", (selectors, expected) => {
    expect(resolveAllowlist(inventory, selectors, false).selectors).toStrictEqual(expected);
  });

  test("inherits unscoped callable tools only without an explicit selector list", () => {
    const scoped = { ...inventory, unscopedCallable: ["standalone", TOOL_NAMES.spawn] };
    const inherited = resolveAllowlist(scoped, null, false);
    expect(inherited.reported).toContain("standalone");
    expect(inherited.rpcArgs.join(" ")).toContain("standalone");
    expect(inherited.allowedCallableTools).toContain("standalone");
    expect(resolveAllowlist(scoped, ["standalone"], false)).toMatchObject({
      reported: [],
      allowedCallableTools: [],
      rpcArgs: ["--no-tools", ...excluded],
    });
    expect(resolveAllowlist(scoped, null, false).allowedCallableTools).not.toContain(
      TOOL_NAMES.spawn,
    );
  });

  test.each(expectations)(
    "enforces $name on Pi and local MCP calls",
    async ({ selectors, reported, direct, calls }) => {
      const result = await runReal({ selectors, task: { mode: "allowlist", code: checkMcp } });
      expect(result.reported).toStrictEqual(reported);
      const outcome = result.outcomes.at(-1);
      expect(outcome).toMatchObject({ state: "answered" });
      expect(outcomeTools(outcome)).toStrictEqual(direct);
      expect(
        Array.from(result.log.matchAll(/^mcp-call:(?<tool>.+)$/gmu), (match) => match.groups?.tool),
      ).toStrictEqual(calls);
    },
    18_000,
  );
});
