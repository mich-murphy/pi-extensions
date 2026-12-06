import process from "node:process";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { assert, describe, expect, test, vi } from "vitest";
import type { Hit } from "../../../test-support/hegel-reach";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { createAgentSdkStream } from "../bridge";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import { drain, resultMessage, sonnet, transcriptFixture } from "./fixtures";

const context = transcriptFixture([{ role: "user", content: "offline" }]);
const canary = "SYNTHETIC_INIT_CANARY";

function init(version: string) {
  return { type: "system", subtype: "init", claude_code_version: version };
}

async function failedTurn(query: RunSdkQuery, executable = true) {
  const lines: Array<string> = [];
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((line) => {
    lines.push(String(line));
    return true;
  });
  try {
    const run = createClaudeAgentSdkRunner({
      runSdkQuery: query,
      sdkEnvironment: { PATH: "" },
      ...(executable && { claudeExecutable: "/offline/claude" }),
    });
    const events = await drain(createAgentSdkStream({ context, model: sonnet, options: {}, run }));
    const terminal = events.at(-1);
    assert(terminal?.type === "error");
    return { message: terminal.error, lines };
  } finally {
    stderr.mockRestore();
  }
}

function messages(...frames: ReadonlyArray<unknown>): RunSdkQuery {
  return async function* () {
    yield* frames;
  };
}

const terminalRows = [
  { reason: "prompt_too_long", summary: "prompt is too long", kind: "provider", overflow: true },
  { reason: "blocking_limit", summary: "usage or billing limit", kind: "usage-limit" },
  { reason: "malformed_tool_use_exhausted", summary: "did not run", kind: "tool-contract" },
  { reason: "aborted_tools", summary: "cancelled", kind: "cancelled" },
  { reason: "budget_exhausted", summary: "budget limit", kind: "provider" },
  { reason: undefined, summary: undefined },
  { reason: "unrecognized", summary: undefined },
] as const;

const apiRows = [
  { api: "oauth_org_not_allowed", summary: "sign in", kind: "authentication", retry: false },
  { api: "cloud_credential_error", summary: "sign in", kind: "authentication", retry: false },
  { api: "server_error", summary: "server error", kind: "server-error", retry: true },
  { api: "rate_limit", summary: "rate limit", kind: "rate-limit", retry: true },
  { api: "overloaded", summary: "overloaded", kind: "provider", retry: true },
  { api: "billing_error", summary: "billing limit", kind: "usage-limit", retry: false },
  { api: "unknown", summary: "did not say why", kind: "provider", retry: false },
  { api: "private", summary: "did not say why", kind: "provider", retry: false },
] as const;

const paths = ["result", "start", "iterate", "missing", "old"] as const;
const reach = ["auth override", "terminal override", "unrecognized", ...paths] as const;

function checkPrivacy(
  { message, lines }: Awaited<ReturnType<typeof failedTurn>>,
  {
    summary,
    kind,
    ...fields
  }: {
    summary: string;
    kind: string;
    errorTag: string;
    operation?: string;
    terminalReason?: string;
  },
  marker: string,
  retry = false,
  overflow = false,
) {
  expect(message.errorMessage).toContain(summary);
  expect(JSON.stringify([message, lines])).not.toContain(marker);
  expect(lines).toStrictEqual([
    `[claude-error] ${JSON.stringify({ schemaVersion: 1, kind, ...fields })}\n`,
  ]);
  expect(isRetryableAssistantError(message)).toBe(retry);
  expect(isContextOverflow(message)).toBe(overflow);
}

function drawResult(tc: TestCase, marker: string) {
  const terminal = tc.draw(sampledFrom(terminalRows), "terminal reason");
  const api = tc.draw(sampledFrom(apiRows), "typed API error");
  const reason = terminal.reason === "unrecognized" ? marker : terminal.reason;
  const failure = resultMessage({
    is_error: true,
    terminal_reason: reason,
    errors: [marker],
    result: marker,
  });
  const query = messages(
    { type: "assistant", error: api.api === "private" ? marker : api.api, message: { usage: {} } },
    failure,
  );
  return { terminal, api, query };
}

async function resultCase(tc: TestCase, marker: string) {
  const { terminal, api, query } = drawResult(tc, marker);
  const terminalWins = terminal.summary !== undefined && api.kind !== "authentication";
  const expected = terminalWins ? terminal : api;
  assert(expected.summary !== undefined && "kind" in expected);
  const observed = await failedTurn(query);
  checkPrivacy(
    observed,
    {
      summary: expected.summary,
      kind: expected.kind,
      errorTag: "SdkResultError",
      ...(terminal.reason !== undefined && { terminalReason: terminal.reason }),
    },
    marker,
    "retry" in expected && expected.retry,
    "overflow" in expected && expected.overflow,
  );
  return { labels: resultLabels(terminal, api, terminalWins), message: observed.message };
}

function resultLabels(
  terminal: (typeof terminalRows)[number],
  api: (typeof apiRows)[number],
  terminalWins: boolean,
) {
  return [
    ...(terminalWins ? ["terminal override" as const] : []),
    ...(terminal.summary !== undefined && api.kind === "authentication"
      ? ["auth override" as const]
      : []),
    ...(terminal.reason === "unrecognized" ? ["unrecognized" as const] : []),
  ];
}

const rejectionRows = [
  {
    fields: { errorClass: "process_killed_by_signal", signal: "SIGTERM" },
    summary: "stopped by signal SIGTERM",
    kind: "provider",
  },
  {
    fields: { errorClass: "executable_launch_failed" },
    summary: "would not launch",
    kind: "provider",
  },
  { fields: { errorClass: "aborted" }, summary: "request was cancelled", kind: "cancelled" },
  {
    fields: { errorClass: "private", signal: "private" },
    summary: "unexpected error",
    kind: "network",
  },
] as const;

async function queryCase(
  tc: TestCase,
  path: Exclude<(typeof paths)[number], "result">,
  marker: string,
) {
  const row = tc.draw(sampledFrom(rejectionRows), "query rejection");
  const cause = Object.assign(
    new Error(`${row.kind === "network" ? "network " : ""}${marker}`, { cause: marker }),
    row.fields,
  );
  function reject(): never {
    throw cause;
  }
  const query = {
    start: reject,
    async *iterate() {
      yield { type: "system", subtype: "init" };
      reject();
    },
    missing: reject,
    old: messages(init(`2.1.${tc.draw(integers({ minValue: 0, maxValue: 316 }), "old patch")}`)),
  }[path];
  const observed = await failedTurn(query, path !== "missing");
  checkPrivacy(
    observed,
    {
      summary: {
        start: row.summary,
        iterate: row.summary,
        missing: "was not found",
        old: "is too old",
      }[path],
      kind: path === "start" || path === "iterate" ? row.kind : "provider",
      errorTag: "SdkQueryError",
      operation: path === "start" || path === "missing" ? "start" : "iterate",
    },
    marker,
  );
  return { labels: [], message: observed.message };
}

async function assertFailure(tc: TestCase, hit: Hit<(typeof reach)[number]>) {
  const path = tc.draw(sampledFrom(paths), "failure path");
  const marker = `SYNTHETIC_PRIVATE_${tc.draw(integers({ minValue: 0, maxValue: 999_999 }), "marker")}`;
  const { labels, message } =
    path === "result" ? await resultCase(tc, marker) : await queryCase(tc, path, marker);
  for (const label of labels) {
    hit(label);
  }
  expect(message.stopReason).toBe("error");
  hit(path);
}

describe("Claude SDK failure properties", () => {
  test.fails("does not expose the opaque suffix of a rejected init version", async () => {
    const { message } = await failedTurn(messages(init(`2.1.316 ${canary}`)));
    expect(message.errorMessage).toContain("is too old");
    expect(message.errorMessage).not.toContain(canary);
  });

  test(
    "routes structured failures without exposing raw SDK payloads",
    { timeout: propertyTimeout(5000, 145) },
    async () => {
      await reachRun(propertySettings(145), reach, assertFailure);
    },
  );
});
