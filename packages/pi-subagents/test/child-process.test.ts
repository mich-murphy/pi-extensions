import { ChildProcess } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { startChild } from "../child-process.ts";
import { CHILD_RPC, TEXT } from "../contract.ts";
import type { StartChild, StartChildInput } from "../contract.ts";
import { childInput } from "./fixtures/child-input.ts";
import { fixture } from "./fixtures/run-store.ts";
import { transcriptChildren } from "./fixtures/transcript-child.ts";

const ps =
  vi.fn<() => Promise<Array<{ pid: number; parent: number; group: number; state: string }>>>();

const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      id: Schema.optionalKey(Schema.String),
      value: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
      cancelled: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

type Command = ReturnType<typeof decode>;
class Peer extends ChildProcess {
  override readonly pid = 4000;
  override readonly stdin = new PassThrough();
  override readonly stdout = new PassThrough();
  override readonly stderr = new PassThrough();
  override readonly stdio: ChildProcessWithoutNullStreams["stdio"] = [
    this.stdin,
    this.stdout,
    this.stderr,
    null,
    null,
  ];
  readonly commands: Array<Command> = [];

  constructor() {
    super();
    this.stdin.on("data", (data: Buffer) => this.commands.push(decode(data.toString())));
  }

  override kill = vi.fn<(signal?: number | NodeJS.Signals) => boolean>((signal) => {
    if (signal === "SIGKILL") {
      this.exit();
    }
    return true;
  });

  exit() {
    Object.defineProperty(this, "exitCode", { value: 0 });
    this.emit("exit", 0, null);
  }

  emitRecord(record: object) {
    this.stdout.write(`${JSON.stringify(record)}\r\n`);
  }

  acknowledge(index: number, name: string, status: string, success = true) {
    const command = this.commands[index];
    this.emitRecord(childStatus(`${name}:${command?.id}`, status));
    this.respond(command, { disposition: "handled" }, success);
  }

  respond(command: Command | undefined, data: object, success = true) {
    this.emitRecord({ type: "response", id: command?.id, success, data });
  }

  dialog(id: string, request: object, title: string = CHILD_RPC.title, method = "input") {
    this.emitRecord({
      type: "extension_ui_request",
      method,
      id,
      title,
      placeholder: JSON.stringify(request),
    });
  }
}

let cwd: string;
const entry = new URL("../index.ts", import.meta.url);
const next = async () => vi.advanceTimersByTimeAsync(0);
const childStatus = (statusKey: string, statusText: string) => ({
  type: "extension_ui_request",
  method: "setStatus",
  statusKey,
  statusText,
});

async function launch(overrides: Partial<StartChildInput> = {}) {
  const input = await childInput(cwd, "first 🌱 task", ["codemode"]);
  vi.useFakeTimers();
  const child = new Peer();
  const error = vi.fn<(error: unknown) => void>();
  const run = startChild(entry, { ...input, error, ...overrides }, () => child, ps);
  const ready = async (thinkingLevel = "off") => {
    child.respond(child.commands[0], {
      model: { provider: "fixture", id: "one" },
      sessionId: input.agent.conversation,
      thinkingLevel,
    });
    await next();
  };
  const primed = async () => {
    await ready();
    child.acknowledge(1, CHILD_RPC.batchCommand, "ready");
    await next();
  };
  const started = async () => {
    await primed();
    child.respond(child.commands[2], { disposition: "started" });
    await next();
  };
  return { child, run, input, error, ready, primed, started };
}

const inventory = (parent: number, state: string) => [
  { pid: 4000, parent, group: 4000, state },
  { pid: 4001, parent: 4000, group: 4001, state: "S" },
  { pid: 4002, parent: 4000, group: 4000, state: "S" },
  { pid: 4003, parent: 4001, group: 4001, state: "S" },
  { pid: 4004, parent: 9999, group: 4004, state: "S" },
  { pid: 4005, parent: 4000, group: 4005, state: "Z" },
];

describe("child process transport", () => {
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "subagents-transport-"));
    ps.mockReset();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await rm(cwd, { recursive: true, force: true });
  });

  test("decodes a CRLF record split inside UTF-8, preserving U+2028", async () => {
    const request = {
      action: "send",
      args: { to: "main", message: "left\u2028right 🌱" },
    } as const;
    const received = vi.fn<StartChildInput["onRequest"]>(
      async () => ({ action: "send", answer: { sent: true } }) as const,
    );
    const { child, started } = await launch({ onRequest: received });
    await started();
    const record = Buffer.from(
      `${JSON.stringify({
        type: "extension_ui_request",
        method: "input",
        title: CHILD_RPC.title,
        id: "split",
        placeholder: JSON.stringify(request),
      })}\r\n`,
    );
    const split = record.indexOf(Buffer.from("🌱")) + 2;
    const decoded = new StringDecoder("utf8");
    child.stdout.emit("data", decoded.write(record.subarray(0, split)));
    child.stdout.emit("data", decoded.write(record.subarray(split)));
    await next();
    expect(received).toHaveBeenCalledExactlyOnceWith(request, expect.any(AbortSignal));
    expect(child.commands.at(-1)).toMatchObject({ id: "split", type: "extension_ui_response" });
    child.exit();
  });

  test("normal exit does not signal even with an open stdout", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const { child, run, started } = await launch();
    await started();
    child.emitRecord(childStatus(CHILD_RPC.ended, "run"));
    child.exit();
    await run.stop();
    expect(child.kill).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(ps).not.toHaveBeenCalled();
    expect(child.stdout.destroyed).toBe(true);
  });

  test("escalation signals the stopped child's direct commands and only groups they lead", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    ps.mockResolvedValue(inventory(process.pid, "T"));
    const { child, run, started } = await launch();
    await started();
    const stopped = run.stop();
    expect(child.commands.map(({ type }) => type)).toStrictEqual([
      "get_state",
      "prompt",
      "prompt",
      "clear_queue",
      "abort",
    ]);
    await vi.advanceTimersByTimeAsync(5000);
    await stopped;
    expect(child.kill.mock.calls).toStrictEqual([["SIGTERM"], ["SIGSTOP"], ["SIGKILL"]]);
    expect(kill.mock.calls).toStrictEqual([
      [-4001, "SIGKILL"],
      [4002, "SIGKILL"],
    ]);
  });

  test.each([
    [process.pid, "R"],
    [process.pid + 1, "T"],
  ])(
    "does not signal commands when the snapshot shows parent %i and state %s",
    async (parent, status) => {
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      ps.mockResolvedValue(inventory(parent, status));
      const { child, run, started } = await launch();
      await started();
      const stopped = run.stop();
      await vi.advanceTimersByTimeAsync(5000);
      await stopped;
      expect(child.kill).toHaveBeenLastCalledWith("SIGKILL");
      expect(kill).not.toHaveBeenCalled();
    },
  );

  test("a stuck child is killed before Pi's five-second exit after losing its terminal", async () => {
    vi.spyOn(process, "kill").mockReturnValue(true);
    ps.mockResolvedValue(inventory(process.pid, "T"));
    const { child, run, started } = await launch();
    await started();
    const stopped = run.stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(child.kill).toHaveBeenLastCalledWith("SIGKILL");
    await stopped;
  });

  test("a failed ps still kills the stuck child and its session can be started again", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const error = new Error("synthetic inventory failure");
    ps.mockRejectedValue(error);
    const first = await launch();
    await first.started();
    const stopped = first.run.stop().catch((error_: unknown) => error_);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(stopped).resolves.toBe(error);
    await first.run.exited;
    expect(first.child.kill).toHaveBeenLastCalledWith("SIGKILL");
    expect(first.error).toHaveBeenCalledExactlyOnceWith(error);
    expect(kill).not.toHaveBeenCalled();
    const second = new Peer();
    const restarted = startChild(entry, first.input, () => second);
    second.respond(second.commands[0], {
      model: { provider: "fixture", id: "one" },
      sessionId: first.input.agent.conversation,
      thinkingLevel: "off",
    });
    await next();
    second.acknowledge(1, CHILD_RPC.batchCommand, "ready");
    await next();
    expect(second.commands[2]?.message).toBe(first.input.first);
    second.exit();
    await restarted.exited;
  });

  test("a denied command signal is reported while the remaining commands and root are stopped", async () => {
    const denied = Object.assign(new Error("fixture EPERM"), { code: "EPERM" });
    const kill = vi
      .spyOn(process, "kill")
      .mockImplementationOnce(() => {
        throw denied;
      })
      .mockReturnValue(true);
    ps.mockResolvedValue(inventory(process.pid, "T"));
    const { child, run, error, started } = await launch();
    await started();
    const stopped = run.stop().catch((error_: unknown) => error_);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(stopped).resolves.toMatchObject({
      message: "Could not stop every command of a subagent",
    });
    await run.exited;
    expect(child.kill).toHaveBeenLastCalledWith("SIGKILL");
    expect(kill.mock.calls).toStrictEqual([
      [-4001, "SIGKILL"],
      [4002, "SIGKILL"],
    ]);
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ errors: [denied] }));
  });

  test("a child that exits before readiness confirms exit without a first prompt", async () => {
    const { child, run } = await launch();
    child.exit();
    await expect(run.exited).resolves.toBeUndefined();
    expect(child.commands.map(({ type }) => type)).toStrictEqual(["get_state"]);
  });

  test("a child that never becomes ready times out", async () => {
    const { child, run } = await launch();
    await vi.advanceTimersByTimeAsync(10_000);
    child.exit();
    await expect(run.exited).resolves.toBe(TEXT.failed(TEXT.childNotReady));
  });

  test("startup timeout resumes after compaction ends without a prompt disposition", async () => {
    const { child, run, primed } = await launch();
    await primed();
    child.emitRecord({ type: "compaction_start" });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(child.stdin.writable).toBe(true);
    child.emitRecord({ type: "compaction_end" });
    await vi.advanceTimersByTimeAsync(10_000);
    child.exit();
    await expect(run.exited).resolves.toBe(TEXT.failed("child Pi did not accept the prompt"));
  });

  test("automatic teardown reports an unconfirmed exit without an unhandled rejection", async () => {
    const { child, run, error } = await launch();
    child.kill.mockReturnValue(true);
    ps.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(17_000);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: TEXT.stopUnconfirmed }),
    );
    child.exit();
    await run.exited;
  });

  test("a ready child that never accepts the first prompt times out", async () => {
    const { child, run, primed } = await launch();
    await primed();
    await vi.advanceTimersByTimeAsync(10_000);
    child.exit();
    await expect(run.exited).resolves.toBe(TEXT.failed("child Pi did not accept the prompt"));
  });

  test("overlapping model commands use their own acknowledgements", async () => {
    const { child, run, started } = await launch();
    await started();
    const unavailable = { provider: "fixture", model: "missing", thinking: "off" } as const;
    const available = { ...unavailable, model: "one" };
    const first = run.setModel(unavailable).catch((error: unknown) => error);
    const second = run.setModel(available);
    await next();
    const [one, two] = child.commands.slice(3);
    child.emitRecord(childStatus(`${CHILD_RPC.modelCommand}:${one?.id}`, "unavailable"));
    child.emitRecord(childStatus(`${CHILD_RPC.modelCommand}:${two?.id}`, "staged"));
    child.respond(two, { disposition: "handled" });
    child.respond(one, { disposition: "handled" });
    await expect(first).resolves.toHaveProperty("message", expect.stringContaining("missing"));
    await expect(second).resolves.toBeUndefined();
    child.exit();
  });

  test("a prior model acknowledgement cannot authorize a later command that loses its child", async () => {
    const { child, run, started } = await launch();
    await started();
    const model = { provider: "fixture", model: "one", thinking: "off" } as const;
    const first = run.setModel(model);
    await next();
    child.acknowledge(3, CHILD_RPC.modelCommand, "staged");
    await first;
    const second = run.setModel(model).catch((error: unknown) => error);
    await next();
    child.exit();
    await expect(second).resolves.toBeInstanceOf(Error);
  });

  test("late steers wait for a positive batch acknowledgement and first prompt disposition", async () => {
    const { child, run, ready } = await launch();
    run.steer({ id: "early", text: "early" });
    await ready();
    expect(child.commands.at(-1)?.message).toContain('"id":"early"');
    run.steer({ id: "late", text: "late" });
    await next();
    expect(child.commands).toHaveLength(2);
    child.acknowledge(1, CHILD_RPC.batchCommand, "ready");
    await next();
    expect(child.commands).toHaveLength(3);
    child.respond(child.commands[2], { disposition: "started" });
    await next();
    expect(child.commands.at(-1)?.message).toContain('"id":"late"');
    child.exit();
  });

  test.each([
    [
      "failed start marker",
      (peer: Peer) => {
        peer.acknowledge(1, CHILD_RPC.batchCommand, "write-failed");
      },
      TEXT.startedWriteFailed,
    ],
    [
      "stdin error",
      (peer: Peer) => {
        peer.stdin.emit("error", new Error("closed pipe"));
      },
      TEXT.failed(TEXT.childExited),
    ],
  ] as const)(
    "a %s fails a one-shot and tells the sender of an unread question",
    async (_label, fail, error) => {
      const peer = new Peer();
      const nextChild = transcriptChildren();
      const transport = vi.fn<StartChild>(nextChild.start).mockImplementationOnce((input) =>
        startChild(
          entry,
          input,
          () => peer,
          async () => [],
        ),
      );
      const f = fixture(transport);
      try {
        const p = await f.open();
        const done = p.call("spawn", { name: "A", task: "first", once: true });
        await vi.waitFor(() => {
          expect(peer.commands).toHaveLength(1);
        });
        await p.call("send", { to: "A", message: "accepted" });
        peer.respond(peer.commands[0], {
          model: { provider: "fixture", id: "one" },
          sessionId: transport.mock.calls[0]?.[0].agent.conversation,
          thinkingLevel: "off",
        });
        await vi.waitFor(() => {
          expect(peer.commands[1]?.message).toContain("accepted");
        });
        fail(peer);
        await vi.waitFor(() => {
          expect(peer.stdin.writableEnded).toBe(true);
        });
        peer.exit();
        await expect(done).resolves.toStrictEqual({ error });
        await vi.waitFor(() => {
          expect(p.reports.map(({ message }) => message.content.split("\n").at(-1))).toStrictEqual([
            TEXT.archivedBeforeReading,
          ]);
        });
        expect(transport).toHaveBeenCalledTimes(1);
      } finally {
        peer.exit();
        await f.close();
      }
    },
  );

  test("a generic prompt disposition without a batch acknowledgement does not start the task", async () => {
    const { child, run, ready } = await launch();
    run.steer({ id: "early", text: "early" });
    await ready();
    child.respond(child.commands[1], { disposition: "handled" });
    await next();
    expect(child.commands).toHaveLength(2);
    child.exit();
    await expect(run.exited).resolves.toBe(TEXT.batchRefused);
  });

  test("checks the child's effective thinking before sending the task", async () => {
    const { child, run, input, ready } = await launch();
    await ready("high");
    child.exit();
    await expect(run.exited).resolves.toBe(
      TEXT.failed(TEXT.thinkingNotApplied(input.agent.model, "high")),
    );
    expect(child.commands.map(({ type }) => type)).toStrictEqual(["get_state"]);
  });

  test("stop during startup wins over a late ready response", async () => {
    const { child, run, ready } = await launch();
    const stopped = run.stop();
    await ready();
    child.exit();
    await stopped;
    expect(child.commands.map(({ type }) => type)).toStrictEqual([
      "get_state",
      "clear_queue",
      "abort",
    ]);
  });

  test("a request still open when the child exits is cancelled before the run ends", async () => {
    const reply = Promise.withResolvers<never>();
    const received = vi.fn<StartChildInput["onRequest"]>(async () => reply.promise);
    const { child, run, started } = await launch({ onRequest: received });
    await started();
    child.dialog("ask", { action: "list", args: {} });
    await next();
    const signal = received.mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(false);
    const cancelledAtEnd = run.exited.then(() => signal?.aborted);
    child.exit();
    await expect(cancelledAtEnd).resolves.toBe(true);
  });

  test("a failed signal after Stop does not turn the stop into a failed start", async () => {
    const { child, run, error, started } = await launch();
    await started();
    const stopped = run.stop();
    const failure = new Error("kill EPERM");
    child.emit("error", failure);
    child.exit();
    await stopped;
    await expect(run.exited).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledExactlyOnceWith(failure);
  });

  test("a thrown request diagnostic stays local", async () => {
    const secret = new Error("synthetic secret 491");
    const { child, error, started } = await launch({
      async onRequest() {
        throw secret;
      },
    });
    await started();
    child.dialog("ask", { action: "list", args: {} });
    await next();
    expect(error).toHaveBeenCalledExactlyOnceWith(secret);
    expect(child.commands.at(-1)).toStrictEqual({
      id: "ask",
      type: "extension_ui_response",
      value: JSON.stringify({ error: TEXT.internal }),
    });
    child.exit();
  });

  test("cancels unrelated dialogs and refuses forged senders and main-only actions", async () => {
    const forward = vi.fn<StartChildInput["onRequest"]>();
    const { child, started } = await launch({ onRequest: forward });
    await started();
    child.dialog("unknown", {}, "foreign", "confirm");
    child.dialog("forged", {
      action: "send",
      args: { to: "main", message: "pretend" },
      from: "other",
    });
    for (const action of ["spawn", "update", "stop"]) {
      child.dialog(action, { action, args: {} });
    }
    await next();
    expect(forward).not.toHaveBeenCalled();
    expect(child.commands.slice(3)).toStrictEqual([
      { type: "extension_ui_response", id: "unknown", cancelled: true },
      ...["forged", "spawn", "update", "stop"].map((id) => ({
        type: "extension_ui_response",
        id,
        value: JSON.stringify({ error: TEXT.invalidChildRequest }),
      })),
    ]);
    child.exit();
  });
});
