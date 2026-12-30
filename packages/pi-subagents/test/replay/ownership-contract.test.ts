import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { TEXT } from "../../contract.ts";
import { answered, turn } from "../fixtures/coordinator-host.ts";
import { fixture } from "../fixtures/run-store.ts";

const task = { name: "A", task: "Q#1;", wait: true };
const followUp = { to: "A", message: "Q#2;" };

describe("lock identity during settlement", () => {
  test("an external state edit is overwritten by the live run's decision", async () => {
    const f = fixture();
    try {
      const parent = await f.open();
      const waiting = parent.call("spawn", task);
      const child = await f.at(0);
      child.start();
      const before = f.read();
      const outside = `${f.saved}.outside`;
      writeFileSync(outside, JSON.stringify({ ...before, agents: [], messages: [] }));
      renameSync(outside, f.saved);
      const outcome = answered("live decision");
      child.end(outcome);
      await expect(waiting).resolves.toStrictEqual({ text: outcome.text });
      expect(f.read()).toStrictEqual({
        ...before,
        agents: before.agents.map((agent) => ({ ...agent, run: null, latestOutcome: outcome })),
        messages: [],
      });
    } finally {
      await f.close();
    }
  });

  test("a lock replacement prevents saves and cannot be reclaimed by the same runtime", async () => {
    const f = fixture();
    try {
      const parent = await f.open();
      const waiting = parent.call("spawn", task);
      const child = await f.at(0);
      child.start();
      const lock = `${f.saved}.lock`;
      renameSync(lock, `${lock}.old`);
      mkdirSync(lock);
      const before = readFileSync(f.saved, "utf8");
      await expect(parent.call("send", followUp)).rejects.toThrow(TEXT.takenOver);
      await expect(waiting).resolves.toStrictEqual({ error: TEXT.endedWithoutAnswer("aborted") });
      await turn();
      expect(child.live()).toBe(false);
      expect(readFileSync(f.saved, "utf8")).toBe(before);
      rmdirSync(lock);
      await expect(parent.call("list", {})).rejects.toThrow(TEXT.takenOver);
      expect(readFileSync(f.saved, "utf8")).toBe(before);
    } finally {
      await f.close();
    }
  });
});
