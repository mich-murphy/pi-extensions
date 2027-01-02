import { join } from "node:path";
import { contentText, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { parseSkillBlock, SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { refusal } from "./session-expectations.ts";
import { workspace, writeFile, writeSkill } from "./support/files.ts";
import type { Script } from "./support/scripted-provider.ts";
import { scriptedSdk } from "./support/sdk.ts";
import type { ScriptedSdk, SdkOptions } from "./support/sdk.ts";

const referenceBody = "Deployment reference.\n";
const skillBody = "Fixture deployment skill.";
const listedSkill = "<name>deploy</name>";

async function promptWithRead(sdk: ScriptedSdk, message: string) {
  const start = sdk.requests.length;
  await sdk.session.prompt(message, { source: "rpc" });
  const [request, followUp] = sdk.requests.slice(start);
  expect(sdk.requests).toHaveLength(start + 2);
  const user = request?.messages.at(-1);
  const read = followUp?.messages.at(-1);
  if (request === undefined || user?.role !== "user" || read?.role !== "toolResult") {
    throw new Error("Expected a submitted user prompt followed by a tool result");
  }
  expect(read.toolName).toBe("read");
  return {
    user: contentText(user.content),
    listed: getCurrentSystemPrompt(request.messages).includes(listedSkill),
    read: { isError: read.isError, text: contentText(read.content) },
  };
}

const blocked = { isError: true, text: refusal('skill "deploy"').reason };
const allowed = { isError: false, text: referenceBody };

function readEachTurn(path: string): Script {
  return (_request, index) => (index % 2 === 0 ? [{ name: "read", arguments: { path } }] : []);
}

async function invokeFromRpc(message: string) {
  using w = workspace();
  const item = writeSkill(join(w.cwd, ".pi/skills/deploy/SKILL.md"), { body: skillBody });
  const path = writeFile(join(item.baseDir, "references", "guide.md"), referenceBody);
  const options: SdkOptions = { tools: ["read"], script: readEachTurn(path) };
  await using root = await scriptedSdk(w, options);
  const initial = await promptWithRead(root, "Start without a grant.");
  expect(initial).toStrictEqual({ user: "Start without a grant.", listed: false, read: blocked });
  const call = await promptWithRead(root, message);
  const later = await promptWithRead(root, "Read the reference on a later turn.");
  const sessionManager = SessionManager.inMemory(w.cwd, {
    parentSession: root.session.sessionManager.getSessionId(),
  });
  await using child = await scriptedSdk(w, { ...options, sessionManager });
  const linked = await promptWithRead(child, "Read the reference from the linked session.");
  expect(root.errors).toStrictEqual([]);
  expect(child.errors).toStrictEqual([]);
  return {
    item,
    user: call.user,
    access: {
      rootListed: call.listed,
      invocationRead: call.read,
      laterRead: later.read,
      childListed: linked.listed,
      childRead: linked.read,
    },
  };
}

describe("Manual skill invocation in native Pi sessions", () => {
  test.each([
    { label: "normal invocation", message: "/skill:deploy inspect", args: "inspect" },
    { label: "bare invocation", message: "/skill:deploy", args: undefined },
    {
      label: "space before multiline arguments",
      message: "/skill:deploy \ninspect",
      args: "inspect",
    },
  ])("grants root and child reads after native expansion: $label", async ({ message, args }) => {
    const { item, user, access } = await invokeFromRpc(message);
    expect(parseSkillBlock(user)).toStrictEqual({
      name: "deploy",
      location: item.filePath,
      content: `References are relative to ${item.baseDir}.\n\n${skillBody}`,
      userMessage: args,
    });
    expect(access).toStrictEqual({
      rootListed: false,
      invocationRead: allowed,
      laterRead: allowed,
      childListed: true,
      childRead: allowed,
    });
  });

  test.each([
    { label: "leading space", message: " /skill:deploy inspect" },
    { label: "leading tab", message: "\t/skill:deploy inspect" },
    { label: "leading newline", message: "\n/skill:deploy inspect" },
    { label: "tab before arguments", message: "/skill:deploy\tinspect" },
    { label: "newline before arguments", message: "/skill:deploy\ninspect" },
  ])("does not grant access when Pi receives plain text: $label", async ({ message }) => {
    const { user, access } = await invokeFromRpc(message);
    expect(user).toBe(message);
    expect(access).toStrictEqual({
      rootListed: false,
      invocationRead: blocked,
      laterRead: blocked,
      childListed: false,
      childRead: blocked,
    });
  });
});
