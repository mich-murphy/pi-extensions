import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { vi } from "vitest";
import { childSessions } from "../../child-session.ts";
import { SAVED_STATE, TEXT } from "../../contract.ts";
import type { ChildSessions, RunOutcome } from "../../contract.ts";
import { stateFile } from "../../state.ts";
import { host, second, state, turn } from "../fixtures/coordinator-host.ts";
import { expectedReportText, inputMarker } from "../fixtures/delivery-oracle.ts";
import { storeFixture } from "../fixtures/run-store.ts";
import { transcriptChildren } from "../fixtures/transcript-child.ts";
import { differs } from "./run-observation.ts";
import { advance, answer } from "./section15-harness.ts";
import { recordEnding } from "./settlement-case.ts";

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(SAVED_STATE));
const interrupted = { state: "failed", text: TEXT.interrupted } as const;
const quit = { reason: "quit" };
const firstTask = "Q#1;";
const followUp = "Q#2;";
const otherTask = "Q#3;";

type Config = Parameters<typeof recoveryReclaimCase>[0];
const byId = (x: { id: string }, y: { id: string }) => x.id.localeCompare(y.id);

function recoveryDisk(parentFile: string, owner: string, config: Config) {
  const disk = storeFixture();
  const saved = stateFile(parentFile, owner);
  const observed = { claims: 0, releases: 0, readsA: 0, failed: 0, failedWhenRead: 0 };
  let recovery = false;
  let attempt = 0;
  let pathA: string;
  let pathB: string;
  function fail() {
    observed.failed += 1;
    observed.failedWhenRead = observed.readsA;
  }
  const sessions: ChildSessions = {
    ...childSessions,
    readRun(file, run, first) {
      if (recovery && file === pathA) {
        observed.readsA += 1;
      }
      if (recovery && attempt === 1 && file === pathB && config.fault === "later read") {
        fail();
        throw new Error("EIO synthetic later helper read");
      }
      return childSessions.readRun(file, run, first);
    },
  };
  const openStore: typeof disk.open = (...args) => {
    const store = disk.open(...args);
    return {
      ...store,
      claim() {
        store.claim();
        if (recovery) {
          attempt += 1;
          observed.claims += 1;
        }
      },
      release() {
        store.release();
        if (recovery) {
          observed.releases += 1;
        }
      },
    };
  };
  return {
    observed,
    openStore,
    sessions,
    read: () => decode(readFileSync(saved, "utf8")),
    begin(a: string, b: string) {
      pathA = a;
      pathB = b;
      recovery = true;
      disk.failSaves(() => {
        const shouldFail = attempt === 1 && config.fault === "save" && observed.failed === 0;
        if (shouldFail) {
          fail();
        }
        return shouldFail;
      });
    },
    commitFresh() {
      const other = disk.open(saved, owner, () => undefined);
      other.claim();
      try {
        const current = other.get();
        other.commit({
          ...current,
          agents: current.agents.map((agent) =>
            agent.name === "A" ? { ...agent, model: second } : agent,
          ),
        });
      } finally {
        other.release();
      }
    },
  };
}

function changeTranscript(
  config: Config,
  old: ReturnType<typeof transcriptChildren>,
  end: RunOutcome,
) {
  const [a, b] = old.runs;
  assert(a !== undefined && b !== undefined);
  const file = a.input.agent.sessionFile;
  switch (config.change) {
    case "move": {
      rmSync(file);
      break;
    }
    case "replace": {
      writeFileSync(file, readFileSync(b.input.agent.sessionFile));
      break;
    }
    case "append": {
      recordEnding(a, end);
      break;
    }
    case "intact": {
      break;
    }
  }
}

function expectedReports(
  pending: ReturnType<ReturnType<typeof recoveryDisk>["read"]>,
  earlier: RunOutcome,
  later: RunOutcome,
) {
  const [a, b] = pending.agents;
  assert(a !== undefined && b !== undefined);
  const outcomes = new Map([
    [firstTask, earlier],
    [followUp, later],
    [otherTask, interrupted],
  ]);
  return [a, b].flatMap((agent) =>
    pending.messages
      .filter(({ to }) => to.conversation === agent.conversation)
      .map(({ id, text }) => {
        const outcome = outcomes.get(inputMarker(text) ?? "");
        assert(outcome !== undefined);
        return {
          name: agent.name,
          id: `report:${id}`,
          text: expectedReportText(agent.conversation, agent.name, outcome),
        };
      }),
  );
}

async function prime(
  parent: Awaited<ReturnType<typeof host>>,
  children: ReturnType<typeof transcriptChildren>,
  config: Config,
) {
  await parent.call("spawn", { name: "A", task: firstTask });
  await parent.call("spawn", { name: "B", task: otherTask });
  await turn();
  const [a, b] = children.runs;
  assert(a !== undefined && b !== undefined);
  const earlier = answer(`earlier ${config.label}`);
  const final = answer(`later ${config.label}`);
  a.start();
  a.part(earlier);
  await parent.call("send", { to: "A", message: followUp });
  a.take();
  if (config.ended) {
    recordEnding(a, final);
  }
  return { earlier, final };
}

async function retryRecovery(
  config: Config,
  disk: ReturnType<typeof recoveryDisk>,
  parent: Awaited<ReturnType<typeof host>>,
  children: ReturnType<typeof transcriptChildren>,
  { earlier, final }: Awaited<ReturnType<typeof prime>>,
) {
  const [a, b] = children.runs;
  assert(a !== undefined && b !== undefined);
  const pending = disk.read();
  disk.begin(a.input.agent.sessionFile, b.input.agent.sessionFile);
  await parent.emit("session_start", { reason: "resume" });
  const failedAttempt = [
    disk.observed.claims,
    disk.observed.releases,
    disk.observed.failedWhenRead,
  ];
  const before = [disk.read(), parent.reports.length];
  changeTranscript(config, children, final);
  disk.commitFresh();
  await advance(2010);
  const saved = disk.read();
  const hasTranscript = config.change !== "move" && config.change !== "replace";
  const hasFinal = hasTranscript && (config.ended || config.change === "append");
  const last = hasFinal ? final : interrupted;
  const observedReports = parent.reports.map(({ message }) => ({
    id: message.details.id,
    text: message.content,
  }));
  const expected = expectedReports(pending, hasTranscript ? earlier : interrupted, last);
  return [
    ...differs("failed attempt claimed, read A, and released", failedAttempt, [1, 1, 1]),
    ...differs("no publication before recovery save", before, [pending, 0]),
    ...differs("same runtime claimed again", disk.observed.claims, 2),
    ...differs("recovery reads A afresh, even if ended", disk.observed.readsA, 2),
    ...differs(
      "recovered reports, exact stable IDs and bodies",
      observedReports.toSorted(byId),
      expected.map(({ id, text }) => ({ id, text })).toSorted(byId),
    ),
    ...differs(
      "recovery publishes in saved helper order",
      observedReports.map(({ id }) => expected.find((report) => report.id === id)?.name),
      expected.map(({ name }) => name),
    ),
    ...differs("recovered latest outcome", saved.agents[0]?.latestOutcome, last),
    ...differs("retry used freshly claimed state", saved.agents[0]?.model, second),
    ...differs(
      "both recovery reservations ended",
      saved.agents.map(({ run }) => run),
      [null, null],
    ),
  ];
}

export async function recoveryReclaimCase(config: {
  fault: "save" | "later read";
  change: "move" | "replace" | "intact" | "append";
  ended: boolean;
  label: number;
}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "subagents-reclaim-"));
  const s = { ...state("reclaim"), file: join(dir, "parent.jsonl") };
  const children = transcriptChildren();
  const disk = recoveryDisk(s.file, s.owner, config);
  const ports = { start: children.start, sessions: disk.sessions, openStore: disk.openStore };
  try {
    const original = await host(s, ports);
    await original.emit("session_start", { reason: "startup" });
    const outcomes = await prime(original, children, config);
    await original.emit("session_shutdown", quit);
    const reopened = await host(s, ports);
    try {
      return await retryRecovery(config, disk, reopened, children, outcomes);
    } finally {
      await reopened.emit("session_shutdown", quit);
    }
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
}
