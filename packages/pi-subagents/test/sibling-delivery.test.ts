import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { childSessions } from "../child-session.ts";
import { RUN_ENTRY, TEXT } from "../contract.ts";
import { answered, turn } from "./fixtures/coordinator-host.ts";
import { fixture, transcriptText } from "./fixtures/run-store.ts";

function branch(run: Awaited<ReturnType<typeof f.at>>) {
  const file = run.input.agent.sessionFile;
  return SessionManager.open(file, dirname(file)).getBranch();
}

const branchText = (run: Awaited<ReturnType<typeof f.at>>) => JSON.stringify(branch(run));
const branchReports = (run: Awaited<ReturnType<typeof f.at>>) =>
  branch(run).flatMap((entry) =>
    entry.type === "custom_message" &&
    typeof entry.content === "string" &&
    entry.content.includes("outcome=")
      ? [entry.content]
      : [],
  );

const signal = () => new AbortController().signal;
let f: ReturnType<typeof fixture>;

async function ask(from: Awaited<ReturnType<typeof f.at>>, to: string, message: string) {
  return from.input.onRequest({ action: "send", args: { to, message } }, signal());
}

async function pair() {
  const parent = await f.open();
  await parent.call("spawn", { name: "A", task: "a" });
  const a = await f.at(0);
  a.start();
  await parent.call("spawn", { name: "B", task: "b" });
  const b = await f.at(1);
  b.start();
  await ask(a, "B", "question for B");
  b.take();
  return { parent, a, b };
}

async function restore(parent: Awaited<ReturnType<typeof f.open>>, conversation: string) {
  const menu = vi
    .spyOn(await import("../view.ts"), "showSubagents")
    .mockImplementationOnce(async (_ui, controls) => {
      controls.restoreFromView(conversation);
    });
  try {
    await parent.command();
  } finally {
    menu.mockRestore();
  }
}

function boundedRelocations(cap: number, gate = Promise.resolve()) {
  const relocate = childSessions.relocate;
  let attempts = 0;
  return vi.spyOn(childSessions, "relocate").mockImplementation(async (...args) => {
    attempts++;
    if (attempts === cap) {
      f.failSaves(() => true);
    }
    await gate;
    return relocate(...args);
  });
}

describe("sibling reports", () => {
  beforeEach(() => {
    f = fixture();
  });
  afterEach(async () => f.close());

  test("a failed ending save, Restore and a later wake deliver each report once in order", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { parent, a, b } = await pair();
      await parent.call("spawn", { name: "C", task: "c" });
      const c = await f.at(2);
      c.start();
      await ask(a, "C", "question for C");
      c.take();
      await parent.call("stop", { name: "A", archive: true });
      b.end(answered("OLDER REPORT"));
      await turn();
      c.end(answered("NEWER REPORT"));
      await turn();
      await parent.call("spawn", { name: "D", task: "d" });
      const d = await f.at(3);
      d.start();
      const writes = vi
        .fn<(content: string) => boolean>()
        .mockReturnValueOnce(true)
        .mockReturnValue(false);
      f.failSaves(writes);
      d.end(answered("OTHER ENDING"));
      await turn();
      expect(writes).toHaveBeenCalledOnce();
      expect(parent.notifications).toContainEqual(expect.stringContaining("ENOSPC"));
      await restore(parent, a.input.agent.conversation);
      expect(f.runs).toHaveLength(4);
      expect(branchReports(a)).toStrictEqual([]);
      f.failSaves(() => true);
      await expect(parent.call("stop", { name: "A" })).rejects.toThrow("ENOSPC");
      f.failSaves(() => false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.runs).toHaveLength(4);
      await parent.call("send", { to: "A", message: "WAKE" });
      const resumed = await f.at(4);
      resumed.start();
      resumed.take();
      expect(branchText(resumed)).toMatch(/OLDER REPORT.*NEWER REPORT.*WAKE/u);
      expect(transcriptText(resumed).split("OLDER REPORT")).toHaveLength(2);
      expect(transcriptText(resumed).split("NEWER REPORT")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a wrong transcript fails the waited question behind an unread report", async () => {
    const { parent, a, b } = await pair();
    b.end(answered("HELD REPORT"));
    await turn();
    await parent.call("stop", { name: "A" });
    writeFileSync(a.input.agent.sessionFile, readFileSync(b.input.agent.sessionFile));
    const launches = boundedRelocations(3);
    const heard = vi.fn<(result: unknown) => void>();
    void parent.call("send", { to: "A", message: "WAIT HERE", wait: true }).then(heard);
    try {
      await turn();
      expect({ attempts: launches.mock.calls.length, results: heard.mock.calls }).toStrictEqual({
        attempts: 1,
        results: [[{ error: TEXT.failed(TEXT.notStarted) }]],
      });
    } finally {
      launches.mockRestore();
    }
  });

  test("two held reports and three queued questions make progress one question per failed launch", async () => {
    const { parent, a, b } = await pair();
    await parent.call("spawn", { name: "C", task: "c" });
    const c = await f.at(2);
    c.start();
    await ask(a, "C", "question for C");
    c.take();
    b.end(answered("OLDER REPORT"));
    c.end(answered("NEWER REPORT"));
    await turn();
    await parent.call("stop", { name: "A" });
    const original = readFileSync(a.input.agent.sessionFile);
    writeFileSync(a.input.agent.sessionFile, readFileSync(b.input.agent.sessionFile));
    const gate = Promise.withResolvers<undefined>();
    const launches = boundedRelocations(5, gate.promise);
    try {
      const heard = vi.fn<(question: string, result: unknown) => void>();
      const questions = ["FIRST", "SECOND", "THIRD"].map(async (message) => {
        heard(message, await parent.call("send", { to: "A", message, wait: true }));
      });
      gate.resolve(undefined);
      await turn();
      expect(launches).toHaveBeenCalledTimes(3);
      expect(heard.mock.calls).toStrictEqual(
        ["FIRST", "SECOND", "THIRD"].map((message) => [
          message,
          { error: TEXT.failed(TEXT.notStarted) },
        ]),
      );
      expect(parent.notifications).toStrictEqual([`Error: ${TEXT.transcriptMissing("A")}`]);
      await Promise.all(questions);
    } finally {
      launches.mockRestore();
    }
    await expect(
      parent.call("send", { to: "A", message: "A LATER EPISODE", wait: true }),
    ).resolves.toStrictEqual({
      error: TEXT.failed(TEXT.notStarted),
    });
    expect(parent.notifications).toStrictEqual([
      `Error: ${TEXT.transcriptMissing("A")}`,
      `Error: ${TEXT.transcriptMissing("A")}`,
    ]);
    writeFileSync(a.input.agent.sessionFile, original);
    await parent.call("send", { to: "A", message: "WAKE" });
    const resumed = await f.at(3);
    resumed.start();
    resumed.take();
    expect(branchText(resumed)).toMatch(/OLDER REPORT.*NEWER REPORT.*WAKE/u);
    expect(branchText(resumed)).not.toMatch(/FIRST|SECOND|THIRD/u);
  });

  test("a transcript lost again after it was restored warns again while questions are queued", async () => {
    const { parent, a, b } = await pair();
    await parent.call("stop", { name: "A" });
    const file = a.input.agent.sessionFile;
    const original = readFileSync(file);
    const wrong = readFileSync(b.input.agent.sessionFile);
    const gate = Promise.withResolvers<undefined>();
    const relocate = childSessions.relocate;
    const finding =
      (content: Buffer): typeof relocate =>
      async (...args) => {
        await gate.promise;
        writeFileSync(file, content);
        return relocate(...args);
      };
    const launches = vi
      .spyOn(childSessions, "relocate")
      .mockImplementationOnce(finding(wrong))
      .mockImplementationOnce(finding(original))
      .mockImplementationOnce(finding(wrong));
    try {
      const replies = Promise.all(
        ["FIRST", "SECOND", "THIRD"].map(async (message) =>
          parent.call("send", { to: "A", message, wait: true }),
        ),
      );
      gate.resolve(undefined);
      const resumed = await f.at(2);
      expect(parent.notifications).toStrictEqual([`Error: ${TEXT.transcriptMissing("A")}`]);
      resumed.start();
      resumed.end(answered("SECOND ANSWER"));
      await expect(replies).resolves.toStrictEqual([
        { error: TEXT.failed(TEXT.notStarted) },
        { text: "SECOND ANSWER" },
        { error: TEXT.failed(TEXT.notStarted) },
      ]);
      expect(launches).toHaveBeenCalledTimes(3);
      expect(parent.notifications).toStrictEqual([
        `Error: ${TEXT.transcriptMissing("A")}`,
        `Error: ${TEXT.transcriptMissing("A")}`,
      ]);
    } finally {
      launches.mockRestore();
    }
  });

  test("a late report is not steered to an exited slot or placed ahead of older held mail", async () => {
    const p = await f.open();
    const once = p.call("spawn", { name: "A", task: "a", once: true });
    const a = await f.at(0);
    a.start();
    await p.call("spawn", { name: "B", task: "b" });
    const b = await f.at(1);
    b.start();
    await ask(a, "B", "question for B");
    b.take();
    await p.call("spawn", { name: "C", task: "c" });
    const c = await f.at(2);
    c.start();
    await ask(a, "C", "question for C");
    c.take();
    b.end(answered("OLDER REPORT"));
    await turn();
    expect(a.held.map(({ text }) => text)).toStrictEqual([expect.stringContaining("OLDER REPORT")]);
    f.failSaves((content) => content.includes("ONE SHOT"));
    a.end(answered("ONE SHOT"));
    await turn();
    await expect(p.call("stop", { name: "A" })).rejects.toThrow("ENOSPC");
    c.end(answered("NEWER REPORT"));
    await turn();
    f.failSaves(() => false);
    await once;
    expect({
      steered: a.held.map(({ text }) => text.split("\n").at(-1)),
      placed: branchReports(a),
    }).toStrictEqual({ steered: ["OLDER REPORT"], placed: [] });
    await p.call("send", { to: "A", message: "WAKE" });
    const reader = await f.at(3);
    reader.start();
    reader.take();
    expect(branchText(reader)).toMatch(/OLDER REPORT.*NEWER REPORT.*WAKE/u);
  });

  test.each([
    [
      "Archive",
      async (parent: Awaited<ReturnType<typeof f.open>>) => {
        await parent.call("stop", { name: "A", archive: true });
        return { recipient: parent, expected: [] };
      },
    ],
    [
      "reopen",
      async (parent: Awaited<ReturnType<typeof f.open>>) => {
        await parent.emit("session_shutdown", { reason: "quit" });
        return { recipient: await f.open("resume"), expected: [TEXT.interrupted] };
      },
    ],
  ] as const)(
    "failed settlement cannot publish a provisional report before %s",
    async (_kind, revise) => {
      const p = await f.open();
      const once = p.call("spawn", { name: "A", task: "a", once: true });
      const a = await f.at(0);
      a.start();
      await p.call("spawn", { name: "B", task: "b" });
      const b = await f.at(1);
      b.start();
      await expect(ask(b, "A", "UNREAD")).resolves.toStrictEqual({
        action: "send",
        answer: { sent: true },
      });
      await p.call("stop", { name: "B", archive: true });
      f.failSaves(() => true);
      a.end(answered("ONE SHOT"));
      await vi.waitFor(() => {
        expect(p.notifications).toHaveLength(1);
      });
      f.failSaves(() => false);
      const { recipient, expected } = await revise(p);
      await once;
      expect(branchReports(b)).toStrictEqual([]);
      await recipient.call("send", { to: "B", message: "WAKE" });
      const reader = await f.at(2);
      reader.start();
      reader.take();
      expect(
        reader.taken
          .flat()
          .filter((text) => text.includes("outcome="))
          .map((text) => text.split("\n").at(-1)),
      ).toStrictEqual(expected);
    },
  );

  test("a live schema caller in the retry part did not hear an earlier same-sender answer", async () => {
    const p = await f.open();
    const waiting = p.call("spawn", {
      name: "A",
      task: "a",
      wait: true,
      schema: { type: "object" },
    });
    const a = await f.at(0);
    a.start();
    await p.call("send", { to: "A", message: "Q" });
    const unread = f.read().messages.at(-1)?.id;
    a.take();
    a.part(answered("EARLIER ANSWER"));
    a.end({ state: "answered", text: "LATER ANSWER", reply: { ok: false } });
    await expect(waiting).resolves.toStrictEqual({ result: { ok: false } });
    await vi.waitFor(() => {
      expect(
        p.reports.map(({ message }) => [message.details.id, message.content.split("\n").at(-1)]),
      ).toStrictEqual([[`report:${unread}`, "EARLIER ANSWER"]]);
    });
  });

  test("recovery does not publish a report before its recovery decision is saved", async () => {
    const { parent, a, b } = await pair();
    await parent.call("stop", { name: "A", archive: true });
    const file = b.input.agent.sessionFile;
    SessionManager.open(file, dirname(file)).appendCustomEntry(RUN_ENTRY, {
      run: b.input.bootstrap.run,
      state: "ended",
      outcome: answered("RECOVERED SIBLING"),
    });
    await parent.emit("session_shutdown", { reason: "quit" });
    f.failSaves(() => true);
    const resumed = await f.open("resume");
    await expect(resumed.call("answer", { name: "B" })).rejects.toThrow("ENOSPC");
    expect(branchReports(a)).toStrictEqual([]);
    f.failSaves(() => false);
    await expect(resumed.call("answer", { name: "B" })).resolves.toStrictEqual({
      state: "idle",
      text: "RECOVERED SIBLING",
    });
    expect(branchReports(a)).toStrictEqual([]);
    await resumed.call("send", { to: "A", message: "WAKE RECOVERY READER" });
    const reader = await f.at(2);
    reader.start();
    reader.take();
    expect(branchText(reader)).toMatch(/RECOVERED SIBLING.*WAKE RECOVERY READER/u);
    expect(transcriptText(reader).split("RECOVERED SIBLING")).toHaveLength(2);
  });

  test("a saved answer survives a crash before the reader takes it", async () => {
    const { a, b } = await pair();
    a.end(answered("a done"));
    b.end(answered("B ANSWER"));
    const receiving = await f.at(2);
    expect(receiving.input.first).toContain("B ANSWER");
    const first = await f.crash();
    const second = await f.crash();
    expect([first.notifications, second.notifications]).toStrictEqual([[], []]);
    expect(transcriptText(receiving)).not.toContain("B ANSWER");
    expect(f.runs).toHaveLength(3);
    await second.call("send", { to: "B", message: "UNRELATED WAKE" });
    const unrelated = await f.at(3);
    expect(unrelated.input.agent.name).toBe("B");
    expect(f.runs).toHaveLength(4);
    await second.call("send", { to: "A", message: "WAKE AFTER CRASH" });
    const resumed = await f.at(4);
    resumed.start();
    resumed.take();
    expect(branchText(resumed)).toMatch(/B ANSWER.*WAKE AFTER CRASH/u);
    expect(transcriptText(resumed).split("B ANSWER")).toHaveLength(2);
  });

  test.each([
    [
      "retry",
      async (parent: Awaited<ReturnType<typeof f.open>>) => {
        await vi.advanceTimersByTimeAsync(1000);
        return parent;
      },
    ],
    ["crash", async () => f.crash()],
  ] as const)("a report already taken is not delivered again after %s", async (_kind, recover) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { parent, a, b } = await pair();
      a.end(answered("a done"));
      b.end(answered("TAKEN REPORT"));
      const receiving = await f.at(2);
      const id = receiving.input.agent.run?.first;
      expect.assert(id !== undefined);
      receiving.start();
      expect(transcriptText(receiving).split("TAKEN REPORT")).toHaveLength(2);
      f.failSaves((contents) => contents.includes("READER FINISHED"));
      receiving.end(answered("READER FINISHED"));
      await turn();
      expect(parent.notifications).toContainEqual(expect.stringContaining("ENOSPC"));
      expect(f.read().messages.map((message) => message.id)).toContain(id);
      f.failSaves(() => false);
      const recovered = await recover(parent);
      await expect(recovered.call("answer", { name: "A" })).resolves.toStrictEqual({
        state: "idle",
        text: "READER FINISHED",
      });
      expect(f.runs).toHaveLength(3);
      expect(f.read().messages.map((message) => message.id)).not.toContain(id);
      await recovered.call("send", { to: "A", message: "NEW WAKE" });
      const resumed = await f.at(3);
      resumed.start();
      resumed.take();
      expect(resumed.input.first).toContain("NEW WAKE");
      expect(transcriptText(resumed).split("TAKEN REPORT")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a report whose run fails to start is held until the next wake", async () => {
    const { a, b } = await pair();
    a.end(answered("a done"));
    b.end(answered("B ANSWER"));
    const receiving = await f.at(2);
    receiving.exit("Failed: fixture did not start.");
    await vi.waitFor(() => {
      expect(
        f
          .read()
          .messages.filter(({ held }) => held === true)
          .map(({ text }) => text),
      ).toStrictEqual([expect.stringContaining("B ANSWER")]);
    });
    expect(transcriptText(receiving)).not.toContain("B ANSWER");
    expect(f.runs).toHaveLength(3);
  });

  test("a genuine question and report from the same sibling get an answer to the question", async () => {
    const { parent, a, b } = await pair();
    a.end(answered("a done"));
    b.end(answered("B FIRST"));
    const receiving = await f.at(2);
    receiving.start();
    await parent.call("send", { to: "B", message: "go" });
    const newB = await f.at(3);
    newB.start();
    await ask(newB, "A", "NEW QUESTION");
    receiving.take();
    receiving.end(answered("ANSWER TO B"));
    await vi.waitFor(() => {
      newB.take();
      expect(branchText(newB)).toContain("ANSWER TO B");
    });
    newB.end(answered("B done"));
    await parent.call("send", { to: "B", message: "resume B" });
    const resumed = await f.at(4);
    resumed.start();
    expect(branchText(resumed)).toContain("resume B");
    expect(branchReports(resumed)).toStrictEqual([
      `<sender kind="subagent" conversation="${a.input.agent.conversation}" name="A" outcome="answered"/>\nANSWER TO B`,
    ]);
  });

  test("a send writes the coordinator only once", async () => {
    const { parent } = await pair();
    const save = vi.fn<() => boolean>(() => false);
    f.failSaves(save);
    await expect(parent.call("send", { to: "B", message: "NEW QUESTION" })).resolves.toStrictEqual({
      sent: true,
    });
    expect(save).toHaveBeenCalledTimes(1);
  });

  test("a held report survives two closes and precedes the input that wakes its reader", async () => {
    const { parent, a, b } = await pair();
    b.end(answered("HELD REPORT"));
    await vi.waitFor(() => {
      expect(parent.reports.some(({ message }) => message.content.includes("HELD REPORT"))).toBe(
        true,
      );
    });
    await parent.call("stop", { name: "A" });
    await parent.emit("session_shutdown", { reason: "quit" });
    const first = await f.open("resume");
    await first.emit("session_shutdown", { reason: "quit" });
    const second = await f.open("resume");
    expect(transcriptText(a)).not.toContain("HELD REPORT");
    await second.call("send", { to: "A", message: "WAKE READER" });
    const reader = await f.at(2);
    reader.start();
    reader.take();
    expect(branchText(reader)).toMatch(/HELD REPORT.*WAKE READER/u);
    expect(transcriptText(reader).split("HELD REPORT")).toHaveLength(2);
  });

  test("a later sibling report waits behind the archived reader's held prefix", async () => {
    const { parent, a, b } = await pair();
    await parent.call("spawn", { name: "C", task: "c" });
    const c = await f.at(2);
    c.start();
    await ask(a, "C", "question for C");
    c.take();
    b.end(answered("OLDER REPORT"));
    await vi.waitFor(() => {
      expect(a.held.map(({ text }) => text)).toHaveLength(1);
    });
    await parent.call("stop", { name: "A" });
    await parent.call("stop", { name: "A", archive: true });
    c.end(answered("NEWER REPORT"));
    await vi.waitFor(() => {
      expect(f.read().agents.find(({ name }) => name === "C")?.run).toBeNull();
    });
    expect(branchReports(a)).toStrictEqual([]);
    expect(
      f
        .read()
        .messages.filter(({ to }) => to.conversation === a.input.agent.conversation)
        .map(({ held }) => held),
    ).toStrictEqual([true, true]);
    await parent.call("send", { to: "A", message: "WAKE" });
    const resumed = await f.at(3);
    resumed.start();
    resumed.take();
    expect(branchText(resumed)).toMatch(/OLDER REPORT.*NEWER REPORT.*WAKE/u);
  });

  test("a missing transcript warns on wake and the report reaches the restored reader", async () => {
    const { parent, a, b } = await pair();
    await parent.call("stop", { name: "A", archive: true });
    const { sessionFile } = a.input.agent;
    const original = readFileSync(sessionFile);
    rmSync(sessionFile);
    b.end(answered("SAVED FOR LATER"));
    await turn();
    expect(parent.notifications).toStrictEqual([]);
    await expect(
      parent.call("send", { to: "A", message: "FAILED WAKE", wait: true }),
    ).resolves.toStrictEqual({ error: TEXT.failed(TEXT.notStarted) });
    expect(parent.notifications).toStrictEqual([String(new Error(TEXT.transcriptMissing("A")))]);
    writeFileSync(sessionFile, original);
    await parent.call("send", { to: "A", message: "restored transcript" });
    const resumed = await f.at(2);
    resumed.start();
    resumed.take();
    expect(branchText(resumed)).toMatch(/SAVED FOR LATER.*restored transcript/u);
  });

  test.each([
    { state: "failed", text: "Failed: example failure." },
    { state: "stopped", text: TEXT.providerAborted, cause: "provider" },
  ] as const)(
    "a $state outcome is reported separately for each question taken",
    async (outcome) => {
      const p = await f.open();
      await p.call("spawn", { name: "A", task: "FIRST" });
      const a = await f.at(0);
      a.start();
      await p.call("send", { to: "A", message: "SECOND" });
      const ids = f.read().messages.map(({ id }) => `report:${id}`);
      expect(ids).toHaveLength(2);
      a.take();
      a.end(outcome);
      await vi.waitFor(() => {
        expect(
          p.reports.map(({ message }) => [message.details.id, message.content.split("\n").at(-1)]),
        ).toStrictEqual(ids.map((id) => [id, outcome.text]));
      });
    },
  );

  test("a cancelled plain steer waiter does not suppress the initial task's report", async () => {
    const p = await f.open();
    await p.call("spawn", { name: "A", task: "initial task" });
    const a = await f.at(0);
    a.start();
    const controller = new AbortController();
    const waiting = p.call(
      "send",
      { to: "A", message: "waited question", wait: true },
      controller.signal,
    );
    await vi.waitFor(() => {
      expect(a.held).toHaveLength(1);
    });
    controller.abort();
    await expect(waiting).resolves.toStrictEqual({ error: TEXT.endedWithoutAnswer("aborted") });
    a.take();
    a.end(answered("REPORT"));
    const first = a.input.agent.run?.first;
    expect.assert(first !== undefined);
    await vi.waitFor(() => {
      expect(p.reports.map(({ message }) => message.content)).toStrictEqual([
        expect.stringContaining("REPORT"),
      ]);
      expect(p.reports.map(({ message }) => message.details)).toStrictEqual([
        { id: `report:${first}` },
      ]);
    });
  });

  test("a cancelled schema waiter does not suppress the other question's report", async () => {
    const p = await f.open();
    const controller = new AbortController();
    const waiting = p.call(
      "spawn",
      { name: "A", task: "a", wait: true, schema: { type: "object" } },
      controller.signal,
    );
    const a = await f.at(0);
    a.start();
    controller.abort();
    await expect(waiting).resolves.toStrictEqual({ error: TEXT.endedWithoutAnswer("aborted") });
    await p.call("send", { to: "A", message: "other question" });
    a.take();
    a.end({ state: "answered", text: "REPORT", reply: { value: 9 } });
    await vi.waitFor(() => {
      expect(p.reports.map(({ message }) => message.content)).toStrictEqual([
        expect.stringContaining("REPORT"),
      ]);
    });
  });

  test.each([
    [{}, { text: "INLINE" }],
    [{ schema: { type: "object" } }, { result: { ok: true } }],
  ] as const)(
    "a live waiter gets its answer inline and one report for its other question (%j)",
    async (settings, answer) => {
      const parent = await f.open();
      const waiting = parent.call("spawn", {
        name: "A",
        task: "a",
        wait: true,
        ...settings,
      });
      const a = await f.at(0);
      a.start();
      await parent.call("send", { to: "A", message: "same sender" });
      a.take();
      a.end({ state: "answered", text: "INLINE", reply: { ok: true } });
      await expect(waiting).resolves.toStrictEqual(answer);
      await parent.settle(true);
      expect(parent.reports.map(({ message }) => message.content.split("\n").at(-1))).toStrictEqual(
        ["INLINE"],
      );
    },
  );

  test("the schema retry does not replace either sibling answer", async () => {
    const parent = await f.open();
    await parent.call("spawn", { name: "S", task: "s" });
    const s = await f.at(0);
    s.start();
    const waiting = parent.call("spawn", {
      name: "A",
      task: "a",
      wait: true,
      schema: { type: "object" },
    });
    const a = await f.at(1);
    expect(a.input.bootstrap.askReply).toBe(true);
    a.start();
    await ask(s, "A", "one");
    a.take();
    a.part(answered("The check passed"));
    await ask(s, "A", "two");
    a.take();
    a.end({ state: "answered", text: "second words", reply: { ok: true } });
    await expect(waiting).resolves.toStrictEqual({ result: { ok: true } });
    s.take();
    s.end(answered("S done"));
    await parent.call("send", { to: "S", message: "resume S" });
    const resumed = await f.at(2);
    resumed.start();
    expect(branchText(resumed)).toContain("resume S");
    expect(branchReports(resumed)).toStrictEqual([
      `<sender kind="subagent" conversation="${a.input.agent.conversation}" name="A" outcome="answered"/>\nThe check passed`,
      `<sender kind="subagent" conversation="${a.input.agent.conversation}" name="A" outcome="answered"/>\nsecond words`,
    ]);
  });
});
