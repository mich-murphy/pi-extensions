import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonAgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { readManifest } from "../../../test-support/pi-manifest";

const piDir = new URL("../../../node_modules/@earendil-works/pi-coding-agent/", import.meta.url);
const fixture = fileURLToPath(new URL("./fixtures/diagrams-rpc.ts", import.meta.url));
const diagrams = fileURLToPath(new URL("../index.ts", import.meta.url));
const retry = fileURLToPath(new URL("../../pi-retry/index.ts", import.meta.url));

function diagramNudges(entries: ReadonlyArray<SessionEntry>) {
  return entries.filter(
    (entry) => entry.type === "custom_message" && entry.customType === "pi-diagrams",
  );
}

function assistantReplies(events: ReadonlyArray<JsonAgentSessionEvent>) {
  return events.flatMap((event) =>
    event.type === "message_end" && event.message.role === "assistant"
      ? event.message.content.flatMap((part) =>
          part.type === "text" ? [part.text.split("\n", 1)[0]] : [],
        )
      : [],
  );
}

describe("diagram continuation in Pi RPC", () => {
  test("real Pi RPC continues exactly once even when the scripted redraw still fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-diagrams-rpc-"));
    const agentDir = join(root, "agent");
    mkdirSync(agentDir);
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({ packages: [], cacheWarming: "off", compaction: { enabled: false } }),
    );
    const { bin } = readManifest(fileURLToPath(new URL("package.json", piDir)));
    const rpc = new RpcClient({
      cliPath: fileURLToPath(new URL(bin.pi, piDir)),
      cwd: root,
      model: "diagrams-offline/scripted",
      env: {
        HOME: root,
        PI_CODING_AGENT_DIR: agentDir,
        TMPDIR: root,
        NODE_DISABLE_COMPILE_CACHE: "1",
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
      },
      args: [
        "--offline",
        "--no-session",
        "--no-extensions",
        "-e",
        fixture,
        "-e",
        diagrams,
        "-e",
        retry,
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-themes",
        "--no-tools",
        "--no-approve",
      ],
    });

    try {
      await rpc.start();
      const events = await rpc.promptAndWait("Draw a diagram", undefined, 3500);
      const { entries } = await rpc.getEntries();
      const nudges = diagramNudges(entries);
      const responses = assistantReplies(events);
      expect(responses).toStrictEqual([
        "Request 1: guidance=true; nudge=false",
        "Request 2: guidance=true; nudge=true",
      ]);
      expect(nudges).toHaveLength(1);
      expect(nudges[0]).toMatchObject({ display: true });
      expect(events.at(-1)).toMatchObject({ type: "agent_settled", aborted: false });
      expect(rpc.getStderr()).toBe("");
    } finally {
      await rpc.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
