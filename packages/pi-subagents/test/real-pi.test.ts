import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CHILD_RPC, RUN_ENTRY, RUN_RECORD, TEXT } from "../contract.ts";
import {
  action,
  childFiles,
  inbox,
  prepare,
  realParent,
  transcript,
} from "./fixtures/real-parent.ts";

const parents: Array<ReturnType<typeof realParent>> = [];
const timeout = 32_000;
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const schema = { type: "object", properties: { value: { type: "number" } } };
let root: string;
let agent: string;
let probe: ReturnType<typeof prepare>;

function start(session?: string, extra?: ReadonlyArray<string>) {
  const p = realParent(root, agent, session, extra);
  parents.push(p);
  return p;
}

type Parent = ReturnType<typeof start>;
const verifyScript = async (p: Parent, code: string) => {
  const message = await p.script(code);
  expect(message.isError).not.toBe(true);
};
const spawn = async (p: Parent, name: string, task: string, tools: ReadonlyArray<string> = []) => {
  await verifyScript(p, `return await ${action("spawn", { name, task, tools })}`);
};
const send = async (p: Parent, to: string, message: string) => {
  await verifyScript(p, `return await ${action("send", { to, message })}`);
};
const stop = async (p: Parent, name: string, archive = false) => {
  await verifyScript(p, `return await ${action("stop", { name, archive })}`);
};
const textBlocks = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ text: Schema.String })));
const reports = (file: string, text: string) =>
  transcript(file).filter((row) => {
    const userContent = row.message?.role === "user" ? row.message.content : undefined;
    const raw = row.type === "custom_message" ? row.content : userContent;
    const decoded = textBlocks(raw);
    let content = typeof raw === "string" ? raw : "";
    if (decoded._tag === "Some") {
      content = decoded.value.map((part) => part.text).join("");
    }
    return (
      /^<sender kind="subagent" [^>]* outcome="[^>]+"\/>\n/u.test(content) && content.includes(text)
    );
  });
const startedRecord = Schema.is(RUN_RECORD);
const runStarts = (file: string) =>
  transcript(file).filter(
    ({ customType, data }) =>
      customType === RUN_ENTRY && startedRecord(data) && data.state === "started",
  );
async function fileFor(file: string, phrase: string) {
  return vi.waitFor(
    () => {
      const hit = childFiles(file).find((childFile) =>
        inbox(childFile).some((line) => line.includes(phrase)),
      );
      expect.assert(hit !== undefined);
      return hit;
    },
    { timeout: 12_000 },
  );
}
const seen = async (file: string, text: string, copies = 1) => {
  await vi.waitFor(
    () => {
      expect(reports(file, text)).toHaveLength(copies);
    },
    {
      timeout: 12_000,
    },
  );
};
const gone = async (pids: ReadonlyArray<number>) => {
  await vi.waitFor(
    () => {
      for (const pid of pids) {
        expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
      }
    },
    { timeout: 3000 },
  );
};

const statusOf = (p: Parent, text: string) =>
  p.rows.findLast(
    (row) => row.statusKey === "pi-subagents" && row.statusText?.includes(text) === true,
  );

async function finish(p: Parent) {
  await expect(p.quit()).resolves.toStrictEqual({ code: 0, signal: null });
  await gone([...new Set(probe.activity().map(({ pid }) => pid))]);
}

function loseLock(main: string) {
  const folder = dirname(main);
  const locks = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
    name.endsWith(".lock"),
  );
  expect(locks).toHaveLength(1);
  for (const name of locks) {
    rmSync(join(folder, name), { recursive: true });
  }
}

describe("real Pi coordination", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "subagents-real-parent-"));
    agent = join(root, "agent");
    mkdirSync(agent);
    probe = prepare(root, agent);
  });
  afterEach(async () => {
    await Promise.all(parents.splice(0).map(async (p) => p.quit()));
    rmSync(root, { recursive: true, force: true });
  });

  test(
    "a sibling gets its own answer once; main only gets the later answer to its own question",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "B initial");
      await seen(main, "answered: B initial");
      await spawn(p, "A", "ASK B sibling-question", ["codemode"]);
      const a = await fileFor(main, "ASK B sibling-question");
      const b = await fileFor(main, "B initial");
      await seen(a, "answered: sibling-question");
      await send(p, "B", "main-question");
      await seen(main, "answered: main-question");
      await finish(p);
      expect(reports(a, "answered: sibling-question")).toHaveLength(1);
      expect(reports(a, "answered: main-question")).toHaveLength(0);
      expect(reports(main, "answered: sibling-question")).toHaveLength(0);
      expect(inbox(b).filter((line) => line.includes("sibling-question"))).toHaveLength(1);
      expect(inbox(b).filter((line) => line.includes("main-question"))).toHaveLength(1);
    },
    timeout,
  );

  test(
    "main and a sibling can ask B in the same run and each gets the one report it is owed",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "GATE mixed", ["gate"]);
      await probe.reached("mixed-started");
      await spawn(p, "A", "ASK B sibling-overlap", ["codemode"]);
      const a = await fileFor(main, "ASK B sibling-overlap");
      const b = await fileFor(main, "GATE mixed");
      await seen(main, "finished step:");
      const waiting = p.script(
        `const answer = ${action("send", { to: "B", message: "main-overlap", wait: true })}; await tools.gate({ name: "wait-overlap" }); return await answer;`,
      );
      await probe.reached("wait-overlap-started");
      probe.mark("mixed-release");
      probe.mark("wait-overlap-release");
      const result = await waiting;
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain("answered: main-overlap");
      await seen(a, "answered: main-overlap");
      await seen(main, "answered: main-overlap");
      await finish(p);
      const owed = reports(main, "answered: main-overlap");
      expect(owed).toHaveLength(1);
      expect(JSON.stringify(owed)).toContain(String.raw`name=\"B\"`);
      expect(reports(a, "answered: main-overlap")).toHaveLength(1);
      expect(inbox(b).filter((line) => /(?:sibling|main)-overlap/u.test(line))).toHaveLength(2);
    },
    timeout,
  );

  test(
    "archiving B withdraws the unread sibling question without reporting it",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "GATE archive", ["gate"]);
      await probe.reached("archive-started");
      await spawn(p, "A", "ASK B withdrawn-question", ["codemode"]);
      const a = await fileFor(main, "ASK B withdrawn-question");
      const b = await fileFor(main, "GATE archive");
      await seen(main, "finished step:");
      await stop(p, "B", true);
      await send(p, "B", "after-archive");
      await seen(main, "answered: after-archive");
      await finish(p);
      expect(inbox(b).filter((line) => line.includes("withdrawn-question"))).toHaveLength(0);
      expect(reports(a, 'name="B"')).toHaveLength(0);
    },
    timeout,
  );

  test(
    "a sibling whose waiting script timed out still gets the other report it is owed",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "GATE shared", ["gate"]);
      await probe.reached("shared-started");
      const first = action("send", { to: "B", message: "first-question" });
      const second = action("send", { to: "B", message: "second-question", wait: true });
      const code = `// @options: {"timeout_ms": 2000}\nawait ${first}; return await ${second};`;
      await spawn(p, "A", `RUN ${code}`, ["codemode", "gate"]);
      const a = await fileFor(main, "RUN // @options");
      await probe.reached("after-timeout-started");
      probe.mark("shared-release");
      await seen(main, "answered: second-question");
      probe.mark("after-timeout-release");
      await seen(a, "answered: second-question");
      await finish(p);
      expect(reports(a, 'name="B"')).toHaveLength(1);
    },
    timeout,
  );

  test(
    "a report whose turn Pi holds back while another extension settles arrives once",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "GATE deferred", ["gate"]);
      await probe.reached("deferred-started");
      await p.prompt("MAIN BUSY");
      await probe.reached("main-busy");
      probe.mark("hold-settled");
      probe.mark("main-release");
      await probe.reached("settled-started");
      const before = p.rows.length;
      probe.mark("deferred-release");
      await p.until(() =>
        p.rows.slice(before).find(({ statusText }) => statusText?.includes("0 running") === true),
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      expect(reports(main, "released deferred")).toHaveLength(0);
      probe.mark("settled-release");
      await seen(main, "released deferred");
      await finish(p);
      expect(reports(main, "released deferred")).toHaveLength(1);
    },
    timeout,
  );

  test(
    "a second report wakes main while another extension settles the first report's turn",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "A", "GATE one", ["gate"]);
      await probe.reached("one-started");
      await spawn(p, "B", "GATE two", ["gate"]);
      await probe.reached("two-started");
      await p.until(() => p.rows.filter(({ type }) => type === "agent_settled").at(1));
      probe.mark("hold-settled");
      probe.mark("one-release");
      await probe.reached("settled-started");
      expect(reports(main, "released one")).toHaveLength(1);
      const before = p.rows.length;
      probe.mark("two-release");
      await p.until(() =>
        p.rows.slice(before).find(({ statusText }) => statusText?.includes("0 running") === true),
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      probe.mark("settled-release");
      await seen(main, "released two");
      await vi.waitFor(() => {
        const requests = probe
          .activity()
          .filter(({ child }) => !child)
          .filter(({ batch }) => batch?.some((text) => text.includes("released two")) === true);
        expect(requests).toHaveLength(1);
      });
      await finish(p);
      expect(reports(main, "released two")).toHaveLength(1);
    },
    timeout,
  );

  test.each([
    ["kept", () => undefined],
    ["lost", loseLock],
  ] as const)(
    "a reload while Pi holds back a report's turn does not deliver the report twice (lock %s)",
    async (_lock, change) => {
      const p = start();
      const main = await p.sessionFile();
      await p.prompt("/arm-reload");
      await spawn(p, "B", "GATE reloading", ["gate"]);
      await probe.reached("reloading-started");
      await p.prompt("MAIN BUSY");
      await probe.reached("main-busy");
      probe.mark("hold-settled");
      probe.mark("main-release");
      await probe.reached("settled-started");
      const before = p.rows.length;
      probe.mark("reloading-release");
      await p.until(() =>
        p.rows.slice(before).find(({ statusText }) => statusText?.includes("0 running") === true),
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      change(main);
      probe.mark("reload-now");
      await probe.reached("reloaded");
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      expect(reports(main, "released reloading")).toHaveLength(0);
      probe.mark("settled-release");
      await seen(main, "released reloading");
      await new Promise((resolve) => {
        setTimeout(resolve, 1500);
      });
      await finish(p);
      expect(reports(main, "released reloading")).toHaveLength(1);
    },
    timeout,
  );

  test(
    "a report main's transcript could not save asks for one turn and goes in with the next",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "GATE unsaved", ["gate"]);
      await probe.reached("unsaved-started");
      await p.until(() => p.rows.find(({ type }) => type === "agent_settled"));
      const failures = () => p.rows.filter(({ type }) => type === "extension_error").length;
      chmodSync(main, 0o444);
      probe.mark("unsaved-release");
      await vi.waitFor(
        () => {
          expect(failures()).toBeGreaterThan(0);
        },
        { timeout: 12_000 },
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 2500);
      });
      expect(failures()).toBe(1);
      chmodSync(main, 0o644);
      await p.prompt("NEXT PROMPT");
      await seen(main, "released unsaved");
      await vi.waitFor(() => {
        const requests = probe
          .activity()
          .filter(({ child }) => !child)
          .filter(({ batch }) => batch?.some((text) => text.includes("released unsaved")) === true);
        expect(requests).toHaveLength(1);
      });
      await finish(p);
      expect(reports(main, "released unsaved")).toHaveLength(1);
    },
    timeout,
  );

  test(
    "a saved sibling answer survives a parent crash before delivery",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "B initial", ["gate"]);
      await seen(main, "answered: B initial");
      await spawn(p, "A", "ASK B GATE crash-answer", ["codemode"]);
      const a = await fileFor(main, "ASK B GATE crash-answer");
      await seen(main, "finished step:");
      probe.mark("crash-answer-release");
      await probe.reached("crash-input");
      expect(reports(a, "released crash-answer")).toHaveLength(0);
      await expect(p.crash()).resolves.toMatchObject({ signal: "SIGKILL" });
      probe.mark("crash-release");
      await gone(probe.activity().map(({ pid }) => pid));
      const starts = runStarts(a).length;
      const resumed = start(main);
      await resumed.until(() => statusOf(resumed, "0 running"));
      expect(runStarts(a)).toHaveLength(starts);
      expect(reports(a, "released crash-answer")).toHaveLength(0);
      await send(resumed, "A", "wake after crash");
      await seen(a, "released crash-answer");
      expect(
        inbox(a).filter((line) => /released crash-answer|wake after crash/u.test(line)),
      ).toStrictEqual([
        expect.stringContaining("released crash-answer"),
        expect.stringContaining("wake after crash"),
      ]);
      await finish(resumed);
      expect(reports(a, "released crash-answer")).toHaveLength(1);
      expect(reports(main, "released crash-answer")).toHaveLength(0);
    },
    timeout,
  );

  test(
    "ordinary stop holds an unread sibling question until new input and takes it first",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "GATE stop", ["gate"]);
      await probe.reached("stop-started");
      const b = await fileFor(main, "GATE stop");
      await spawn(p, "A", "ASK B held-question", ["codemode"]);
      const a = await fileFor(main, "ASK B held-question");
      await seen(main, "finished step:");
      await stop(p, "B");
      const current = await p.script(`return await ${action("answer", { name: "B" })}`);
      expect(JSON.stringify(current.content)).toContain("stopped");
      expect(inbox(b).filter((line) => line.includes("held-question"))).toHaveLength(0);
      expect(reports(a, 'name="B"')).toHaveLength(0);
      await send(p, "B", "fresh-question");
      await seen(main, "answered: fresh-question");
      await seen(a, "answered: fresh-question");
      await finish(p);
      const queued = inbox(b).filter((line) => /(?:held|fresh)-question/u.test(line));
      expect(queued).toStrictEqual([
        expect.stringContaining("held-question"),
        expect.stringContaining("fresh-question"),
      ]);
      expect(reports(a, 'name="B"')).toHaveLength(1);
      expect(runStarts(b)).toHaveLength(2);
    },
    timeout,
  );

  test.each([{ wait: true }, { once: true }])(
    "an immediate reply sees the transformed first task and queued inputs together (%j)",
    async (mode) => {
      const p = start();
      const main = await p.sessionFile();
      const startTask = action("spawn", {
        name: "A",
        task: "REPLY BATCH",
        schema,
        tools: [],
        ...mode,
      });
      const stopTask = action("stop", { name: "A" });
      const held = action("send", { to: "A", message: "BATCH HELD" });
      const fresh = action("send", { to: "A", message: "BATCH FRESH" });
      const script = p.script(
        `const answer = ${startTask}; await tools.gate({ name: "stop-batch" }); await ${held}; await ${stopTask}; await ${fresh}; return await answer;`,
      );
      await probe.reached("batch-held");
      probe.mark("stop-batch-release");
      await probe.reached("batch-eof");
      probe.mark("batch-release");
      const result = await script;
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain("73");
      const b = await fileFor(main, "REPLY BATCH transformed");
      await finish(p);
      const first = probe.activity().find(({ child }) => child);
      expect(first?.batch?.map((text) => text.split("\n").at(-1))).toStrictEqual([
        "REPLY BATCH transformed",
        "BATCH HELD",
        "BATCH FRESH",
      ]);
      expect(inbox(b).filter((line) => line.includes("BATCH"))).toHaveLength(3);
    },
    timeout,
  );

  test(
    "a steer after reply gets its own next run and report",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      const request = action("spawn", {
        name: "B",
        task: "REPLY GATE",
        schema,
        wait: true,
        tools: ["gate"],
      });
      const script = p.script(
        `const done = ${request}; await tools.gate({ name: "reply-send" }); await ${action("send", { to: "B", message: "late-question" })}; await tools.gate({ name: "reply-sent" }); return await done;`,
      );
      await probe.reached("reply-started");
      probe.mark("reply-send-release");
      await probe.reached("reply-sent-started");
      probe.mark("reply-release");
      probe.mark("reply-sent-release");
      const result = await script;
      expect(JSON.stringify(result.content)).toContain("7");
      await seen(main, "answered: late-question");
      await finish(p);
      const b = await fileFor(main, "REPLY GATE");
      expect(inbox(b).filter((line) => line.includes("late-question"))).toHaveLength(1);
    },
    timeout,
  );

  test(
    "an RPC abort without clear_queue records a waiting report once",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "GATE before-abort", ["gate"]);
      await probe.reached("before-abort-started");
      await p.prompt("MAIN BUSY");
      await probe.reached("main-busy");
      probe.mark("before-abort-release");
      await p.until(() => statusOf(p, "0 running"));
      await p.rpc("abort");
      await seen(main, "released before-abort");
      await p.script("return 123;");
      await finish(p);
      expect(reports(main, "released before-abort")).toHaveLength(1);
    },
    timeout,
  );

  test(
    "a slow admission saved during EOF is not taken a second time",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "GATE admission", ["gate"]);
      await probe.reached("admission-started");
      await send(p, "B", "DELAYED");
      probe.mark("admission-release");
      await probe.reached("delayed-started");
      const stopping = stop(p, "B");
      await probe.reached("child-eof");
      probe.mark("delayed-release");
      await stopping;
      const b = await fileFor(main, "GATE admission");
      expect(inbox(b).filter((line) => line.includes("DELAYED"))).toHaveLength(1);
      await send(p, "B", "new-after-delay");
      await seen(main, "answered: new-after-delay");
      await finish(p);
      expect(inbox(b).filter((line) => line.includes("DELAYED"))).toHaveLength(1);
    },
    timeout,
  );

  test(
    "refuses a model only the parent offers",
    async () => {
      const p = start(undefined, [path("./fixtures/parent-model.ts")]);
      await spawn(p, "B", "GATE model", ["gate"]);
      await probe.reached("model-started");
      const result = await p.script(
        `return await ${action("update", { name: "B", model: { provider: "parent-only", model: "missing", thinking: "off" } })}`,
      );
      expect(result.isError).toBe(true);
      probe.mark("model-release");
      await finish(p);
    },
    timeout,
  );

  test(
    "refuses a second parent on the same session",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "GATE locked", ["gate"]);
      await probe.reached("locked-started");
      const q = start(main);
      const result = await q.script(
        `return await ${action("send", { to: "B", message: "refused" })}`,
      );
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(TEXT.heldElsewhere);
      await q.quit();
      probe.mark("locked-release");
      await finish(p);
    },
    timeout,
  );

  test(
    "uses a separate status key with the legacy extension loaded",
    async () => {
      const p = start(undefined, [
        path("../../../node_modules/@gotgenes/pi-subagents/src/index.ts"),
      ]);
      const main = await p.sessionFile();
      await spawn(p, "B", "coexistence");
      await seen(main, "answered: coexistence");
      expect(p.rows.map(({ statusKey }) => statusKey)).toContain("pi-subagents");
      await finish(p);
    },
    timeout,
  );

  test(
    "provider failure text goes to the asking sibling",
    async () => {
      const p = start();
      const main = await p.sessionFile();
      await spawn(p, "B", "B initial");
      await seen(main, "answered: B initial");
      await spawn(p, "A", "ASK B PROVIDER ERROR", ["codemode"]);
      const a = await fileFor(main, "ASK B PROVIDER ERROR");
      await seen(a, "synthetic provider diagnostic");
      await finish(p);
      expect(reports(main, "synthetic provider diagnostic")).toHaveLength(0);
    },
    timeout,
  );

  test(
    "a retry cancelled while manual compaction is active settles after compaction",
    async () => {
      const conversation = "compaction-fixture";
      const file = join(root, "compaction.jsonl");
      writeFileSync(
        file,
        `${JSON.stringify({
          type: "session",
          version: 3,
          id: conversation,
          timestamp: new Date(0).toISOString(),
          cwd: root,
        })}\n`,
      );
      const p = realParent(root, agent, file, [], {
        version: 1,
        parentSession: "root",
        conversation,
        run: "compaction-run",
        askReply: false,
        allowedCallableTools: [],
      });
      parents.push(p);
      await p.prompt(`/${CHILD_RPC.batchCommand} {"id":"compact","value":[]}`);
      const ended = () => p.rows.filter(({ statusKey }) => statusKey === CHILD_RPC.ended);
      for (const turn of [1, 2, 3]) {
        await p.prompt(`COMPACTION SEED ${turn} ${"words ".repeat(600)}`);
        await p.until(() => p.rows.filter(({ type }) => type === "agent_settled")[turn - 1]);
      }
      expect(ended()).toHaveLength(0);
      const result = p.rpc("compact", { customInstructions: "HOLD SUMMARY" });
      await probe.reached("compaction-started");
      await p.prompt("/cancel-fixture-retry");
      expect(ended()).toHaveLength(0);
      probe.mark("compaction-release");
      await result;
      await p.until(() => ended()[0]);
      expect(ended()).toHaveLength(1);
      await finish(p);
    },
    timeout,
  );

  test(
    "stops a stubborn Pi and both commands it started",
    async () => {
      const p = start();
      await spawn(p, "B", "STUBBORN", ["stubborn"]);
      await probe.reached("stubborn-pids");
      const pids = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Int)))(
        readFileSync(join(root, "stubborn-pids"), "utf8"),
      );
      expect(pids).toHaveLength(3);
      await stop(p, "B");
      await gone(pids);
      await finish(p);
    },
    timeout,
  );
});
