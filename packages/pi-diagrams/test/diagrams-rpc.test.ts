import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonAgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { readManifest } from "../../../test-support/pi-manifest";
import { fenced, UNSUPPORTED, WIDE } from "./fixtures/diagrams";

const piDir = new URL("../../../node_modules/@earendil-works/pi-coding-agent/", import.meta.url);
const fixture = fileURLToPath(new URL("./fixtures/diagrams-rpc.ts", import.meta.url));
const diagrams = fileURLToPath(new URL("../index.ts", import.meta.url));
const retry = fileURLToPath(new URL("../../pi-retry/index.ts", import.meta.url));

function diagramNudges(entries: ReadonlyArray<SessionEntry>) {
  return entries.filter(
    (entry) => entry.type === "custom_message" && entry.customType === "pi-diagrams",
  );
}

function assistantText(events: ReadonlyArray<JsonAgentSessionEvent>) {
  return events.flatMap((event) =>
    event.type === "message_end" && event.message.role === "assistant"
      ? event.message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : [],
  );
}

describe("diagram continuation in Pi RPC", () => {
  test.each([
    {
      scenario: "continues exactly once when the scripted redraw still fails",
      prompt: "Draw a diagram",
      body: fenced(WIDE),
      nudgeOnRequest: [false, true],
    },
    {
      scenario: "redraws a top-level diagram after a byte order mark",
      prompt: "Draw a diagram",
      body: `\uFEFF${fenced(WIDE)}`,
      nudgeOnRequest: [false, true],
    },
    {
      scenario: "does not redraw a Mermaid code example indented as literal text",
      prompt: "Show an indented Mermaid code example",
      body: fenced(UNSUPPORTED).replaceAll(/^/gmu, "    "),
      nudgeOnRequest: [false],
    },
  ])("$scenario in Pi RPC", async ({ prompt, body, nudgeOnRequest }) => {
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
        DIAGRAMS_RPC_REPLY: body,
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
      const events = await rpc.promptAndWait(prompt, undefined, 3500);
      const { entries } = await rpc.getEntries();
      const nudges = diagramNudges(entries);
      const responses = assistantText(events);
      expect(responses).toStrictEqual(
        nudgeOnRequest.map(
          (nudge, index) => `${body}\n\nRequest ${index + 1}: guidance=true; nudge=${nudge}`,
        ),
      );
      expect(nudges).toHaveLength(nudgeOnRequest.length - 1);
      for (const nudge of nudges) {
        expect(nudge).toMatchObject({ display: true });
      }
      expect(events.at(-1)).toMatchObject({ type: "agent_settled", aborted: false });
      expect(rpc.getStderr()).toBe("");
    } finally {
      await rpc.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
