import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TEXT } from "../contract.ts";
import { turn } from "./fixtures/coordinator-host.ts";
import { fixture } from "./fixtures/run-store.ts";

let f: ReturnType<typeof fixture>;
const task = { name: "A", task: "a" };

describe("cancelled spawns and a person’s Stop", () => {
  beforeEach(() => {
    f = fixture();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await f.close();
  });

  test("a spawn cancelled before it is saved creates nothing", async () => {
    const p = await f.open();
    const controller = new AbortController();
    const call = p.call("spawn", task, controller.signal);
    controller.abort();
    await expect(call).rejects.toThrow("aborted");
    await turn();
    expect(f.runs).toHaveLength(0);
    await expect(p.call("list", {})).resolves.toMatchObject({ agents: [] });
  });

  test("a person’s Stop after two taken questions gives their sender one report", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    await p.call("send", { to: "A", message: "second" });
    child.take();
    expect(child.taken[0]).toHaveLength(2);
    vi.spyOn(await import("../view.ts"), "showSubagents").mockImplementationOnce(
      async (_ui, controls) => controls.stopFromView(child.input.agent.conversation, false),
    );
    await p.command();
    await vi.waitFor(() => {
      expect(p.reports).not.toHaveLength(0);
    });
    await p.settle(false);
    expect(p.reports.map(({ message }) => message.content.split("\n").at(-1))).toStrictEqual([
      TEXT.userStopped,
    ]);
    expect(f.read().messages).toStrictEqual([]);
  });
});
