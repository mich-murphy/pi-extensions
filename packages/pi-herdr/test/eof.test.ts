import assert from "node:assert/strict";
import { Effect } from "effect";
import { describe, expect, test, vi } from "vitest";
import { createSocketTransport } from "../client.ts";
import { openPeer } from "./support/peer.ts";

function hasNodeRef(timer: unknown): timer is Pick<NodeJS.Timeout, "hasRef"> {
  return (
    typeof timer === "object" &&
    timer !== null &&
    "hasRef" in timer &&
    typeof timer.hasRef === "function"
  );
}

describe("Socket completion", () => {
  test("A pending request deadline does not hold Node open", async () => {
    await using peer = await openPeer(({ socket, request }) => {
      socket.end(`${JSON.stringify({ id: request.id, result: {} })}\n`);
    });
    const transport = createSocketTransport(peer.endpoint);
    using timer = vi.spyOn(globalThis, "setTimeout");
    const pending = Effect.runPromise(transport.request("agent.list", {}));
    const deadline: unknown = timer.mock.results[0]?.value;
    assert.ok(hasNodeRef(deadline));
    expect(deadline.hasRef()).toBe(false);
    await expect(pending).resolves.toStrictEqual({});
  });

  test("A peer can finish a valid JSON frame at EOF without LF", async () => {
    await using peer = await openPeer(({ socket, request }) => {
      socket.end(`\u00a0${JSON.stringify({ id: request.id, result: { agents: [] } })}\r`);
    });
    const transport = createSocketTransport(peer.endpoint);
    await expect(Effect.runPromise(transport.request("agent.list", {}))).resolves.toStrictEqual({
      agents: [],
    });
  });

  test("A whitespace-only frame at EOF reports no response rather than malformed JSON", async () => {
    await using peer = await openPeer(({ socket }) => socket.end("\t \r"));
    const transport = createSocketTransport(peer.endpoint);
    await expect(Effect.runPromise(transport.request("agent.list", {}))).rejects.toMatchObject({
      _tag: "HerdrProtocolError",
      method: "agent.list",
      reason: "connection closed before a response line arrived",
    });
  });
});
