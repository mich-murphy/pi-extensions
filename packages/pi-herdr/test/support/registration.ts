import assert from "node:assert/strict";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { expect } from "vitest";
import type { CallerContext, HerdrTransport } from "../../client.ts";
import { registerHerdr } from "../../herdr.ts";
import type { HerdrRegistration, HerdrToolDefinition, SessionHandler } from "../../herdr.ts";

const caller = { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1" };
export const noCaller = { workspace_id: null, tab_id: null, pane_id: null };

export function capture(initial: Array<string> = [], hasCodemode = false, mode?: "only" | "on") {
  type Lifecycle = "session_start" | "session_shutdown";
  const tools = new Map<string, HerdrToolDefinition>();
  const hooks = new Map<Lifecycle, SessionHandler>();
  let active = initial;
  const changes: Array<Array<string>> = [];
  const pi: HerdrRegistration = {
    registerTool: (tool) => tools.set(tool.name, tool),
    on: (event, handler) => hooks.set(event, handler),
    getActiveTools: () => active,
    getAllTools: () => [...(hasCodemode ? [{ name: "codemode" }] : []), ...tools.values()],
    setActiveTools: (names) => {
      changes.push(names);
      active = names;
    },
    getSettings: () => (mode === undefined ? {} : { codemode: { mode } }),
  };
  function definition(name: string) {
    const tool = tools.get(`herdr__${name}`);
    assert.ok(tool, `Missing tool ${name}`);
    return tool;
  }

  return {
    pi,
    definition,
    tools,
    hooks,
    changes,
    emit(event: Lifecycle) {
      const handler = hooks.get(event);
      assert.ok(handler, `Missing ${event} handler`);
      handler();
    },
    async invoke(
      name: string,
      params: unknown,
      { cwd = "/work/repo", signal }: { cwd?: string; signal?: AbortSignal | undefined } = {},
    ) {
      const tool = definition(name);
      expect(Value.Check(tool.parameters, params)).toBe(true);
      return tool.execute("test-call", params, signal, undefined, { cwd });
    },
    output(name: string): TSchema {
      const tool = definition(name);
      return tool.outputSchema;
    },
  };
}

export function registered(transport: HerdrTransport, context: CallerContext = caller) {
  const fake = capture();
  registerHerdr(fake.pi, {
    environment: { active: true, endpoint: "in-memory", caller: context },
    createTransport: () => transport,
  });
  return fake;
}
