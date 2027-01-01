import assert from "node:assert/strict";
import { Effect } from "effect";
import { Value } from "typebox/value";
import { describe, expect, test } from "vitest";
import { createSocketTransport } from "../client.ts";
import { HerdrConnectionError } from "../protocol.ts";
import { openPeer, reply } from "./support/peer.ts";
import { noCaller, registered } from "./support/registration.ts";
import { agent, layout, pane, read, snapshot, splitPane } from "./support/rows.ts";

const fake = registered({ request: () => Effect.succeed({}) });
const paneInput = { pane_id: pane.pane_id };
const target = { target: agent.name };
const workspace = snapshot.workspaces[0];
const tab = snapshot.tabs[0];
const ack = { type: "ok" };

function replaceField(value: object, path: string, replacement: unknown) {
  const result = structuredClone(value);
  const keys = path.split(".");
  const field = keys.pop();
  assert.ok(field !== undefined);
  let row: unknown = result;
  for (const key of keys) {
    assert.ok(typeof row === "object" && row !== null);
    row = Object.getOwnPropertyDescriptor(row, key)?.value;
  }
  assert.ok(typeof row === "object" && row !== null);
  assert.ok(Reflect.set(row, field, replacement));
  return result;
}

function describeInvalidField(path: string) {
  const field = path.split(".").at(-1);
  assert.ok(field !== undefined);
  return { _tag: "HerdrProtocolError", reason: expect.stringContaining(field) as unknown };
}

describe("Herdr public contracts", () => {
  const inputs = [
    [
      "workspace_create",
      {},
      { cwd: "/tmp/project", label: "Build", focus: false },
      { focus: "false" },
    ],
    [
      "workspace_close",
      { workspace_id: "w1" },
      { workspace_id: "w1", close_group: true },
      { workspace_id: "w1", close_group: 1 },
    ],
    [
      "tab_create",
      {},
      { workspace_id: "w1", cwd: "/tmp/project", label: "Build", focus: true },
      { workspace_id: 1 },
    ],
    ["tab_close", { tab_id: "w1:t1" }, { tab_id: "w1:t1" }, {}],
    ["pane_list", {}, { workspace_id: "w1" }, { workspace_id: false }],
    ["pane_layout", {}, paneInput, { pane_id: null }],
    ["pane_run", { ...paneInput, command: "pwd" }, { ...paneInput, command: "pwd" }, paneInput],
    [
      "pane_send_text",
      { ...paneInput, text: "" },
      { ...paneInput, text: "literal" },
      { ...paneInput, text: 1 },
    ],
    ["pane_focus", paneInput, paneInput, {}],
    ["pane_close", paneInput, paneInput, { pane_id: 1 }],
    ["pane_rename", paneInput, { ...paneInput, label: "Build" }, { ...paneInput, label: null }],
    ["agent_get", target, { target: agent.pane_id }, { target: {} }],
  ] as const;

  test.each(inputs)(
    "%s publishes valid types and permits unrelated fields",
    (name, minimum, full, invalid) => {
      const { parameters } = fake.definition(name);
      expect(Value.Check(parameters, minimum)).toBe(true);
      expect(Value.Check(parameters, { ...full, future_option: 7 })).toBe(true);
      expect(Value.Check(parameters, invalid)).toBe(false);
    },
  );

  const contracts = [
    [
      "snapshot",
      {},
      "session.snapshot",
      { type: "session_snapshot", snapshot },
      { caller: noCaller, ...snapshot },
      "snapshot.workspaces.0.worktree.is_linked_worktree",
      "workspaces.0.worktree.is_linked_worktree",
    ],
    [
      "workspace_create",
      {},
      "workspace.create",
      { type: "workspace_created", workspace, tab, root_pane: pane },
      { workspace, tab, root_pane: pane },
      "tab.tab_id",
      "workspace.workspace_id",
    ],
    [
      "tab_create",
      {},
      "tab.create",
      { type: "tab_created", tab, root_pane: pane },
      { tab, root_pane: pane },
      "root_pane.pane_id",
      "tab.tab_id",
    ],
    [
      "pane_split",
      { direction: "right" },
      "pane.split",
      { type: "pane_info", pane: splitPane },
      { pane: splitPane },
      "pane.pane_id",
      "pane.pane_id",
    ],
    [
      "pane_list",
      {},
      "pane.list",
      { type: "pane_list", panes: [pane] },
      { panes: [pane] },
      "panes.0.agent_session.value",
      "panes.0.agent_session.value",
    ],
    [
      "pane_layout",
      {},
      "pane.layout",
      { type: "pane_layout", layout },
      { layout },
      "layout.panes.0.rect.height",
      "layout.splits.0.rect.height",
    ],
    [
      "pane_read",
      paneInput,
      "pane.read",
      { type: "pane_read", read },
      { read },
      "read.text",
      "read.text",
    ],
    [
      "pane_wait_output",
      { ...paneInput, match: "passed" },
      "pane.wait_for_output",
      { type: "output_matched", pane_id: pane.pane_id, revision: 94, matched_line: null, read },
      { pane_id: pane.pane_id, revision: 94, matched_line: null, read },
      "revision",
      "revision",
    ],
    ["pane_close", paneInput, "pane.close", ack, { ok: true }, "type", "ok"],
    [
      "agent_list",
      {},
      "agent.list",
      { type: "agent_list", agents: [agent] },
      { agents: [agent] },
      "agents.0.pane_id",
      "agents.0.pane_id",
    ],
    [
      "agent_get",
      target,
      "agent.get",
      { type: "agent_info", agent },
      { agent },
      "agent.pane_id",
      "agent.pane_id",
    ],
    [
      "agent_start",
      { ...paneInput, name: "reviewer", kind: "codex" },
      "agent.start",
      { type: "agent_started", agent, argv: ["codex"] },
      { agent, argv: ["codex"] },
      "argv.0",
      "argv.0",
    ],
    [
      "agent_prompt",
      { ...target, text: "Review this" },
      "agent.prompt",
      { type: "agent_prompted", agent },
      { agent },
      "agent.pane_id",
      "agent.pane_id",
    ],
    [
      "agent_focus",
      target,
      "agent.focus",
      { type: "agent_info", agent },
      { ok: true, agent },
      "agent.pane_id",
      "agent.pane_id",
    ],
  ] as const;

  test.each(contracts)(
    "%s decodes a real reply, tolerates new wire fields, and rejects wrong wire types",
    async (name, input, method, wire, expected, badPath) => {
      await using valid = await openPeer((exchange) => {
        reply(exchange, { ...wire, future_field: 42 });
      });
      const fromValid = registered(createSocketTransport(valid.endpoint), noCaller);
      const result = await fromValid.invoke(name, { ...input, future_option: 7 });
      expect(result.structuredContent).toStrictEqual(expected);
      expect(valid.exchanges.map(({ request }) => request.method)).toStrictEqual([method]);
      expect(valid.exchanges[0]?.request.params).not.toHaveProperty("future_option");

      await using invalid = await openPeer((exchange) => {
        reply(exchange, replaceField(wire, badPath, {}));
      });
      const fromInvalid = registered(createSocketTransport(invalid.endpoint), noCaller);
      await expect(fromInvalid.invoke(name, input)).rejects.toMatchObject({
        ...describeInvalidField(badPath),
        method,
      });
    },
  );

  test.each([
    ["layout split", "pane_layout", { type: "pane_layout", layout }, "layout.splits.0.ratio"],
    [
      "session identity",
      "pane_list",
      { type: "pane_list", panes: [pane] },
      "panes.0.agent_session.source",
    ],
  ] as const)("Transport decoding rejects a malformed %s", async (_title, name, wire, path) => {
    await using peer = await openPeer((exchange) => {
      reply(exchange, replaceField(wire, path, false));
    });
    await expect(
      registered(createSocketTransport(peer.endpoint)).invoke(name, {}),
    ).rejects.toMatchObject(describeInvalidField(path));
  });

  test.each(contracts)(
    "%s advertises a result type that rejects a malformed field",
    (name, _input, _method, _wire, expected, _badPath, outputPath) => {
      const schema = fake.output(name);
      expect(Value.Check(schema, expected)).toBe(true);
      expect(Value.Check(schema, replaceField(expected, outputPath, {}))).toBe(false);
    },
  );

  test.each([
    ["snapshot caller IDs", "snapshot", { caller: noCaller, ...snapshot }, "caller.pane_id"],
    [
      "workspace worktree metadata",
      "snapshot",
      { caller: noCaller, ...snapshot },
      "workspaces.0.worktree.checkout_path",
    ],
    ["layout pane geometry", "pane_layout", { layout }, "layout.panes.0.rect.x"],
    ["layout pane focus", "pane_layout", { layout }, "layout.panes.0.focused"],
    ["layout split direction", "pane_layout", { layout }, "layout.splits.0.direction"],
  ] as const)("The output schema validates %s", (_title, name, output, field) => {
    expect(Value.Check(fake.output(name), output)).toBe(true);
    expect(Value.Check(fake.output(name), replaceField(output, field, {}))).toBe(false);
  });

  test.each(contracts)(
    "%s forwards both sources of cancellation to its transport",
    async (name, input, method, wire) => {
      const calls: Array<AbortSignal | undefined> = [];
      const tools = registered({
        request: (_method, _params, options) => {
          calls.push(options?.signal);
          return Effect.succeed(wire);
        },
      });
      const caller = new AbortController();
      await tools.invoke(name, input, { signal: caller.signal });
      await tools.invoke(name, input);
      expect(calls.map((signal) => signal?.aborted)).toStrictEqual([false, false]);
      caller.abort(method);
      expect(calls.map((signal) => signal?.aborted)).toStrictEqual([true, false]);
      tools.emit("session_shutdown");
      expect(calls.map((signal) => signal?.aborted)).toStrictEqual([true, true]);
    },
  );

  test.each([
    ["pane_focus", paneInput],
    ["pane_rename", paneInput],
    ["agent_wait", target],
    ["agent_read", target],
  ] as const)(
    "%s forwards session shutdown even with a live caller signal",
    async (name, input) => {
      const calls: Array<AbortSignal | undefined> = [];
      const tools = registered({
        request: (_method, _params, options) => {
          calls.push(options?.signal);
          return Effect.fail(
            new HerdrConnectionError({ endpoint: "in-memory", reason: "fake peer closed" }),
          );
        },
      });
      const caller = new AbortController();
      await expect(tools.invoke(name, input, { signal: caller.signal })).rejects.toThrow(
        "fake peer closed",
      );
      expect(calls.map((signal) => signal?.aborted)).toStrictEqual([false]);
      tools.emit("session_shutdown");
      expect(calls.map((signal) => signal?.aborted)).toStrictEqual([true]);
      expect(caller.signal.aborted).toBe(false);
    },
  );

  test("Snapshot keeps valid workspace and tab IDs when only the caller pane is unknown", async () => {
    const caller = { workspace_id: workspace.workspace_id, tab_id: tab.tab_id, pane_id: null };
    const tools = registered(
      { request: () => Effect.succeed({ type: "session_snapshot", snapshot }) },
      caller,
    );
    await expect(tools.invoke("snapshot", {})).resolves.toMatchObject({
      structuredContent: { caller },
    });
  });
});
