import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { childSessions } from "../child-session.ts";
import type { ChildRequest, ChildSessions, StartChildInput } from "../contract.ts";
import { CHILD_RPC, TEXT, TOOL_NAMES } from "../contract.ts";
import { stateFile } from "../state.ts";
import {
  answered,
  choice,
  conversationEntry,
  cwd,
  host,
  reportBodies,
  second,
  state,
  turn,
} from "./fixtures/coordinator-host.ts";
import { storeFixture } from "./fixtures/run-store.ts";
import { transcriptChild } from "./fixtures/transcript-child.ts";

function fakeRun(input: StartChildInput) {
  const child = transcriptChild(input);
  const models: Array<StartChildInput["agent"]["model"]> = [];
  let refusal: Error | undefined;
  return {
    input,
    models,
    ready() {
      child.start();
    },
    finish(outcome: Parameters<typeof child.end>[0]) {
      child.end(outcome);
    },
    exit: child.exit,
    steers: child.held,
    failTeardown(error: Error) {
      refusal = error;
    },
    async request(request: ChildRequest) {
      return input.onRequest(request, new AbortController().signal);
    },
    run: {
      ...child.run,
      async setModel(model: StartChildInput["agent"]["model"]) {
        models.push(model);
      },
      async stop() {
        if (refusal !== undefined) {
          throw refusal;
        }
        await child.run.stop();
      },
    },
  };
}

let dir: string;
const savedParent = (name: string) => ({ ...state(name), file: join(dir, `${name}.jsonl`) });
const disk = storeFixture();
const expire = (s: ReturnType<typeof savedParent>) => {
  disk.expire(stateFile(s.file, s.owner));
};

const ports = vi.hoisted(() => ({
  start: vi.fn<(input: StartChildInput) => ReturnType<typeof fakeRun>["run"]>(),
  create: vi.fn<ChildSessions["create"]>(),
  relocate: vi.fn<ChildSessions["relocate"]>(),
  readRun: vi.fn<ChildSessions["readRun"]>(),
}));
const dependencies = {
  start: ports.start,
  sessions: ports,
  openStore: disk.open,
};

const task = { name: "helper", task: "first" };
const first = { conversation: "child-1" };
const schema = { type: "object", properties: { value: { type: "number" } } };
const child = async (name: string) => {
  const s = savedParent(name);
  const p = await host(s, dependencies);
  await p.emit("session_start", { reason: "startup" });
  return { p, s };
};
const runs: Array<ReturnType<typeof fakeRun>> = [];
const runAt = (i: number) => {
  const run = runs[i];
  expect.assert(run !== undefined);
  return run;
};

describe("main session subagent wiring", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-index-"));
    runs.splice(0);
    vi.resetAllMocks();
    ports.create.mockImplementation(async () => {
      const conversation = `child-${ports.create.mock.calls.length}`;
      const sessionFile = join(dir, `${conversation}.jsonl`);
      writeFileSync(
        sessionFile,
        `${JSON.stringify({
          type: "session",
          version: CURRENT_SESSION_VERSION,
          id: conversation,
          cwd,
          timestamp: new Date(0).toISOString(),
        })}\n`,
      );
      return { conversation, sessionFile };
    });
    ports.relocate.mockImplementation(async (agent) => agent);
    ports.readRun.mockImplementation(childSessions.readRun);
    ports.start.mockImplementation((input) => {
      const current = fakeRun(input);
      runs.push(current);
      return current.run;
    });
  });
  afterEach(async () => {
    disk.failSaves(() => false);
    for (const run of runs) {
      run.exit();
    }
    await turn();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  test("registers six names only for codemode and removes forced direct activation", async () => {
    const { p } = await child("registration");
    expect([...p.tools.keys()]).toStrictEqual(Object.values(TOOL_NAMES));
    expect([...p.tools.values()].map(({ definition }) => definition.exposure)).toStrictEqual(
      Array.from({ length: 6 }, () => "codemode"),
    );
    p.activate("codemode", ...Object.values(TOOL_NAMES));
    const sections: Record<string, string> = { codemode: "PI'S OWN SECTION" };
    await p.emit("before_agent_start", {
      systemPrompt: "original",
      systemPromptOptions: { sections },
    });
    expect(Object.keys(sections)).toStrictEqual(["codemode", "subagent-messages"]);
    expect(sections).toHaveProperty("codemode", "PI'S OWN SECTION");
    expect(sections["subagent-messages"]).toContain("<sender>");
    expect(p.active()).toStrictEqual(["codemode"]);
  });

  test("the menu refuses to open outside the terminal interface", async () => {
    const p = await host(savedParent("rpc-menu"), dependencies, {}, "rpc");
    await p.emit("session_start", { reason: "startup" });
    await p.command();
    expect(p.notifications).toStrictEqual(["The subagents menu needs Pi's terminal interface."]);
  });

  test("loads the child entry without main tools, command or lifecycle", async () => {
    vi.stubEnv(
      CHILD_RPC.bootstrapEnv,
      JSON.stringify({
        version: 1,
        parentSession: "parent",
        conversation: "kid",
        run: "run",
        askReply: false,
        allowedCallableTools: [TOOL_NAMES.send, TOOL_NAMES.answer, TOOL_NAMES.list],
      }),
    );
    const p = await host(state("child"), dependencies);
    expect([...p.tools.keys()]).toStrictEqual([
      TOOL_NAMES.send,
      TOOL_NAMES.answer,
      TOOL_NAMES.list,
    ]);
    expect(new Set(p.commands.keys())).toStrictEqual(
      new Set([CHILD_RPC.batchCommand, CHILD_RPC.modelCommand, CHILD_RPC.messageCommand]),
    );
    expect(p.renderers.size).toBe(0);
  });

  test("does not start a run for a message command on an idle child", async () => {
    vi.stubEnv(
      CHILD_RPC.bootstrapEnv,
      JSON.stringify({
        version: 1,
        parentSession: "parent",
        conversation: "kid",
        run: "run",
        askReply: false,
        allowedCallableTools: [],
      }),
    );
    const p = await host(state("idle-child"), dependencies);
    await p.emit("session_start", { reason: "startup" });
    await p.command(CHILD_RPC.messageCommand, JSON.stringify({ id: "late", text: "too late" }));
    expect(p.reports).toStrictEqual([]);
    expect(p.prompts).toStrictEqual([]);
  });

  test.each([
    [{ schema }, TEXT.schemaNeedsWait],
    [{ schema: { type: "string" }, wait: true }, TEXT.schemaNeedsObject],
    [{ name: "main" }, TEXT.reservedName],
    [
      { model: { ...choice, model: "gone" } },
      TEXT.modelNotOffered({ ...choice, model: "gone" }, "refusals"),
    ],
    [{ location: { folder: cwd, machine: "remote" } }, TEXT.remoteMachine("remote")],
    [
      { location: { folder: `${cwd}/no-such-directory` } },
      TEXT.unavailableFolder(`${cwd}/no-such-directory`),
    ],
  ])("refuses spawn %j before creating a session", async (args, message) => {
    const { p } = await child("refusals");
    await expect(p.call("spawn", { ...task, ...args })).rejects.toThrow(message);
    expect(ports.create).not.toHaveBeenCalled();
    await expect(p.call("list", {})).resolves.toMatchObject({ agents: [] });
  });

  test("refuses duplicate names and invalid sends from main and children", async () => {
    const { p } = await child("bad-send");
    await p.call("spawn", task);
    runAt(0).ready();
    await expect(p.call("spawn", task)).rejects.toThrow(TEXT.nameInUse("helper"));
    await expect(p.call("send", { to: "main", wait: true, message: "x" })).rejects.toThrow(
      TEXT.waitForMain,
    );
    await expect(p.call("send", { to: "missing", message: "x" })).rejects.toThrow(
      TEXT.unknownName("missing"),
    );
    await expect(p.call("send", { to: "helper", once: true, message: "x" })).rejects.toThrow(
      /once/u,
    );
    await expect(p.call("send", { to: "helper", schema, message: "x" })).rejects.toThrow(/schema/u);
    await expect(
      runAt(0).request({ action: "send", args: { to: "helper", wait: true, message: "x" } }),
    ).rejects.toThrow(TEXT.waitForSelf);
    await p.call("spawn", { ...task, name: "other" });
    await p.call("stop", { name: "other", archive: true });
    await expect(
      runAt(0).request({ action: "send", args: { to: "other", message: "x" } }),
    ).rejects.toThrow(TEXT.archivedSibling("other"));
    await p.emit("session_shutdown", { reason: "quit" });
  });

  test("never inherits the old extension's direct delegation tools", async () => {
    const { p } = await child("trial");
    p.activate(...p.active(), "peers_list");
    const inherited = await p.call("spawn", task);
    expect(inherited.tools).not.toContain("peers_list");
    expect(inherited.tools).toStrictEqual([
      "read",
      "codemode",
      TOOL_NAMES.send,
      TOOL_NAMES.answer,
      TOOL_NAMES.list,
      "mcp__demo",
      "scriptless",
    ]);
    expect(runAt(0).input.bootstrap.allowedCallableTools).toContain("scriptless");
    expect(runAt(0).input.tools.rpcArgs.join(",")).not.toMatch(
      /(?:^|,)subagent(?:,|$)|get_subagent_result|steer_subagent/u,
    );
    await p.emit("session_shutdown", { reason: "quit" });
  });

  test("never publishes a spawn whose first delivery could not be saved", async () => {
    const { p } = await child("save-failure");
    await p.call("list", {});
    disk.failSaves(() => true);
    await expect(p.call("spawn", task)).rejects.toThrow("ENOSPC synthetic failure");
    expect(runs).toHaveLength(0);
    await expect(p.call("list", {})).resolves.toMatchObject({ agents: [] });
    disk.failSaves(() => false);
    await expect(p.call("spawn", task)).resolves.toMatchObject({ name: "helper" });
    await p.emit("session_shutdown", { reason: "quit" });
  });

  test("accepts requests only from the live run and attributes its messages to that child", async () => {
    const { p } = await child("live-request");
    await p.call("spawn", task);
    const original = runAt(0);
    const ask = { action: "send", args: { to: "main", message: "my question" } } as const;
    original.ready();
    await expect(original.request(ask)).resolves.toStrictEqual({
      action: "send",
      answer: { sent: true },
    });
    await vi.waitFor(() => {
      expect(p.prompts).toHaveLength(1);
    });
    expect(p.prompts[0]?.content).toBe(
      '<sender kind="conversation" conversation="child-1" name="helper"/>\nmy question',
    );
    original.finish(answered("done"));
    await turn();
    await p.call("send", { to: "helper", message: "resume" });
    const newer = runAt(1);
    newer.ready();
    await expect(original.request(ask)).resolves.toStrictEqual({ error: TEXT.invalidChildRequest });
    await expect(
      newer.request({ action: "send", args: { ...ask.args, wait: true } }),
    ).rejects.toThrow(TEXT.waitForMain);
    await expect(
      newer.request({ action: "send", args: { to: "helper", message: "self", wait: true } }),
    ).rejects.toThrow(TEXT.waitForSelf);
    await p.emit("session_shutdown", { reason: "quit" });
  });

  test("refuses work without a saved parent session", async () => {
    const s = state("unsaved");
    s.file = undefined;
    const p = await host(s, dependencies);
    await p.emit("session_start", { reason: "startup" });
    await expect(p.call("spawn", task)).rejects.toThrow(TEXT.noSession);
  });

  test.each([
    [
      undefined,
      [
        "read",
        "codemode",
        TOOL_NAMES.send,
        TOOL_NAMES.answer,
        TOOL_NAMES.list,
        "mcp__demo",
        "scriptless",
      ],
    ],
    [
      null,
      [
        "read",
        "codemode",
        TOOL_NAMES.send,
        TOOL_NAMES.answer,
        TOOL_NAMES.list,
        "mcp__demo",
        "scriptless",
      ],
    ],
    [[], []],
    [
      ["read", "unknown", "mcp__demo__part"],
      ["read", "codemode", TOOL_NAMES.send, TOOL_NAMES.answer, TOOL_NAMES.list],
    ],
    [["mcp__demo"], ["codemode", TOOL_NAMES.send, TOOL_NAMES.answer, TOOL_NAMES.list, "mcp__demo"]],
    [["codemode"], ["codemode", TOOL_NAMES.send, TOOL_NAMES.answer, TOOL_NAMES.list]],
  ])("reports the grant for selector choice %j", async (tools, expected) => {
    const { p } = await child("grants");
    await expect(
      p.call(
        "spawn",
        Object.fromEntries(
          Object.entries({ ...task, tools }).filter(([, value]) => value !== undefined),
        ),
      ),
    ).resolves.toMatchObject({ name: "helper", conversation: first.conversation, tools: expected });
    await p.emit("session_shutdown", { reason: "quit" });
  });

  test("copies the current model and supports configured model, folder and updates", async () => {
    const { p } = await child("choices");
    await p.call("spawn", {
      ...task,
      model: second,
      location: { folder: cwd, machine: "local" },
      tools: ["read"],
    });
    const run = runAt(0);
    expect(run.input).toMatchObject({
      cwd: cwd.replace(/\/$/u, ""),
      agent: { model: second, location: { machine: "local" }, tools: ["read"] },
    });
    run.ready();
    await turn();
    await expect(
      p.call("update", { name: "helper", model: null, location: null, tools: null }),
    ).resolves.toMatchObject({ updated: true, note: TEXT.updateNote });
    expect(run.models).toStrictEqual([choice]);
    p.changeModel();
    await p.emit("model_select");
    await p.call("spawn", { ...task, name: "inherits", model: null, location: null });
    expect(runAt(1).input).toMatchObject({
      cwd,
      projectApproval: "approve",
      agent: { model: second, location: null, tools: null },
    });
    await expect(p.call("list", {})).resolves.toMatchObject({
      agents: [
        { model: choice, location: null },
        { model: second, location: null },
      ],
    });
    await p.emit("session_shutdown", { reason: "quit" });
  });

  test("forks before the current parent turn, starting fresh on the first turn", async () => {
    const { p, s } = await child("fork-point");
    await p.emit("before_agent_start", {
      systemPrompt: "base",
      systemPromptOptions: { sections: {} },
    });
    await p.call("spawn", { ...task, context: "fork" });
    expect(ports.create.mock.calls[0]?.[0]).toStrictEqual({
      parentSession: s.owner,
      parentSessionFile: s.file,
      cwd,
      context: "fork",
    });
    p.append(conversationEntry("assistant"));
    const before = s.leaf;
    await p.emit("before_agent_start", {
      systemPrompt: "base",
      systemPromptOptions: { sections: {} },
    });
    p.append(conversationEntry("user"));
    await expect(
      p.call("spawn", { ...task, name: "forked", context: "fork", tools: [] }),
    ).resolves.toMatchObject({ note: TEXT.forkUncached });
    expect(ports.create.mock.calls[1]?.[0]).toMatchObject({ forkBeforeEntryId: before });
    await p.emit("session_shutdown", { reason: "quit" });
  });

  test("returns a structured waited answer without a report", async () => {
    const { p } = await child("structured");
    const response = p.call("spawn", { ...task, wait: true, schema });
    await turn();
    const run = runAt(0);
    expect(run.input.bootstrap.replySchema).toStrictEqual(schema);
    run.ready();
    run.finish({ ...answered("done"), state: "answered", reply: { value: 42 } });
    await expect(response).resolves.toStrictEqual({ result: { value: 42 } });
    await expect(p.call("answer", { name: "helper" })).resolves.toStrictEqual({
      state: "idle",
      text: "done",
      result: { value: 42 },
    });
    await turn();
    expect(p.reports).toStrictEqual([]);
  });

  test.each([
    [{ state: "answered", text: "ok" }, { text: "ok" }],
    [{ state: "failed", text: "broken" }, { error: "broken" }],
    [{ state: "stopped", text: "ended" }, { error: "ended" }],
  ] as const)("archives once after final outcome %j", async (outcome, expected) => {
    const { p } = await child("once");
    const response = p.call("spawn", { ...task, once: true });
    await turn();
    runAt(0).ready();
    runAt(0).finish(outcome);
    await expect(response).resolves.toStrictEqual(expected);
    await expect(p.call("list", {})).resolves.toMatchObject({ agents: [] });
    await expect(p.call("list", { archived: true })).resolves.toMatchObject({
      agents: [{ name: "helper", archived: true }],
    });
    await turn();
    expect(p.reports).toStrictEqual([]);
  });

  test("once still archives after the waiting script is aborted", async () => {
    const { p } = await child("aborted-once");
    const waiting = new AbortController();
    const result = p.call("spawn", { ...task, once: true }, waiting.signal);
    await turn();
    const run = runAt(0);
    run.ready();
    waiting.abort();
    await expect(result).resolves.toStrictEqual({ error: TEXT.endedWithoutAnswer("aborted") });
    await expect(p.call("answer", { name: "helper" })).resolves.toStrictEqual({ state: "working" });
    run.finish(answered("finished without its waiter"));
    await turn();
    await expect(p.call("list", {})).resolves.toMatchObject({ agents: [] });
    await expect(p.call("list", { archived: true })).resolves.toMatchObject({
      agents: [{ name: "helper", archived: true }],
    });
    expect(p.reports).toStrictEqual([]);
  });

  test("an answer that won the race with quiet stop is still reported", async () => {
    const { p } = await child("quiet-stop-race");
    await p.call("spawn", task);
    const run = runAt(0);
    run.ready();
    await turn();
    run.finish(answered("finished before stop"));
    await expect(p.call("stop", { name: "helper" })).resolves.toStrictEqual({ stopped: true });
    await vi.waitFor(() => {
      expect(p.reports).toHaveLength(1);
    });
    expect(p.reports.map(({ message }) => message.content.split("\n").at(-1))).toStrictEqual([
      "finished before stop",
    ]);
  });

  test("one process per child session when two sends race to an idle helper", async () => {
    const { p } = await child("idle-race");
    await p.call("spawn", task);
    runAt(0).ready();
    runAt(0).finish(answered("first answer"));
    await turn();
    await Promise.all([
      p.call("send", { to: "helper", message: "second" }),
      p.call("send", { to: "helper", message: "third" }),
    ]);
    expect(runs).toHaveLength(2);
    runAt(1).ready();
    await turn();
    expect(runAt(1).input.agent.sessionFile).toBe(runAt(0).input.agent.sessionFile);
    expect(runAt(1).input.first).toContain("\nsecond");
    expect(runAt(1).steers.map(({ text }) => text.split("\n").at(-1))).toStrictEqual(["third"]);
    await p.emit("session_shutdown", { reason: "quit" });
  });

  test("requeues a steer rejected while the child settles", async () => {
    const { p, s } = await child("settle-race");
    await p.call("spawn", task);
    runAt(0).ready();
    await turn();
    await p.call("send", { to: "helper", message: "arrived at settlement" });
    expect(runs).toHaveLength(1);
    expect(runAt(0).steers).toHaveLength(1);
    runAt(0).finish(answered("already finished"));
    await turn();
    expect(runAt(1).input.first).toContain("arrived at settlement");
    runAt(1).ready();
    runAt(1).finish(answered("second answer"));
    await turn();
    await p.settle(false);
    expect(reportBodies(s).map((body) => body.split("\n").at(-1))).toStrictEqual([
      "already finished",
      "second answer",
    ]);
  });

  test("does not reuse a session when the prior process never confirmed teardown", async () => {
    const { p } = await child("teardown-failure");
    await p.call("spawn", task);
    const run = runAt(0);
    run.ready();
    await turn();
    run.failTeardown(new Error("exit unconfirmed"));
    await expect(p.call("stop", { name: "helper" })).rejects.toThrow("exit unconfirmed");
    await expect(
      p.call("send", { to: "helper", message: "waits for exit" }),
    ).resolves.toStrictEqual({
      sent: true,
    });
    expect(runs).toHaveLength(1);
    run.exit();
    await vi.waitFor(() => {
      expect(runs).toHaveLength(2);
    });
  });

  test("stop while starting stops the process before its first task is admitted", async () => {
    const { p } = await child("startup-race");
    await p.call("spawn", task);
    expect(runs).toHaveLength(1);
    await expect(p.call("stop", { name: "helper", archive: true })).resolves.toStrictEqual({
      stopped: true,
    });
    await expect(runAt(0).run.exited).resolves.toBeUndefined();
    expect(
      childSessions.readRun(runAt(0).input.agent.sessionFile, runAt(0).input.bootstrap.run, "first")
        .taken.size,
    ).toBe(0);
    await expect(p.call("answer", { name: "helper" })).resolves.toMatchObject({ state: "stopped" });
    expect(p.reports).toStrictEqual([]);
  });

  test("keeps a live waiter across reload and sends no report", async () => {
    const { p, s } = await child("reload-waiter");
    const waiter = p.call("spawn", { ...task, wait: true });
    await turn();
    runAt(0).ready();
    await p.emit("session_shutdown", { reason: "reload" });
    const resumed = await host(s, dependencies);
    await resumed.emit("session_start", { reason: "reload" });
    await expect(resumed.call("answer", { name: "helper" })).resolves.toStrictEqual({
      state: "working",
    });
    runAt(0).finish(answered("survived reload"));
    await expect(waiter).resolves.toStrictEqual({ text: "survived reload" });
    await turn();
    expect(resumed.reports).toStrictEqual([]);
    expect(runs).toHaveLength(1);
  });

  test("Escape keeps a waiting report without waking or stopping either agent", async () => {
    const { p, s } = await child("esc");
    s.idle = false;
    await p.call("spawn", task);
    runAt(0).ready();
    runAt(0).finish(answered("queued before escape"));
    await turn();
    expect(p.queued).toHaveLength(0);
    await p.settle(true);
    expect(p.reports.map(({ triggerTurn }) => triggerTurn)).toStrictEqual([false]);
    expect(s.entries.filter(({ type }) => type === "custom_message")).toHaveLength(1);
    expect(p.prompts).toStrictEqual([]);
  });

  test("saves a report that finishes during Escape before scheduled dispatch", async () => {
    const resolved = Promise.withResolvers<string>();
    const s = savedParent("esc-race");
    const status = vi.fn<(key: string, value: string | undefined) => void>();
    const p = await host(s, dependencies, { setStatus: status });
    await p.emit("session_start", { reason: "startup" });
    s.idle = false;
    await p.call("spawn", task);
    runAt(0).ready();
    await turn();
    status.mockImplementationOnce(() => {
      resolved.resolve("settlement saved");
    });
    runAt(0).finish(answered("at escape"));
    await resolved.promise;
    expect(p.queued).toHaveLength(0);
    await p.settle(true);
    await turn();
    expect(p.reports.map(({ triggerTurn }) => triggerTurn)).toStrictEqual([false]);
    expect(s.entries.filter(({ type }) => type === "custom_message")).toHaveLength(1);
    expect(p.prompts).toStrictEqual([]);
  });

  test("a finished report awaits acknowledgment and wakes the current main model once", async () => {
    const { p } = await child("wake");
    await p.call("spawn", task);
    p.changeModel();
    runAt(0).ready();
    runAt(0).finish(answered("full answer"));
    await vi.waitFor(() => {
      expect(p.prompts).toHaveLength(1);
    });
    await p.settle(false);
    await p.settle(false);
    expect(p.prompts).toStrictEqual([
      {
        content: `<sender kind="subagent" conversation="child-1" name="helper" outcome="answered"/>\nfull answer`,
        model: "two",
      },
    ]);
    expect(p.reports).toHaveLength(1);
  });

  test.each(["quit", "new", "resume", "fork"])(
    "stops live old-session work on %s and recovers it only in its owner",
    async (reason) => {
      const { p, s } = await child(`switch-${reason}`);
      await p.call("spawn", task);
      runAt(0).ready();
      await p.emit("session_shutdown", { reason });
      const switched = savedParent(`next-${reason}`);
      switched.entries = [...s.entries];
      const another = await host(switched, dependencies);
      await another.emit("session_start", { reason });
      await expect(another.call("list", {})).resolves.toMatchObject({ agents: [] });
      const reopened = await host(s, dependencies);
      await reopened.emit("session_start", { reason: "resume" });
      await expect(reopened.call("answer", { name: "helper" })).resolves.toStrictEqual({
        state: "failed",
        text: TEXT.interrupted,
      });
      await vi.waitFor(() => {
        expect(reopened.reports).toHaveLength(1);
      });
      expect(reopened.reports.map(({ message }) => message.content)).toStrictEqual([
        expect.stringContaining(TEXT.interrupted),
      ]);
      expect(runs).toHaveLength(1);
    },
  );

  test("recovers an interrupted run without resubmitting a task after a crash", async () => {
    const { p, s } = await child("interrupted-run");
    await p.call("spawn", task);
    runAt(0).ready();
    expire(s);
    const reopened = await host({ ...s, entries: [...s.entries] }, dependencies);
    await reopened.emit("session_start", { reason: "startup" });
    await turn();
    await expect(reopened.call("answer", { name: "helper" })).resolves.toStrictEqual({
      state: "failed",
      text: TEXT.interrupted,
    });
    await vi.waitFor(() => {
      expect(reopened.reports).toHaveLength(1);
    });
    expect(reopened.reports.map(({ message }) => message.content)).toStrictEqual([
      expect.stringContaining(TEXT.interrupted),
    ]);
    expect(runs).toHaveLength(1);
    await p.emit("session_shutdown", { reason: "quit" });
  });

  test("tells other extensions how many helpers are running, also after a reload", async () => {
    const { p, s } = await child("running-notice");
    await p.call("spawn", task);
    expect(p.running.at(-1)).toStrictEqual({ running: 1 });
    await p.emit("session_shutdown", { reason: "reload" });
    const reloaded = await host(s, dependencies);
    await reloaded.emit("session_start", { reason: "reload" });
    expect(reloaded.running.at(-1)).toStrictEqual({ running: 1 });
    runAt(0).ready();
    runAt(0).finish(answered("done"));
    await vi.waitFor(() => {
      expect(reloaded.running.at(-1)).toStrictEqual({ running: 0 });
    });
  });

  test("does not resubmit an unread first task after reopening", async () => {
    const { p, s } = await child("crash-before-admission");
    await p.call("spawn", task);
    await p.emit("session_shutdown", { reason: "quit" });
    const recovered = await host(s, dependencies);
    await recovered.emit("session_start", { reason: "startup" });
    await vi.waitFor(() => {
      expect(recovered.reports).toHaveLength(1);
    });
    expect(recovered.reports.map(({ message }) => message.content)).toStrictEqual([
      expect.stringContaining(TEXT.interrupted),
    ]);
    expect(runs).toHaveLength(1);
  });

  test("renders full report text at narrow and wide widths through the registered renderer", async () => {
    const { p } = await child("report-view");
    await p.call("spawn", task);
    runAt(0).ready();
    runAt(0).finish(answered("alpha beta gamma delta epsilon\nfinal line"));
    await turn();
    await vi.waitFor(() => {
      expect(p.reports).toHaveLength(1);
    });
    const report = p.reports[0]?.message;
    expect.assert(report !== undefined);
    const narrow = p.renderReport(report, 16);
    const wide = p.renderReport(report, 80);
    expect(narrow.length).toBeGreaterThan(wide.length);
    expect(narrow.join(" ").replaceAll(/\s+/gu, " ")).toContain(
      "alpha beta gamma delta epsilon final line",
    );
    expect(wide.join("\n")).toContain("helper · Subagents");
    expect(wide.join("\n")).not.toContain("<sender");
    expect(p.statuses.at(-1)).toBe("Subagents · 0 running · 0 failed · 1 inactive");
  });

  test("recovers a quiet stop without reporting it after a crash", async () => {
    const { p, s } = await child("crash-quiet-stop");
    await p.call("spawn", task);
    const run = runAt(0);
    run.ready();
    run.failTeardown(new Error("pending exit"));
    await expect(p.call("stop", { name: "helper" })).rejects.toThrow("pending exit");
    expire(s);
    const recovered = await host(s, dependencies);
    await recovered.emit("session_start", { reason: "startup" });
    expect(recovered.reports).toStrictEqual([]);
    await expect(recovered.call("answer", { name: "helper" })).resolves.toStrictEqual({
      state: "stopped",
      text: TEXT.userStopped,
    });
    await p.emit("session_shutdown", { reason: "quit" });
  });

  test.each([
    { once: false, reports: ["durable answer"] },
    { once: true, reports: [] },
  ])(
    "recovers a saved child ending before the parent saves it (once $once)",
    async ({ once, reports }) => {
      const { p, s } = await child(`child-ended-${once}`);
      const result = p.call("spawn", { ...task, once });
      await vi.waitFor(() => {
        expect(runs).toHaveLength(1);
      });
      const run = runAt(0);
      run.ready();
      disk.failSaves(() => true);
      run.finish(answered("durable answer"));
      await vi.waitFor(() => {
        expect(p.notifications).toContain("Error: ENOSPC synthetic failure");
      });
      disk.failSaves(() => false);
      expire(s);
      const recovered = await host(s, dependencies);
      await recovered.emit("session_start", { reason: "startup" });
      await expect(recovered.call("list", { archived: true })).resolves.toMatchObject({
        agents: [{ name: "helper", archived: once, state: "idle" }],
      });
      await vi.waitFor(() => {
        expect(recovered.reports).toHaveLength(reports.length);
      });
      expect(
        recovered.reports.map(({ message }) => message.content.split("\n").at(-1)),
      ).toStrictEqual(reports);
      expect(runs).toHaveLength(1);
      await p.emit("session_shutdown", { reason: "quit" });
      await result;
    },
  );

  test("does not duplicate a report after a crash before acknowledgment", async () => {
    const { p, s } = await child("crash-report");
    await p.call("spawn", task);
    runAt(0).ready();
    runAt(0).finish(answered("saved answer"));
    await vi.waitFor(() => {
      expect(p.prompts).toHaveLength(1);
    });
    expire(s);
    const after = await host({ ...s, idle: true, entries: [...s.entries] }, dependencies);
    await after.emit("session_start", { reason: "startup" });
    expect(after.reports).toStrictEqual([]);
    await expect(after.call("answer", { name: "helper" })).resolves.toStrictEqual({
      state: "idle",
      text: "saved answer",
    });
    expect(runs).toHaveLength(1);
    await p.emit("session_shutdown", { reason: "quit" });
  });
});
