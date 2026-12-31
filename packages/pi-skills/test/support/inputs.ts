import { basename, dirname } from "node:path";
import type { AssistantMessage, SystemMessage, UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type {
  BuildSystemPromptOptions,
  NewSessionOptions,
  SessionEntry,
  SessionProjection,
  Skill,
  SourceInfo,
} from "@earendil-works/pi-coding-agent";
import type { CustomMessage } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/messages.js";

export type SkillFields = Partial<
  Pick<Skill, "name" | "description" | "disableModelInvocation">
> & {
  sourceInfo?: Partial<SourceInfo>;
};

export function skill(filePath: string, fields: SkillFields = {}): Skill {
  const baseDir = dirname(filePath);
  const name = fields.name ?? basename(baseDir);
  return {
    name,
    description: fields.description ?? `Fixture for ${name}`,
    disableModelInvocation: fields.disableModelInvocation ?? false,
    filePath,
    baseDir,
    sourceInfo: {
      path: filePath,
      source: "local",
      scope: "project",
      origin: "top-level",
      baseDir,
      ...fields.sourceInfo,
    },
  };
}

export function promptOptions(
  cwd: string,
  fields: Omit<BuildSystemPromptOptions, "cwd"> = {},
): BuildSystemPromptOptions {
  return { cwd, ...fields };
}

export function systemMessage(
  sections: NonNullable<SystemMessage["sections"]>,
  fields: Partial<Omit<SystemMessage, "role" | "sections">> = {},
): SystemMessage {
  return { role: "system", content: "", timestamp: 0, sections, ...fields };
}

export function userMessage(content: UserMessage["content"]): UserMessage {
  return { role: "user", content, timestamp: 0 };
}

export function assistantMessage(
  fields: Partial<Omit<AssistantMessage, "role">> = {},
): AssistantMessage {
  return {
    role: "assistant",
    api: "scripted-skills",
    provider: "skills-e2e",
    model: "scripted",
    content: [{ type: "text", text: "Fixture answer." }],
    timestamp: 0,
    stopReason: "stop",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...fields,
  };
}

export function customMessage(
  customType: string,
  details: unknown,
  content = "Fixture note.",
): CustomMessage {
  return { role: "custom", customType, content, details, display: false, timestamp: 0 };
}

export type EntryDraft<T = SessionEntry> = T extends SessionEntry
  ? Omit<T, "id" | "parentId" | "timestamp">
  : never;

function sessionEntries(...drafts: ReadonlyArray<EntryDraft>): Array<SessionEntry> {
  return drafts.map((draft, i) => ({
    ...draft,
    id: `entry-${i}`,
    parentId: i === 0 ? null : `entry-${i - 1}`,
    timestamp: "2000-01-01T00:00:00.000Z",
  }));
}

export function sessionManager(
  cwd: string,
  options: NewSessionOptions = {},
  entries: ReadonlyArray<SessionEntry> = [],
): SessionManager {
  return SessionManager.inMemory(cwd, options, [...entries]);
}

export function projection(cwd: string, ...drafts: ReadonlyArray<EntryDraft>): SessionProjection {
  return sessionManager(cwd, {}, sessionEntries(...drafts)).buildSessionProjection();
}
