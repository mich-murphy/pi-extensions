import { join } from "node:path";
import {
  collapseSystemMessages,
  contentText,
  getCurrentSystemPrompt,
  getSystemMessageText,
  normalizeContext,
  renderSystemMessageUpdate,
} from "@earendil-works/pi-ai";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import type { InlineExtension, Skill } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { buildAgentRequest } from "../../pi-claude/agent-request.ts";
import { workspace, writeFile, writeSkill } from "./support/files.ts";
import type { Workspace } from "./support/files.ts";
import { systemMessage, userMessage } from "./support/inputs.ts";
import { scriptedSdk } from "./support/sdk.ts";
import type { ScriptedSdk } from "./support/sdk.ts";

const continuation = "Continue from the final conversation entry above.";

function skillsFixture(w: Workspace) {
  const api = writeSkill(join(w.agentDir, "skills/api-design/SKILL.md"));
  writeSkill(join(w.agentDir, "skills/research/SKILL.md"));
  writeFile(join(w.cwd, "AGENTS.md"), "Follow project rules.\n");
  writeSkill(join(w.cwd, ".agents/skills/deploy/SKILL.md"));
  writeFile(join(w.cwd, "README.md"), "An ordinary README.\n");
  const save = (files: Record<string, string>) =>
    writeFile(
      join(w.agentDir, "pi-skills.json"),
      JSON.stringify({ version: 7, files, repositories: {} }),
    );
  return { api, save };
}

function savedNotes(sdk: ScriptedSdk) {
  return sdk.session.sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom_message" && ["skills", "pi-skill-toggle"].includes(entry.customType)
        ? [entry]
        : [],
    );
}

function systemOf(messages: ReadonlyArray<Message>): string {
  const head = messages[0];
  return head?.role === "system" ? getSystemMessageText(head) : "";
}

function loadout(update: (skill: Skill) => Skill): InlineExtension {
  return (pi) => {
    pi.registerTool({
      name: "orchestrator",
      label: "Orchestrator",
      description: "A fixture that can invoke read indirectly.",
      parameters: { type: "object", properties: {} },
      prepareLoadout: () => ({ hiddenDeclarations: ["read"] }),
      execute: async () => ({ content: [{ type: "text", text: "Unused." }], details: {} }),
    });
    pi.on("before_agent_start", (event) => {
      pi.setActiveTools(["read", "orchestrator"]);
      event.systemPromptOptions.skills = event.systemPromptOptions.skills.map(update);
    });
  };
}

function patches(messages: ReadonlyArray<Message>) {
  return messages.slice(1).filter((message) => message.role === "system");
}

function renderTranscript({ messages }: TranscriptContext): string {
  return messages
    .map((message, index) => {
      let content = message.content;
      if (message.role === "system") {
        content = index === 0 ? getSystemMessageText(message) : renderSystemMessageUpdate(message);
      }
      return `${JSON.stringify({ ...message, content })}\n`;
    })
    .join("");
}

function renderRequest(messages: Array<Message>) {
  const context = normalizeContext({ messages });
  return {
    midConvo: renderTranscript(context),
    collapsed: renderTranscript(collapseSystemMessages(context)),
    claudeSdk: buildAgentRequest(context).promptBlocks.map(({ text }) => text),
  };
}

function updateDescription(revise: boolean, item: Skill): Skill {
  return revise && item.name === "research"
    ? { ...item, description: "Revised description" }
    : item;
}

function messagesAt(sdk: ScriptedSdk, index: number): Array<Message> {
  return sdk.requests.at(index)?.messages ?? [];
}

function firstAndNewUsers(sdk: ScriptedSdk): Array<Array<string>> {
  return sdk.requests.map(({ messages }, index) =>
    messages
      .slice(index === 0 ? 0 : messagesAt(sdk, index - 1).length)
      .filter(({ role }) => role === "user")
      .map(({ content }) => contentText(content)),
  );
}

function sectionNames(sections: Record<string, string | null> | undefined): Array<string> {
  return Object.keys(sections ?? {});
}

function steadyFixture(w: Workspace, disableBeforeFirst: boolean) {
  const { api, save } = skillsFixture(w);
  writeSkill(join(w.agentDir, "skills/db-migrations/SKILL.md"));
  writeSkill(join(w.agentDir, "skills/security-audit/SKILL.md"));
  writeSkill(join(w.cwd, ".agents/skills/seed-data/SKILL.md"));
  writeFile(join(w.agentDir, "AGENTS.md"), "Follow global rules.\n");
  if (disableBeforeFirst) {
    save({ [api.filePath]: "disabled" });
  }
}

function readOnce(_request: unknown, index: number) {
  return index === 1 ? [{ name: "read", arguments: { path: "README.md" } }] : [];
}

describe("Native skills visibility and stable request prefixes", () => {
  test("patches only the skills section for a toggle and a later description edit", async () => {
    using w = workspace();
    const { api, save } = skillsFixture(w);
    let revise = false;
    await using sdk = await scriptedSdk(w, {
      tools: ["read", "orchestrator"],
      beforeSkills: [loadout((item) => updateDescription(revise, item))],
    });
    await sdk.session.prompt("Prompt 1: Start.");
    save({ [api.filePath]: "disabled" });
    await sdk.session.prompt("Prompt 2: Apply the change.");
    await sdk.session.prompt("Prompt 3: No change.");
    await sdk.session.prompt("Prompt 4: Still unchanged.");
    revise = true;
    await sdk.session.prompt("Prompt 5: Refresh research.");

    expect(sdk.errors).toStrictEqual([]);
    expect(sdk.requests.map(({ tools }) => tools)).toStrictEqual(
      Array.from({ length: 5 }, () => ["orchestrator"]),
    );
    const initial = systemOf(messagesAt(sdk, 0));
    expect(initial).toContain("<name>api-design</name>");
    expect(initial).toContain("<name>research</name>");
    expect(initial).toContain("Load a skill's file when the task matches its description.");
    expect(initial).not.toContain("Use the read tool to load a skill's file");
    const freshUsers = firstAndNewUsers(sdk);
    expect(freshUsers).toStrictEqual([
      ["Prompt 1: Start."],
      ["Prompt 2: Apply the change."],
      ["Prompt 3: No change."],
      ["Prompt 4: Still unchanged."],
      ["Prompt 5: Refresh research."],
    ]);
    const updates = sdk.requests.map(({ messages }) => patches(messages));
    expect(updates.map((rows) => rows.length)).toStrictEqual([0, 1, 1, 1, 2]);
    const disabled = updates[1]?.[0]?.sections;
    expect(sectionNames(disabled)).toStrictEqual(["skills"]);
    expect(disabled?.skills).toContain("<name>research</name>");
    expect(disabled?.skills).not.toContain("<name>api-design</name>");
    expect(updates[2]).toStrictEqual(updates[1]);
    expect(updates[3]).toStrictEqual(updates[1]);
    const sections = updates[4]?.[1]?.sections;
    expect(sectionNames(sections)).toStrictEqual(["skills"]);
    expect(sections?.skills).toContain("<description>Revised description</description>");
    expect(getCurrentSystemPrompt(messagesAt(sdk, 4))).not.toContain("<name>api-design</name>");
    expect(savedNotes(sdk)).toStrictEqual([]);
    const firstBlocks = sdk.requests.map(({ messages }) => renderRequest(messages).claudeSdk[0]);
    expect(firstBlocks[0]).toContain("<name>api-design</name>");
    expect(firstBlocks[1]).not.toContain("<name>api-design</name>");
    expect(firstBlocks[1]).not.toBe(firstBlocks[0]);
    expect(firstBlocks.slice(1, 4)).toStrictEqual([firstBlocks[1], firstBlocks[1], firstBlocks[1]]);
    expect(firstBlocks[4]).toContain("<description>Revised description</description>");
  });

  test.each([
    {
      disableBeforeFirst: false,
      label: "with the native listing",
      initial: ["api-design", "db-migrations", "research", "security-audit"],
    },
    {
      disableBeforeFirst: true,
      label: "after disabling before the first turn",
      initial: ["db-migrations", "research", "security-audit"],
    },
  ])("real requests reuse prior prefixes $label", async ({ disableBeforeFirst, initial }) => {
    using w = workspace();
    steadyFixture(w, disableBeforeFirst);
    await using sdk = await scriptedSdk(w, { tools: ["read"], script: readOnce });
    for (const prompt of [
      "Prompt 1: Get oriented.",
      "Prompt 2: Read the README.",
      "Ordinary prompt 3.",
      "Ordinary prompt 4.",
      "Ordinary prompt 5.",
      "Ordinary prompt 6.",
    ]) {
      await sdk.session.prompt(prompt);
    }
    expect(sdk.errors).toStrictEqual([]);
    expect(sdk.requests).toHaveLength(7);
    expect(sdk.requests.map(({ messages }) => patches(messages))).toStrictEqual([
      [],
      [],
      [],
      [],
      [],
      [],
      [],
    ]);
    expect(savedNotes(sdk)).toStrictEqual([]);
    const first = systemOf(messagesAt(sdk, 0));
    expect(
      [...first.matchAll(/<name>(?<name>[^<]+)<\/name>/gu)].map((match) => match.groups?.name),
    ).toStrictEqual(initial);
    expect(sdk.requests[2]?.messages.at(-1)).toMatchObject({
      role: "toolResult",
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: "An ordinary README.\n" }],
    });
    const renderings = sdk.requests.map(({ messages }) => renderRequest(messages));
    for (const [index, previous] of renderings.slice(0, -1).entries()) {
      const current = renderings[index + 1];
      expect(current?.midConvo.startsWith(previous.midConvo)).toBe(true);
      expect(current?.collapsed.startsWith(previous.collapsed)).toBe(true);
      expect(previous.claudeSdk.at(-1)).toBe(continuation);
      expect(current?.claudeSdk.slice(0, previous.claudeSdk.length - 1)).toStrictEqual(
        previous.claudeSdk.slice(0, -1),
      );
      expect(current?.claudeSdk[previous.claudeSdk.length - 1]).not.toBe(continuation);
    }
  });

  test("collapsed rendering folds a system patch into the head while mid-conversation rendering keeps its position", () => {
    const { midConvo, collapsed } = renderRequest([
      systemMessage({ skills: "Old", model: "Stable" }, { content: "Base" }),
      userMessage("First"),
      systemMessage({ skills: "New" }),
      userMessage("Second"),
    ]);
    expect(midConvo).toBe(
      [
        String.raw`{"role":"system","content":"Base\n\nOld\n\nStable","timestamp":0,"sections":{"skills":"Old","model":"Stable"}}`,
        '{"role":"user","content":"First","timestamp":0}',
        String.raw`{"role":"system","content":"Updated system prompt section \"skills\":\n\nNew","timestamp":0,"sections":{"skills":"New"}}`,
        '{"role":"user","content":"Second","timestamp":0}',
        "",
      ].join("\n"),
    );
    expect(collapsed).toBe(
      [
        String.raw`{"role":"system","content":"Base\n\nNew\n\nStable","sections":{"skills":"New","model":"Stable"},"timestamp":0}`,
        '{"role":"user","content":"First","timestamp":0}',
        '{"role":"user","content":"Second","timestamp":0}',
        "",
      ].join("\n"),
    );
  });
});
