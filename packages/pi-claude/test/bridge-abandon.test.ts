import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, test, vi } from "vitest";
import { drain } from "./fixtures";
import { nextEventLoopTurn, piTurn } from "./turn-fixture";

function rejectErrorDelivery(stream: AssistantMessageEventStream) {
  const push = stream.push.bind(stream);
  return vi.spyOn(stream, "push").mockImplementation((event) => {
    if (event.type === "error") {
      throw new Error("consumer rejected terminal");
    }
    push(event);
  });
}

describe("Pi bridge abandonment", () => {
  test("settles a rejected adapter without an unhandled rejection when Pi rejects the error event", async () => {
    const ready = Promise.withResolvers<undefined>();
    const stream = piTurn(async function* () {
      yield { type: "text_delta", text: "partial" };
      await ready.promise;
      throw new Error("adapter rejected");
    });
    const delivery = rejectErrorDelivery(stream);
    try {
      ready.resolve(undefined);
      const events = await drain(stream);
      expect(events.map((event) => event.type)).toStrictEqual([
        "start",
        "text_start",
        "text_delta",
        "text_end",
      ]);
      expect(delivery.mock.calls.map(([event]) => event.type)).toStrictEqual([
        "text_start",
        "text_delta",
        "text_end",
        "error",
      ]);
      const message = await stream.result();
      expect(message.stopReason).toBe("error");
      expect(message.errorMessage).toContain("runner failed unexpectedly");
      expect(message.content).toStrictEqual([{ type: "text", text: "partial" }]);
      await nextEventLoopTurn();
    } finally {
      delivery.mockRestore();
    }
  });
});
