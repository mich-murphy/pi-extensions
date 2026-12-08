import { createEventBus } from "@earendil-works/pi-coding-agent";
import { peersClient } from "../../shared/peers-channel.js";
import { registerBridge } from "../adapter/bridge.js";
import { inboxFixture, wireDelivery } from "./inbox-session-fixture.js";
import type { WireDelivery } from "./inbox-session-fixture.js";

export function bridgeFixture(...args: Parameters<typeof inboxFixture>) {
  const fx = inboxFixture(...args);
  const bus = createEventBus();
  registerBridge(bus, () => fx.session);

  return { ...fx, client: peersClient(bus, { timeoutMs: 1000 }) };
}

export function bridgeReply(original: WireDelivery) {
  return {
    messageId: wireDelivery(1024).message.id,
    to: original.from,
    scope: original.scopeId,
    message: {
      kind: "reply",
      content: "answer",
      replyTo: { sender: original.from, messageId: original.message.id },
    },
  } as const;
}
