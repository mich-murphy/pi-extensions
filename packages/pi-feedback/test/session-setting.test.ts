import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSessionContext, VERSION } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { agentDir } from "../agent-dir.ts";
import feedback from "../index.ts";
import { builtin, createHost, createLedger, createSession, signal } from "./support/index.ts";

const TOOL = "harness_feedback";
const BASIC = ["read", "bash"];
const ACTIVE = [...BASIC, TOOL];
const SETTING = "pi-feedback-toggle";
const enoent = "ENOENT: no such file or directory, open 'missing.txt'";
const params = {
  kind: "tool_error",
  area: "pi",
  component: "read",
  summary: "Read failed",
  expected: "File",
  actual: enoent,
  impact: "blocked",
} as const;
const offResult = {
  content: [
    { type: "text", text: "Harness feedback is off for this session; nothing was recorded." },
  ],
  details: { status: "off" },
  structuredContent: { status: "off" },
};

function saved(enabled: boolean, sessionId = "session-a") {
  return { version: 1, enabled, sessionId };
}

function settings(host: ReturnType<typeof createHost>) {
  return host
    .session()
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom" && entry.customType === SETTING ? [entry.data] : [],
    );
}

function unsaved(state: string) {
  return {
    level: "warning",
    text: `Harness feedback is ${state} for now, but the setting could not be saved: disk full. Reopening or reloading this session restores the last saved setting.`,
  };
}

function toggle(state: string, file: string) {
  return { level: "info", text: `Harness feedback is ${state} for this session. Ledger: ${file}.` };
}

function unlinked(fingerprint: string) {
  const group = createHash("sha256")
    .update(`unattributed\n${fingerprint}`)
    .digest("hex")
    .slice(0, 12);
  return `Feedback recorded in group ${group}. No failed tool calls in this run to link it to.`;
}

describe("Feedback command and session setting", () => {
  test("completions offer only case-sensitive on and off prefixes", async () => {
    const host = createHost(await createLedger());
    const command = host.commands.get("feedback");
    expect(command?.description).toBe(
      "Turn harness feedback on or off, or report a problem with /feedback <reason>",
    );
    for (const [prefix, values] of [
      ["", ["on", "off"]],
      ["o", ["on", "off"]],
      ["on", ["on"]],
      ["of", ["off"]],
      ["off", ["off"]],
      ["t", []],
      ["ON", []],
    ] as const) {
      expect(command?.getArgumentCompletions(prefix)).toStrictEqual(
        values.map((value) => ({ value, label: value })),
      );
    }
  });

  const reasons = [
    { input: "read broke", reason: "read broke", fingerprint: "user/read broke" },
    { input: "ON", reason: "ON", fingerprint: "user/on" },
    { input: " off extra ", reason: "off extra", fingerprint: "user/off extra" },
    { input: "off now", reason: "off now", fingerprint: "user/off now" },
    { input: "unknown", reason: "unknown", fingerprint: "user/unknown" },
    { input: "on off", reason: "on off", fingerprint: "user/on off" },
    { input: " triage ", reason: "triage", fingerprint: "user/triage" },
    { input: "triage is broken", reason: "triage is broken", fingerprint: "user/triage is broken" },
    {
      input: "password=hunter2",
      reason: "password=<secret>",
      fingerprint: "user/password=<secret>",
    },
    { input: "Ünïcode 12 🌱", reason: "Ünïcode 12 🌱", fingerprint: "user/ünïcode <n> 🌱" },
  ];

  test.each([
    {
      state: "off",
      before: [],
      active: BASIC,
      links: {},
      erased: " Recording stays off.",
      notices: reasons.map(({ fingerprint }) => `${unlinked(fingerprint)} Recording stays off.`),
    },
    {
      state: "on",
      before: [{ type: "signal", toolCallId: "read-1" }],
      active: ACTIVE,
      links: { toolCallIds: ["read-1"] },
      erased: "",
      notices: reasons.map(
        () => "Feedback recorded in group a342c7c6a354, with the failed tool calls of this run.",
      ),
    },
  ])(
    "records every trimmed non-setting reason with recording $state and does not alter the setting",
    async ({ state, before, active, links, erased, notices }) => {
      const ledger = await createLedger();
      const host = createHost(ledger);
      await host.command(`  ${state}\n `);
      const beforeEntries = settings(host);
      await host.startRun();
      await host.failure("read", "read-1", enoent);
      for (const { input } of reasons) {
        await host.command(` \n  ${input}  \n `);
      }
      expect(host.notices).toStrictEqual([
        toggle(state, ledger.file),
        ...notices.map((text) => ({ level: "info", text })),
      ]);
      expect(host.notices.at(-1)?.text?.endsWith(`.${erased}`)).toBe(true);
      expect(host.active()).toStrictEqual(active);
      expect(settings(host)).toStrictEqual(beforeEntries);
      const entries = host.session().getEntries();
      expect(entries).toMatchObject([
        { type: "custom", customType: SETTING },
        ...reasons.map(({ reason }) => ({
          type: "custom",
          customType: "feedback-report",
          data: { owner: "unattributed", summary: reason },
        })),
      ]);
      expect(buildSessionContext(entries).messages).toStrictEqual([]);
      const { events, skipped } = await ledger.read();
      expect(skipped).toBe(0);
      expect(events).toMatchObject([
        ...before,
        ...reasons.map(({ reason, fingerprint }) => ({
          type: "user",
          reason,
          fingerprint,
          ...links,
        })),
      ]);
      expect(
        events
          .filter((event) => event.type === "user")
          .map((event) => Object.hasOwn(event, "toolCallIds")),
      ).toStrictEqual(reasons.map(() => Object.hasOwn(links, "toolCallIds")));
      await expect(ledger.readRaw()).resolves.not.toContain("hunter2");
    },
  );

  test("an explicit on before startup leaves an already-active recording tool untouched", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const set = vi.spyOn(host.pi, "setActiveTools");
    const before = host.registrations.length;
    await host.command("on");
    expect(host.registrations).toHaveLength(before);
    expect(set).not.toHaveBeenCalled();
    expect(host.declarations()).toStrictEqual(ACTIVE);
    expect(host.notices).toStrictEqual([toggle("on", ledger.file)]);
    set.mockRestore();
  });

  test("off does not reactivate an absent recording tool from a saved loadout", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    host.restoreLoadout(BASIC);
    const set = vi.spyOn(host.pi, "setActiveTools");
    await host.command("off");
    expect(set).not.toHaveBeenCalled();
    expect(host.declarations()).toStrictEqual(BASIC);
    expect(host.notices).toStrictEqual([toggle("off", ledger.file)]);
    set.mockRestore();
  });

  test("displays a non-Error startup compaction failure instead of losing its diagnostic", async () => {
    const ledger = await createLedger();
    const compact = vi.fn<() => Promise<void>>().mockRejectedValue("portably simulated disk fault");
    const readReached = Promise.withResolvers<undefined>();
    const host = createHost(ledger, {
      dependencies: {
        compact,
        read: async () => {
          readReached.resolve(undefined);
          return { events: [], skipped: 0 };
        },
      },
    });
    await host.start();
    await readReached.promise;
    await host.command("on");
    expect(host.notices.at(-1)?.text).toContain(
      "Compacting it failed: portably simulated disk fault.",
    );
  });

  test("off keeps earlier evidence and hides automatic recording; two ons restore exactly one tool", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.failure("read", "prior", enoent);
    await host.endRun();
    const bytes = await ledger.readRaw();
    await host.command("off");
    expect(host.declarations()).toStrictEqual(BASIC);
    await expect(host.submit(params)).resolves.toStrictEqual(offResult);
    await expect(host.dispatch(params)).rejects.toThrow("harness_feedback is not active.");
    await host.failure("read", "while-off", enoent);
    await host.endRun();
    await expect(ledger.readRaw()).resolves.toBe(bytes);
    await host.command("on");
    await host.command("on");
    expect(host.declarations()).toStrictEqual(ACTIVE);
    expect(host.notices).toStrictEqual([
      toggle("off", ledger.file),
      toggle("on", ledger.file),
      toggle("on", ledger.file),
    ]);
    await host.failure("read", "after-on", enoent);
    await host.endRun();
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { type: "signal", toolCallId: "prior" },
      { type: "calls", tools: { read: { failures: 1, calls: 1 } } },
      { type: "signal", toolCallId: "after-on" },
      { type: "calls", tools: { read: { failures: 1, calls: 1 } } },
    ]);
    expect(settings(host)).toStrictEqual([saved(false), saved(true), saved(true)]);
  });

  test("unsaved changes take effect now, but reopening takes only the last valid saved setting", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    host.hooks.beforeEntry = () => {
      throw new Error("disk full");
    };
    await host.command("off");
    expect(host.active()).toStrictEqual(BASIC);
    expect(settings(host)).toStrictEqual([]);
    expect(host.notices).toStrictEqual([unsaved("off")]);
    delete host.hooks.beforeEntry;
    await host.command("read broke");
    expect(host.notices.at(-1)).toStrictEqual({
      level: "info",
      text: `${unlinked("user/read broke")} Recording stays off.`,
    });
    const reopened = host.reopen({ loadout: ACTIVE });
    await reopened.start("reload");
    expect(reopened.active()).toStrictEqual(ACTIVE);
    await reopened.command("on");
    await reopened.command();
    await reopened.command(" \n ");
    await reopened.command();
    expect(settings(reopened)).toStrictEqual([
      saved(true),
      saved(false),
      saved(true),
      saved(false),
    ]);
    expect(reopened.notices).toStrictEqual(
      ["on", "off", "on", "off"].map((state) => toggle(state, ledger.file)),
    );
    reopened.hooks.beforeEntry = () => {
      throw new Error("disk full");
    };
    await reopened.command("on");
    expect(reopened.active()).toStrictEqual(ACTIVE);
    expect(reopened.notices.at(-1)).toStrictEqual(unsaved("on"));
    const invalid = [
      { ...saved(true), version: 2 },
      { ...saved(true), enabled: "off" },
      saved(true, "obsolete"),
    ];
    for (const data of invalid) {
      reopened.session().appendCustom(SETTING, data);
    }
    await reopened.startRun();
    await reopened.emit({ type: "session_compact" });
    expect(reopened.declarations()).toStrictEqual(ACTIVE);
    const final = reopened.reopen();
    await final.start("reload");
    expect(final.declarations()).toStrictEqual(BASIC);
    await expect(final.submit(params)).resolves.toStrictEqual(offResult);
    expect(settings(final)).toStrictEqual([
      saved(true),
      saved(false),
      saved(true),
      saved(false),
      ...invalid,
    ]);
  });

  test("saved off is honored by the first call, report, and run even before session start", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.command("off");
    const firstCall = host.reopen({ loadout: ACTIVE });
    await firstCall.failure("read", "too-early", enoent);
    expect(firstCall.declarations()).toStrictEqual(BASIC);
    const firstReport = host.reopen({ loadout: ACTIVE });
    await expect(firstReport.submit(params)).resolves.toStrictEqual(offResult);
    const firstRun = host.reopen({ loadout: ACTIVE });
    await firstRun.startRun();
    expect(firstRun.declarations()).toStrictEqual(BASIC);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
    const firstToggle = host.reopen({ loadout: ACTIVE });
    await firstToggle.command();
    expect(firstToggle.declarations()).toStrictEqual(ACTIVE);
    expect(firstToggle.notices).toStrictEqual([toggle("on", ledger.file)]);
    await firstToggle.failure("read", "enabled-early", enoent);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([{ type: "signal", toolCallId: "enabled-early" }]);
  });

  test.each([
    {
      transition: "explicit off",
      loadout: [...ACTIVE, "late_tool"],
      restore: false,
      invoke: async (host: ReturnType<typeof createHost>) => host.command("off"),
      before: BASIC,
      after: [...BASIC, "late_tool"],
    },
    {
      transition: "restored off",
      loadout: [...ACTIVE, "late_tool"],
      restore: true,
      invoke: async (host: ReturnType<typeof createHost>) => host.start("resume"),
      before: BASIC,
      after: [...BASIC, "late_tool"],
    },
    {
      transition: "explicit on",
      loadout: [...BASIC, "late_tool"],
      restore: false,
      invoke: async (host: ReturnType<typeof createHost>) => host.command("on"),
      before: ACTIVE,
      after: [...ACTIVE, "late_tool"],
    },
  ])(
    "keeps unregistered tools in the resumed loadout through $transition",
    async ({ loadout, restore, invoke, before, after }) => {
      const ledger = await createLedger();
      const session = createSession();
      session.appendCustom(SETTING, saved(!restore));
      const host = createHost(ledger, { session, loadout });
      await invoke(host);
      expect(host.active()).toStrictEqual(before);
      expect(host.pending()).toContain("late_tool");
      host.registerTool({ ...builtin("late_tool"), defaultActive: false });
      expect(host.active()).toStrictEqual(after);
      expect(host.pending()).not.toContain("late_tool");
    },
  );

  test("enabling a tool-filtered host records failures without resurrecting the feedback declaration", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, { loadout: BASIC, excludeTools: [TOOL] });
    await host.command("off");
    await host.command("on");
    expect(host.declarations()).toStrictEqual(BASIC);
    expect(host.tools.has(TOOL)).toBe(false);
    await host.failure("read", "filtered", enoent);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([{ type: "signal", toolCallId: "filtered" }]);
  });

  test("a non-tip fork and tip clone do not inherit a copied off entry or add missing declarations", async () => {
    const ledger = await createLedger();
    const original = createSession();
    const off = original.appendCustom(SETTING, saved(false));
    original.appendCustom("example", "tip");
    const fork = original.fork("fork", off.id);
    const clone = original.fork("clone");
    for (const session of [fork, clone]) {
      const host = createHost(ledger, { session, loadout: BASIC });
      await host.start("fork");
      expect(settings(host)).toStrictEqual([saved(false)]);
      expect(host.declarations()).toStrictEqual(BASIC);
      await host.failure("read", `read-${session.getSessionId()}`, enoent);
    }
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { type: "signal", session: "fork", toolCallId: "read-fork" },
      { type: "signal", session: "clone", toolCallId: "read-clone" },
    ]);
  });

  test("a reentrant on supersedes an older off announcement", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    let reentrant: Promise<void> | undefined;
    host.hooks.afterEntry = () => {
      delete host.hooks.afterEntry;
      reentrant = host.command("on");
    };
    await host.command("off");
    await reentrant;
    expect(settings(host)).toStrictEqual([saved(false), saved(true)]);
    expect(host.declarations()).toStrictEqual(ACTIVE);
    expect(host.notices).toStrictEqual([toggle("on", ledger.file)]);
  });

  test("a newer same-state save failure suppresses the older save success notice", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    let reentrant: Promise<void> | undefined;
    host.hooks.afterEntry = () => {
      host.hooks.beforeEntry = () => {
        throw new Error("disk full");
      };
      reentrant = host.command("off");
    };
    await host.command("off");
    await reentrant;
    expect(settings(host)).toStrictEqual([saved(false)]);
    expect(host.declarations()).toStrictEqual(BASIC);
    expect(host.notices).toStrictEqual([unsaved("off")]);
  });

  test("a toggle that saves as shutdown begins cannot publish a notice", async () => {
    const host = createHost(await createLedger());
    let closing: Promise<void> | undefined;
    host.hooks.afterEntry = () => {
      closing = host.shutdown();
    };
    await host.command("off");
    await closing;
    expect(settings(host)).toStrictEqual([saved(false)]);
    expect(host.notices).toStrictEqual([]);
  });

  test("schema refresh picks up a new registry area without un-hiding feedback or registering twice", async () => {
    const host = createHost(await createLedger());
    await host.start();
    await host.command("off");
    const registrations = host.registrations.length;
    host.registerTool({
      name: "project",
      sourceInfo: { path: "/synthetic-project/index.ts", source: "extension" },
    });
    const added = { ...params, area: "extension:synthetic-project" };
    expect(() => host.validate(added)).toThrow("Validation failed");
    await host.startRun();
    expect(host.validate(added)).toStrictEqual(added);
    expect(host.registrations).toHaveLength(registrations + 1);
    expect(host.tools.get(TOOL)?.exposure).toBe("hidden");
    expect(host.declarations()).toStrictEqual([...BASIC, "project"]);
    await host.startRun();
    await host.start("reload");
    expect(host.registrations).toHaveLength(registrations + 1);
  });

  test("the Pi factory registers against the extension API and compacts the configured profile", async () => {
    const ledger = await createLedger();
    const legacy = signal(20, "sessions-before");
    await ledger.writeRows([legacy, legacy]);
    vi.stubEnv("PI_CODING_AGENT_DIR", ledger.agentDir);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const host = createHost(ledger, {
      register: feedback satisfies (pi: ExtensionAPI) => void,
      tools: [
        {
          name: "sdk_tool",
          sourceInfo: {
            path: fileURLToPath(new URL("../../pi-claude/index.ts", import.meta.url)),
            source: "extension",
          },
        },
      ],
    });
    expect(host.registrations.map(({ name }) => name)).toStrictEqual([TOOL]);
    await host.start();
    await host.shutdown();
    await expect(ledger.readRaw()).resolves.toBe(`${JSON.stringify(legacy)}\n`);
    const other = host.reopen();
    await other.failure("sdk_tool", "sdk-1", "The tool could not complete its request.");
    await other.endRun();
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      legacy,
      {
        type: "signal",
        tool: "sdk_tool",
        toolCallId: "sdk-1",
        owner: "pi-claude",
        piVersion: VERSION,
        error: "The tool could not complete its request.",
        session: "session-a",
        parentOrSelf: "session-a",
      },
      {
        type: "calls",
        piVersion: VERSION,
        session: "session-a",
        tools: { sdk_tool: { calls: 1, failures: 1 } },
      },
    ]);
    expect(events[1]).not.toHaveProperty("ownerDir");
    expect(new Set(events.map(({ id }) => id)).size).toBe(3);
  });

  test("uses the operating system home when the caller supplies no profile or home", () => {
    expect(agentDir({})).toBe(join(homedir(), ".pi", "agent"));
  });

  test.each([
    [{}, "/home/u/.pi/agent"],
    [{ PI_CODING_AGENT_DIR: "" }, "/home/u/.pi/agent"],
    [{ PI_CODING_AGENT_DIR: "~" }, "/home/u"],
    [{ PI_CODING_AGENT_DIR: "~/custom/agent" }, "/home/u/custom/agent"],
    [{ PI_CODING_AGENT_DIR: "file:///srv/agent" }, "/srv/agent"],
    [{ PI_CODING_AGENT_DIR: "/opt/agent" }, "/opt/agent"],
    [{ PI_CODING_AGENT_DIR: "relative/agent" }, "relative/agent"],
  ] as const)("resolves a standalone profile from %j to %s", (env, expected) => {
    expect(agentDir(env, "/home/u")).toBe(expected);
  });
});
