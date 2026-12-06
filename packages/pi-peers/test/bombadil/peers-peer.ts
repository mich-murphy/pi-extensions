import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeConfiguration } from "../../adapter/config.js";
import { createAdapterRuntime } from "../../adapter/runtime.js";
import { freshId } from "../../adapter/transport.js";
import { parseJson } from "../../onboarding/schema.js";
import type { PeerRef } from "../../protocol/schema.js";

const LIMIT = 8;
const directory = process.argv[2] ?? "";
const config = decodeConfiguration(parseJson(readFileSync(join(directory, "peer.json"))));
const self = { machineId: config.machineId, sessionId: "scripted-peer", runtimeNonce: freshId() };

const runtime = await createAdapterRuntime(
  config,
  self,
  { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
  () => ({
    isIdle: () => true,
    ui: { setStatus: () => undefined },
  }),
);

let admitted = "";
let stopped = false;
let timer: ReturnType<typeof setTimeout>;

async function leave(): Promise<void> {
  stopped = true;
  clearTimeout(timer);
  await runtime.dispose();
}

async function send(peer: PeerRef, index: number): Promise<void> {
  const content = `peer-msg-${index}${index === LIMIT ? " final" : ""} \u001B[31mred‮`;
  const result = await runtime.session.send(peer, "team", {
    id: freshId(),
    kind: "update",
    content,
    format: "text",
  });

  if (result.tag !== "admitted") {
    throw new Error(`Message ${index} was not admitted: ${result.tag}`);
  }

  admitted += String(index);
}

async function round(): Promise<void> {
  const requested = Number(readFileSync(join(directory, "send"), "utf8"));

  if (requested <= admitted.length) {
    return;
  }

  const reply = await runtime.session.client.discover(["team"], false);

  if (reply.forOp !== "discover" || reply.outcome.tag !== "ok") {
    return;
  }

  const target = reply.outcome.value.peers.find(({ peer }) => peer.sessionId !== self.sessionId);

  if (target === undefined) {
    return;
  }

  for (let index = admitted.length + 1; index <= requested; index++) {
    await send(target.peer, index);
  }

  if (admitted.length === LIMIT) {
    await leave();
  }

  writeFileSync(join(directory, "admitted"), admitted);
}

function schedule(): void {
  timer = setTimeout(() => {
    void runRound();
  }, 150);
}

async function runRound(): Promise<void> {
  try {
    await round();

    if (!stopped) {
      schedule();
    }
  } catch {
    await leave();
  }
}

schedule();

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => void leave());
}
