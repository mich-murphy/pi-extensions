import { describe, expect, test, vi } from "vitest";
import { dialogs, showReport } from "../../onboarding/menu/dialogs.ts";
import { review } from "../../onboarding/menu/forms.ts";
import { extensionHost, sandbox, terminalMenu } from "./support.js";
import { answer } from "./terminal-menu.ts";

const offline = {
  description: "Verified offline gateway",
  backend: { acquire: vi.fn<() => Promise<string>>() },
};

function offered(select: ReturnType<typeof vi.fn<Parameters<typeof dialogs>[0]["select"]>>) {
  return dialogs({ select, input: async () => undefined });
}

describe("Peers uses Pi's native dialogs", () => {
  test.each(["forged response", "Apply ", undefined])(
    "ignores a non-offered approval: %s",
    async (response) => {
      const select = vi.fn<Parameters<typeof dialogs>[0]["select"]>().mockResolvedValue(response);
      await expect(review(offered(select), "Apply", ["No work yet"])).resolves.toBe(false);
      expect(select).toHaveBeenCalledExactlyOnceWith(
        "Review Apply\nNo work yet",
        ["Back", "Apply"],
        { blockedKind: "permission" },
      );
    },
  );

  test.each(["select", "input"] as const)(
    "an aborted %s ignores a late answer and does not reopen",
    async (kind) => {
      const abort = new AbortController();
      const late = Promise.withResolvers<string>();
      const select = vi.fn<Parameters<typeof dialogs>[0]["select"]>().mockReturnValue(late.promise);
      const input = vi.fn<Parameters<typeof dialogs>[0]["input"]>().mockReturnValue(late.promise);
      const ui = dialogs({ select, input }, abort.signal);
      const prompt = {
        select: async () => ui.select("Action", ["Approve"]),
        input: async () => ui.input("Host"),
      };
      const pending = prompt[kind]();
      abort.abort();
      late.resolve("Approve");
      await expect(pending).resolves.toBeUndefined();
      await expect(ui.select("Again", ["Approve"])).resolves.toBeUndefined();
      await expect(ui.input("Again")).resolves.toBeUndefined();
      expect([...select.mock.calls, ...input.mock.calls]).toHaveLength(1);
      expect([...select.mock.calls, ...input.mock.calls][0]?.at(-1)).toStrictEqual({
        signal: abort.signal,
      });
    },
  );

  test("review pages default to Back and escape terminal controls", async () => {
    const pages = terminalMenu(undefined, { showPages: true });
    const lines = [
      ...Array.from({ length: 23 }, (_, n) => `Effect ${n + 1}`),
      "read \u001b[31m \u202e \u200f",
    ];
    const pending = review(dialogs(pages.context.ui), "Apply", lines);
    const first = await pages.screen(0);
    expect(first).toMatchObject({
      title: expect.stringContaining("Effect 6") as unknown,
      choices: ["Back", "Next page"],
    });
    first.answer("Next page");
    const second = await pages.screen(1);
    expect(second.title).toContain("Effect 12");
    second.answer("Next page");
    const third = await answer(pages, 2, "Next page");
    expect(third.title).toContain("Effect 18");
    const last = await pages.screen(3);
    expect(last).toMatchObject({ choices: ["Back", "Apply"], permission: true });
    expect(last.title).toContain(String.raw`read \u001b[31m \u202e \u200f`);
    last.answer("Back");
    await expect(pending).resolves.toBe(false);
  });

  test("a paginated read-only report offers no approval", async () => {
    const pages = terminalMenu(undefined, { showPages: true });
    const pending = showReport(
      dialogs(pages.context.ui),
      "Doctor",
      Array.from({ length: 12 }, (_, n) => `Check ${n + 1}`),
    );
    const first = await pages.screen(0);
    expect(first).toMatchObject({ choices: ["Back", "Next page"], permission: false });
    first.answer("Next page");
    const last = await pages.screen(1);
    expect(last).toMatchObject({
      title: expect.stringContaining("Check 12") as unknown,
      choices: ["Back"],
    });
    last.answer(undefined);
    await pending;
  });

  test("a long unbroken report value fits across native pages", async () => {
    const menu = terminalMenu(undefined, { showPages: true });
    const body = "x".repeat(1200);
    const pending = showReport(dialogs(menu.context.ui), "Status", [body]);
    const first = await answer(menu, 0, "Next page");
    const second = await answer(menu, 1, "Next page");
    const third = await answer(menu, 2, "Next page");
    const last = await answer(menu, 3, "Back");
    await pending;
    const parts = [first, second, third, last].map(({ title }) => title.split("\n").slice(1));
    expect(parts.map((lines) => lines.length)).toStrictEqual([6, 6, 6, 1]);
    expect(parts.flat().join("")).toBe(body);
  });

  test("root offers read-only Status, Doctor and Reset with no targets", async () => {
    const box = await sandbox();
    const host = extensionHost(box, { setup: offline });
    const pending = host.command("");
    await answer(host.menu, 0, "Status: Not set up");
    const status = await host.menu.screen(1);
    expect(status.title).toContain("not enabled");
    status.answer("Back");
    await answer(host.menu, 2, "Doctor");
    const doctor = await host.menu.screen(3);
    expect(doctor.title).toMatch(/^Doctor/u);
    doctor.answer("Back");
    await answer(host.menu, 4, "Reset: Nothing to reset");
    const reset = await host.menu.screen(5);
    expect(reset.title).toContain("Nothing to reset: peers is not set up.");
    reset.answer("Back");
    await answer(host.menu, 6, undefined);
    await pending;
    expect(host.consents.items).toStrictEqual([]);
    expect(host.reports.items).toStrictEqual([]);
  });

  test("returning to Setup from Peers preserves the draft, but Escape discards an input", async () => {
    const box = await sandbox();
    const host = extensionHost(box, { setup: offline });
    const pending = host.command("");
    await answer(host.menu, 0, "Setup: Set up");
    await answer(host.menu, 1, "Scope: local");
    const editing = await host.menu.screen(2);
    expect(editing.title).toContain("Scope: local (blank keeps current)");
    editing.answer("demo");
    await answer(host.menu, 3, "Scope: demo");
    await answer(host.menu, 4, undefined);
    await answer(host.menu, 5, undefined);
    await answer(host.menu, 6, "Setup: Set up");
    const again = await host.menu.screen(7);
    expect(again).toMatchObject({ choices: expect.arrayContaining(["Scope: demo"]) as unknown });
    again.answer(undefined);
    await answer(host.menu, 8, undefined);
    await pending;
    expect(host.consents.items).toStrictEqual([]);
    expect(host.notifications.items).toStrictEqual([]);
    expect(offline.backend.acquire).not.toHaveBeenCalled();
  });

  test("an already aborted terminal command does not open dialogs", async () => {
    const box = await sandbox();
    const abort = new AbortController();
    abort.abort();
    const menu = terminalMenu(abort.signal);
    const host = extensionHost(box, { menu, setup: offline });
    await host.command("setup");
    expect(menu.screens).toStrictEqual([]);
    expect(host.consents.items).toStrictEqual([]);
    expect(host.notifications.items).toStrictEqual([]);
  });

  test("a terminal command without UI does not open dialogs", async () => {
    const box = await sandbox();
    const host = extensionHost(box, { hasUI: false, setup: offline });
    await host.command("setup");
    expect(host.menu.screens).toStrictEqual([]);
    expect(host.consents.items).toStrictEqual([]);
    expect(host.notifications.items).toStrictEqual([
      { message: "/peers setup needs Pi's terminal UI.", level: "warning" },
    ]);
  });
});
