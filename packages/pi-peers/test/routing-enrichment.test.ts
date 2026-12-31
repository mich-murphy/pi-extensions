import assert from "node:assert/strict";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type { Frame } from "../protocol/schema.js";
import { memoryAdapterSession } from "./support/adapter-session.js";
import { admitted, config, remotePeer, peer, result, wireDelivery } from "./support/frames.js";

const sender = remotePeer();
const replacement = remotePeer({ runtimeNonce: "e".repeat(32) });
const hidden = peer({ sessionId: "secret" });
const discoverable = peer({ sessionId: "local" });
const label = "review branch";

function setup() {
  return memoryAdapterSession({
    config: config({
      scopeIds: ["team", "other"],
      policies: [
        { machineId: "alpha", scopeId: "team", permissions: ["discover", "push"] },
        { machineId: "alpha", scopeId: "other", permissions: ["push"] },
      ],
    }),
  });
}

type Host = ReturnType<typeof setup>;

function discoveries(host: Host) {
  return host.requests.items.flatMap((request) =>
    request.op === "discover" ? [request.scopeIds] : [],
  );
}

function takenRow(serial: number, identity = sender, scopeId = "team", from = "s-ed2e") {
  return {
    from,
    sender: identity,
    scopeId,
    messageId: serial.toString(16).padStart(32, "0"),
    kind: "update",
    format: "text",
    content: "bounded authored content",
  };
}

type RosterRow = { peer: typeof sender; label: string; scopeIds: Array<string> };

async function answerRoster(request: Extract<Frame, { rid: string }>, current: RosterRow) {
  assert(request.op === "discover" || request.op === "send");
  return request.op === "discover"
    ? result("discover", request.rid, {
        tag: "ok",
        value: {
          watching: false,
          peers: [current, { peer: discoverable, label: "worktree", scopeIds: ["team"] }],
        },
      })
    : result("send", request.rid, admitted(request.message.id));
}

function destinations(host: Host) {
  return host.requests.items.flatMap((request) =>
    request.op === "send" ? [{ to: request.to, scopeId: request.scopeId }] : [],
  );
}

describe("Routing enrichment", () => {
  test("take enriches one batch across distinct scopes without revealing a push-only local label", async () => {
    const host = setup();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const lookup = vi.spyOn(host.session.client, "discover");
    onTestFinished(() => {
      timeout.mockRestore();
      lookup.mockRestore();
    });
    await host.register();
    host.responder.request = async (request) => {
      assert(request.op === "discover");
      return result("discover", request.rid, {
        tag: "ok",
        value: {
          watching: false,
          peers: [
            { peer: sender, scopeIds: ["other"], label: " review\u009bbranch " },
            { peer: hidden, scopeIds: ["other"], label: "secret-other" },
            { peer: discoverable, scopeIds: ["team"], label: "worktree" },
          ],
        },
      });
    };
    host.deliver(wireDelivery(1));
    host.deliver(wireDelivery(2, { from: hidden, scopeId: "other" }));
    host.deliver(wireDelivery(3, { from: discoverable }));
    host.deliver(wireDelivery(4, { scopeId: "other" }));
    host.deliver(wireDelivery(5));
    const shown = await host.run("peers_take");
    expect(shown.isError).toBeUndefined();
    expect(shown.details.value).toStrictEqual({
      messages: [
        { ...takenRow(1), id: "m-0000", fromLabel: label },
        { ...takenRow(2, hidden, "other", "s-22bb"), id: "m-000000" },
        { ...takenRow(3, discoverable, "team", "s-aa35"), id: "m-00000000", fromLabel: "worktree" },
        { ...takenRow(4, sender, "other"), id: "m-0000000000", fromLabel: label },
      ],
    });
    expect(shown.content).toStrictEqual([
      {
        type: "text",
        text: "from s-ed2e on machine beta (remote) · label: review branch · update · id m-0000\nbounded authored content\n\nfrom s-22bb · update · id m-000000\nbounded authored content\n\nfrom s-aa35 · label: worktree · update · id m-00000000\nbounded authored content\n\nfrom s-ed2e on machine beta (remote) · label: review branch · update · id m-0000000000\nbounded authored content",
      },
    ]);
    expect(discoveries(host)).toStrictEqual([["team", "other"]]);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(1000);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(
      ["team", "other"],
      timeout.mock.results[0]?.value,
    );
    host.session.pumpIdle();
    expect(host.notices.items.map(([notice]) => notice.content)).toStrictEqual([
      "1 peer message is waiting (from s-ed2e (review branch) on machine beta). Call peers_take to read it. It comes from another agent, not the user.",
    ]);
    await expect(host.run("peers_take")).resolves.toMatchObject({
      details: { value: { messages: [{ ...takenRow(5), fromLabel: label }] } },
    });
    await expect(host.run("peers_take")).resolves.toStrictEqual({
      details: { value: { messages: [] } },
      content: [{ type: "text", text: "No messages." }],
    });
    expect(discoveries(host)).toStrictEqual([["team", "other"]]);
  });

  test("label lookup of a roster does not rebind a listed handle or consume its restart marker", async () => {
    const host = setup();
    await host.register();
    let current = { peer: sender, label: "old branch", scopeIds: ["team"] };
    host.responder.request = async (request) => answerRoster(request, current);
    await host.run("peers_list");
    current = { peer: replacement, label: "new branch", scopeIds: ["other"] };
    const unknown = peer({ sessionId: "local", runtimeNonce: "f".repeat(32) });
    host.deliver(wireDelivery(1, { from: unknown }));
    const taken = await host.run("peers_take");
    expect(taken.details.value).toStrictEqual({
      messages: [{ ...takenRow(1, unknown, "team", "s-aa35/2"), id: "m-0000" }],
    });
    expect(discoveries(host)).toStrictEqual([["team", "other"], ["team"]]);
    expect(host.session.handles.resolve("s-ed2e")).toStrictEqual({ peer: sender, scopeId: "team" });
    const send = { to: "s-ed2e", kind: "update", content: "looking" };
    await expect(host.run("peers_send", send)).resolves.toMatchObject({
      details: { value: { toLabel: "old branch", outcome: { tag: "admitted" } } },
    });
    await expect(host.run("peers_list")).resolves.toMatchObject({
      details: {
        value: {
          peers: [
            {
              handle: "s-ed2e",
              peer: replacement,
              scopeId: "other",
              restarted: true,
              label: "new branch",
            },
            { peer: discoverable, restarted: false },
          ],
        },
      },
    });
    await expect(host.run("peers_send", send)).resolves.toMatchObject({
      details: { value: { toLabel: "new branch", outcome: { tag: "admitted" } } },
    });
    expect(destinations(host)).toStrictEqual([
      { to: sender, scopeId: "team" },
      { to: replacement, scopeId: "other" },
    ]);
    await expect(host.run("peers_list")).resolves.toMatchObject({
      details: {
        value: {
          peers: [
            { handle: "s-ed2e", restarted: false },
            { peer: discoverable, restarted: false },
          ],
        },
      },
    });
  });

  const failureCases = [
    {
      name: "throws",
      sends: [["other", "team"]],
      respond: () => {
        throw new Error("private discovery failure");
      },
    },
    {
      name: "returns an error",
      sends: [["other", "team"]],
      respond: (rid: string) => result("discover", rid, { tag: "error", code: "forbidden" }),
    },
    {
      name: "omits the senders",
      sends: [["other", "team"]],
      respond: (rid: string) =>
        result("discover", rid, { tag: "ok", value: { peers: [], watching: false } }),
    },
  ] as const;

  test.each(failureCases)(
    "take preserves original FIFO messages when discovery $name",
    async ({ sends, respond }) => {
      const host = setup();
      await host.register();
      host.deliver(wireDelivery(3, { scopeId: "other" }));
      host.deliver(wireDelivery(2));
      host.responder.request = async (request) => respond(request.rid);
      const shown = await host.run("peers_take");
      expect(shown.isError).toBeUndefined();
      expect(shown.details.value).toStrictEqual({
        messages: [
          { ...takenRow(3, sender, "other"), id: "m-0000" },
          { ...takenRow(2), id: "m-000000" },
        ],
      });
      expect(discoveries(host)).toStrictEqual(sends);
      await expect(host.run("peers_take")).resolves.toMatchObject({
        details: { value: { messages: [] } },
      });
    },
  );

  test.each(["offline", "out of scope"] as const)(
    "take drains unread mail without discovering when the sender is %s",
    async (state) => {
      const host = setup();
      await host.register();
      host.deliver(wireDelivery(1, { scopeId: "other" }));
      const transitions = {
        offline: host.disconnect,
        "out of scope": async () => host.register(["team"]),
      };
      await transitions[state]();
      await expect(host.run("peers_take")).resolves.toStrictEqual({
        details: { value: { messages: [{ ...takenRow(1, sender, "other"), id: "m-0000" }] } },
        content: [
          {
            type: "text",
            text: "from s-ed2e on machine beta (remote) · update · id m-0000\nbounded authored content",
          },
        ],
      });
      expect(discoveries(host)).toStrictEqual([]);
    },
  );
});
