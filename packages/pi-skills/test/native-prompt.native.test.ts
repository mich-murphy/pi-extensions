import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  contentText,
  getCurrentSystemMessage,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import {
  mainCheckout,
  workspace,
  writeFile,
  writeInstruction,
  writeSkill,
} from "./support/files.ts";
import type { Workspace } from "./support/files.ts";
import { assistantMessage, customMessage, userMessage } from "./support/inputs.ts";
import type { ProviderRequest } from "./support/scripted-provider.ts";
import { scriptedSdk } from "./support/sdk.ts";
import type { ScriptedSdk, SdkOptions } from "./support/sdk.ts";

function current(request: ProviderRequest) {
  return getCurrentSystemPrompt(request.messages);
}

function sections(request: ProviderRequest) {
  return required(getCurrentSystemMessage(request.messages)?.sections, "current system sections");
}

function patches(request: ProviderRequest) {
  return request.messages.slice(1).filter((message) => message.role === "system");
}

function lastPatch(request: ProviderRequest) {
  return required(patches(request).at(-1)?.sections, "last system patch");
}

function users(request: ProviderRequest) {
  return request.messages
    .filter(({ role }) => role === "user")
    .map(({ content }) => contentText(content));
}

function required<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`Expected ${label}`);
  }
  return value;
}

function requestAt(sdk: ScriptedSdk, index: number): ProviderRequest {
  return required(sdk.requests.at(index), `provider request ${index}`);
}

function saveChoices(state: string, repo: string, enabled: boolean) {
  writeFile(
    state,
    JSON.stringify({
      version: 7,
      files: {},
      repositories: {
        [repo]: enabled
          ? { ".agents/skills/fixture/SKILL.md": "enabled" }
          : { "AGENTS.md": "disabled" },
      },
    }),
  );
}

type Instruction = ReturnType<typeof writeInstruction>;

async function recordChoiceChanges(
  w: Workspace,
  sessionManager: SessionManager,
  loader: NonNullable<SdkOptions["loader"]>,
  {
    state,
    repo,
    rules,
    global,
  }: { state: string; repo: string; rules: Instruction; global: Instruction },
) {
  await using sdk = await scriptedSdk(w, { sessionManager, loader });
  await sdk.session.prompt("Initial turn.");
  const enabled = requestAt(sdk, 0);
  expect(current(enabled)).toContain("<name>fixture</name>");
  expect(current(enabled)).toContain(rules.content);

  saveChoices(state, repo, false);
  await sdk.session.prompt("Choices disabled.");
  const disabled = requestAt(sdk, 1);
  expect(current(disabled)).toContain(global.content);
  expect(current(disabled)).not.toMatch(/<name>fixture<\/name>|PROJECT_RULE_MARKER/u);
  expect(patches(disabled).map((patch) => patch.sections)).toStrictEqual([
    {
      skills: null,
      project_context: `<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="${global.path}">\n${global.content}\n</project_instructions>\n</project_context>`,
    },
  ]);
  expect(disabled.messages[0]).toStrictEqual(enabled.messages[0]);

  await sdk.session.prompt("Choices unchanged.");
  expect(patches(requestAt(sdk, 2))).toStrictEqual(patches(disabled));
  expect(sdk.errors).toStrictEqual([]);
  return { enabled, disabled };
}

async function switchModelWithInvalidChoices(sdk: ScriptedSdk, state: string) {
  const target = required(
    sdk.runtime.services.modelRuntime.getModel("skills-e2e", "scripted-v2"),
    "offline switch target",
  );
  await sdk.session.setModel(target);
  writeFile(state, "invalid state");
  await sdk.session.prompt("New model, invalid choices.");
  const invalid = requestAt(sdk, -1);
  expect(invalid.model).toMatchObject({ id: "scripted-v2" });
  expect(current(invalid)).not.toMatch(
    /GLOBAL_RULE_MARKER|PROJECT_RULE_MARKER|<name>fixture<\/name>/u,
  );
  expect(lastPatch(invalid)).toMatchObject({
    model:
      "<model>\nYou are powered by the model Scripted V2 (id: scripted-v2, provider: skills-e2e).\n</model>",
    project_context: null,
  });
  return invalid;
}

async function compactWithChoicesEnabled(sdk: ScriptedSdk, rules: string) {
  for (const prompt of [
    "Get oriented. ".repeat(30),
    "Read the rules. ".repeat(30),
    "Proceed with the request.",
  ]) {
    await sdk.session.prompt(prompt);
  }
  const initial = sections(requestAt(sdk, -1));
  expect(initial.skills).toContain("<name>fixture</name>");
  expect(initial.project_context).toContain(rules);

  const { summary } = await sdk.session.compact();
  expect(summary).toContain("done.");
  const compactions = sdk.session.sessionManager
    .getEntries()
    .filter(({ type }) => type === "compaction");
  expect(compactions).toStrictEqual([expect.objectContaining({ summary })]);
  return { initial, summary };
}

describe("Pi native skills prompt replay", () => {
  test("removes, replays and restores Pi's native sections across a model switch and state recovery", async () => {
    using w = workspace();
    const repo = mainCheckout(w.cwd);
    const rules = writeInstruction(
      join(w.cwd, "AGENTS.md"),
      "PROJECT_RULE_MARKER  \n\n  next line  \n",
    );
    const global = writeInstruction(join(w.agentDir, "AGENTS.md"), "GLOBAL_RULE_MARKER");
    const item = writeSkill(join(w.cwd, ".agents", "skills", "fixture", "SKILL.md"));
    const state = join(w.agentDir, "pi-skills.json");
    const sessionDir = join(w.root, "sessions");
    const manager = SessionManager.create(w.cwd, sessionDir);
    const loader = {
      skillsOverride: () => ({ skills: [item], diagnostics: [] }),
      agentsFilesOverride: () => ({ agentsFiles: [global, rules] }),
    };
    saveChoices(state, repo, true);
    const { enabled, disabled } = await recordChoiceChanges(w, manager, loader, {
      state,
      repo,
      rules,
      global,
    });
    const sessionPath = required(manager.getSessionFile(), "saved session");
    manager.appendCustomMessageEntry("skills", "OLD_OVERRIDE_PROJECT_RULE_MARKER", false, {
      version: 1,
      visible: [rules.path],
    });
    manager.appendMessage({
      ...customMessage("pi-skill-toggle", { visible: [item.filePath] }),
      content: [{ type: "text", text: "OLD_OVERRIDE_FIXTURE" }],
    });
    manager.appendCustomMessageEntry("pi-skills", "PACKAGE_NAME_CUSTOM_MARKER", false);
    manager.appendCustomMessageEntry("other-extension", "OTHER_CUSTOM_MARKER", true);
    const reopened = SessionManager.open(sessionPath, sessionDir);
    const before = reopened.getEntries();
    await using sdk = await scriptedSdk(w, { sessionManager: reopened, loader });
    await sdk.session.prompt("Resume with old overrides in saved transcript.");
    const resumed = requestAt(sdk, 0);
    expect(current(resumed)).toBe(current(disabled));
    expect(resumed.messages.slice(0, disabled.messages.length)).toStrictEqual(disabled.messages);
    expect(users(resumed)).toStrictEqual([
      "Initial turn.",
      "Choices disabled.",
      "Choices unchanged.",
      "PACKAGE_NAME_CUSTOM_MARKER",
      "OTHER_CUSTOM_MARKER",
      "Resume with old overrides in saved transcript.",
    ]);
    expect(reopened.getEntries().slice(0, before.length)).toStrictEqual(before);
    const transcript = readFileSync(sessionPath, "utf8");
    expect(transcript).toContain("OLD_OVERRIDE_PROJECT_RULE_MARKER");
    expect(transcript).toContain("OLD_OVERRIDE_FIXTURE");

    const invalid = await switchModelWithInvalidChoices(sdk, state);
    saveChoices(state, repo, true);
    await sdk.session.prompt("Choices recovered.");
    const restored = requestAt(sdk, 2);
    expect(sections(restored)).toStrictEqual({
      ...sections(enabled),
      model: sections(invalid).model,
    });
    expect(current(restored)).toContain(rules.content);
    expect(users(restored)).toStrictEqual([
      ...users(resumed),
      "New model, invalid choices.",
      "Choices recovered.",
    ]);
    expect(sdk.errors).toStrictEqual([]);
  });

  test("omits notes on an inactive branch when replayed after checkout and compaction", async () => {
    using w = workspace();
    const item = writeSkill(join(w.cwd, ".agents", "skills", "fixture", "SKILL.md"));
    const loader = { skillsOverride: () => ({ skills: [item], diagnostics: [] }) };
    const manager = SessionManager.inMemory(w.cwd);
    manager.appendMessage(userMessage("Shared turn."));
    const fork = manager.appendMessage(assistantMessage());
    const note = manager.appendCustomMessageEntry("skills", "LEGACY_FIRST_KEPT", false);
    manager.appendMessage(userMessage("Fork turn."));
    manager.appendMessage(assistantMessage());
    const checkpoint = manager.appendCompaction("Preserved summary.", note, 100);
    manager.branch(fork);
    manager.appendMessage(userMessage("Main turn."));
    manager.appendMessage(assistantMessage());
    await using sdk = await scriptedSdk(w, { sessionManager: manager, loader });
    await sdk.session.prompt("Stay on main.");
    expect(users(requestAt(sdk, 0))).toStrictEqual(["Shared turn.", "Main turn.", "Stay on main."]);
    expect(patches(requestAt(sdk, 0)).map((patch) => patch.sections)).toStrictEqual([
      sections(requestAt(sdk, 0)),
    ]);
    await expect(sdk.session.navigateTree(checkpoint, { summarize: false })).resolves.toMatchObject(
      {
        cancelled: false,
      },
    );
    await sdk.session.prompt("After checkout.");
    expect(users(requestAt(sdk, 1))).toStrictEqual([
      expect.stringContaining("Preserved summary."),
      "Fork turn.",
      "After checkout.",
    ]);
    expect(current(requestAt(sdk, 1))).not.toContain("<name>fixture</name>");
    expect(manager.getEntry(note)).toMatchObject({ content: "LEGACY_FIRST_KEPT" });
    expect(sdk.errors).toStrictEqual([]);
  });

  test("updates choices immediately after a real compaction and again on a later turn", async () => {
    using w = workspace();
    const repo = mainCheckout(w.cwd);
    const item = writeSkill(join(w.cwd, ".agents", "skills", "fixture", "SKILL.md"));
    const rules = writeInstruction(join(w.cwd, "AGENTS.md"), "PROJECT_RULE_MARKER");
    const state = join(w.agentDir, "pi-skills.json");
    saveChoices(state, repo, true);
    await using sdk = await scriptedSdk(w, {
      loader: {
        skillsOverride: () => ({ skills: [item], diagnostics: [] }),
        agentsFilesOverride: () => ({ agentsFiles: [rules] }),
      },
      settings: { compaction: { enabled: false, keepRecentTokens: 30 } },
    });
    const { initial, summary } = await compactWithChoicesEnabled(sdk, rules.content);

    saveChoices(state, repo, false);
    await sdk.session.prompt("Use the new choices after compaction.");
    const off = requestAt(sdk, -1);
    expect(lastPatch(off)).toStrictEqual({ skills: null, project_context: null });
    expect(current(off)).not.toMatch(/<name>fixture<\/name>|PROJECT_RULE_MARKER/u);
    expect(users(off)[0]).toContain(summary);
    saveChoices(state, repo, true);
    await sdk.session.prompt("Restore the choices later.");
    const restored = requestAt(sdk, -1);
    expect(sections(restored)).toStrictEqual(initial);
    expect(lastPatch(restored)).toStrictEqual({
      skills: initial.skills,
      project_context: initial.project_context,
    });
    expect(sdk.errors).toStrictEqual([]);
  });
});
