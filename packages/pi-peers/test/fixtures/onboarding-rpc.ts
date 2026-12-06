import { channel } from "node:diagnostics_channel";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import registerCommunication from "../../index.js";

const invocation = Schema.decodeUnknownSync(
  Schema.Struct({ process: Schema.Struct({ spawnargs: Schema.Array(Schema.String) }) }),
);

export default function setupRecorder(pi: ExtensionAPI): void {
  const calls: Array<string> = [];
  const processes: Array<unknown> = [];
  const spawned = channel("child_process");
  const recordSpawn = (event: unknown): void => {
    processes.push(event);
  };
  spawned.subscribe(recordSpawn);
  pi.on("session_shutdown", () => {
    spawned.unsubscribe(recordSpawn);
  });
  registerCommunication(pi, {
    description: "Test-only setup recorder",
    backend: {
      acquire: async () => {
        calls.push("acquisition");
        throw new Error("Test acquisition stopped");
      },
    },
    runtime: async () => {
      calls.push("activation");
      throw new Error("Test activation stopped");
    },
  });
  pi.registerCommand("setup-record", {
    description: "Report recorded setup actions",
    handler: async (_args, ctx) => {
      ctx.ui.notify(
        `Recorded setup actions: ${JSON.stringify({ calls, processes: processes.map((event) => invocation(event).process.spawnargs) })}`,
      );
    },
  });
}
