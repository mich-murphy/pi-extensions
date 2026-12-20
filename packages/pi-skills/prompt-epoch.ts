import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { Option, Schema } from "effect";
import { sectionPreview } from "./prompt-filter";
import { isInPrompt, RESOURCE_SECTIONS, sectionRenders, skillReader } from "./prompt-view";
import type { PromptResource } from "./prompt-view";
import type { ResourcePath } from "./resource-path";
import { currentNoteText, noteView, toggleChanges, toggleNote } from "./toggle-note";
import type { ToggleChanges, ToggleNote } from "./toggle-note";

export type Epoch = "initial" | "model-change" | "frozen";

export type TranscriptMessage = { readonly role: string };

export type ModelRef = Pick<Model<Api>, "provider" | "id" | "compat">;

export type PromptSections = Readonly<Record<string, string | null>>;

const previewId = Schema.optionalKey(Schema.String);
const previewDetails = Schema.Struct({
  version: Schema.Literal(1),
  previewIds: Schema.Struct({ skill: previewId, instruction: previewId }),
});
const hasPreviews = Schema.is(previewDetails);

export type PromptSnapshot = {
  readonly epoch: Epoch;
  readonly sections: PromptSections;
  readonly view: ReadonlySet<ResourcePath>;
  readonly previousNote: ReturnType<typeof latestNote>;
};

export type ProjectedEntry = { readonly sourceEntry: { readonly type: string } };

export type SessionProjection = {
  readonly messages: ReadonlyArray<TranscriptMessage>;
  readonly entries: ReadonlyArray<ProjectedEntry>;
};

type Selection = { readonly provider: string; readonly modelId: string };

export function promptSnapshot(
  projection: SessionProjection,
  resources: ReadonlyArray<PromptResource>,
): PromptSnapshot {
  const { messages, entries } = projection;
  const system = getCurrentSystemMessage(messages);
  const sections = system?.sections ?? {};
  const note = latestNote(messages);

  return {
    epoch: system === undefined ? "initial" : laterEpoch(entries),
    sections,
    view: modelView(messages, sections, resources, note),
    previousNote: note,
  };
}

function latestNote(messages: ReadonlyArray<TranscriptMessage>) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined) {
      continue;
    }

    const visible = noteView(message);
    if (visible === undefined) {
      continue;
    }
    const text = "content" in message ? message.content : undefined;
    const content = typeof text === "string" ? currentNoteText(text) : null;

    const details = "details" in message ? message.details : undefined;
    const previews = hasPreviews(details) ? details.previewIds : undefined;
    return { index, visible, content, previews };
  }
  return undefined;
}

function laterEpoch(entries: ReadonlyArray<ProjectedEntry>): Epoch {
  const answer = entries.findLastIndex(({ sourceEntry }) => responseModel(sourceEntry) !== null);
  const response = entries[answer];
  if (response === undefined) {
    return "frozen";
  }

  const selected = latestSelection(entries, answer + 1);
  if (selected === undefined) {
    return "frozen";
  }

  const before = latestSelection(entries, 0, answer) ?? responseModel(response.sourceEntry);

  return before && !sameSelection(selected, before) ? "model-change" : "frozen";
}

function sameSelection(left: Selection, right: Selection): boolean {
  return left.provider === right.provider && left.modelId === right.modelId;
}

function latestSelection(
  entries: ReadonlyArray<ProjectedEntry>,
  start: number,
  end = entries.length,
): Selection | undefined {
  for (let position = end - 1; position >= start; position -= 1) {
    const entry = entries[position];
    const selected = entry === undefined ? undefined : modelChange(entry.sourceEntry);

    if (selected !== undefined) {
      return selected;
    }
  }

  return undefined;
}

const decodeSelection = Schema.decodeUnknownOption(
  Schema.Struct({ provider: Schema.String, modelId: Schema.String }),
);

const isAssistantMessage = Schema.is(Schema.Struct({ role: Schema.Literal("assistant") }));

function modelChange(entry: ProjectedEntry["sourceEntry"]): Selection | undefined {
  return entry.type === "model_change" ? Option.getOrUndefined(decodeSelection(entry)) : undefined;
}

function responseModel(entry: ProjectedEntry["sourceEntry"]): Selection | null | undefined {
  const message = "message" in entry ? entry.message : undefined;

  if (entry.type !== "message" || !isAssistantMessage(message)) {
    return null;
  }

  const provider = "provider" in message ? message.provider : undefined;
  const modelId = "model" in message ? message.model : undefined;

  return Option.getOrUndefined(decodeSelection({ provider, modelId }));
}

function modelView(
  messages: ReadonlyArray<TranscriptMessage>,
  sections: PromptSections,
  resources: ReadonlyArray<PromptResource>,
  note: ReturnType<typeof latestNote>,
): ReadonlySet<ResourcePath> {
  const override = (section: string) => {
    if (note === undefined) {
      return undefined;
    }

    for (let i = note.index + 1; i < messages.length; i += 1) {
      const message = messages[i];
      if (
        message?.role === "system" &&
        "sections" in message &&
        Schema.is(Schema.ObjectKeyword)(message.sections) &&
        Object.hasOwn(message.sections, section)
      ) {
        return undefined;
      }
    }
    return note.visible;
  };
  const overrides = {
    skill: override(RESOURCE_SECTIONS.skill),
    instruction: override(RESOURCE_SECTIONS.instruction),
  };
  const visible = resources.filter(
    (resource) => overrides[resource.kind]?.has(resource.id) ?? isInPrompt(sections, resource),
  );

  return new Set(visible.map(({ id }) => id));
}

export type PromptPlanInput = PromptSnapshot & {
  readonly refreshSkills: boolean;
  readonly resources: ReadonlyArray<PromptResource>;
  readonly desiredHidden: ReadonlySet<ResourcePath> | undefined;
  readonly options: BuildSystemPromptOptions;
};

export type PromptPlan = {
  readonly hidden: ReadonlySet<ResourcePath>;
  readonly changes: ToggleChanges;
  readonly note: ToggleNote | undefined;
};

const NO_CHANGES: ToggleChanges = { enabled: [], disabled: [] };

export function planPrompt(input: PromptPlanInput): PromptPlan {
  const { epoch, desiredHidden, resources, previousNote, options } = input;

  if (epoch === "initial") {
    return { hidden: desiredHidden ?? new Set(), changes: NO_CHANGES, note: undefined };
  }

  if (desiredHidden === undefined) {
    return { hidden: notInPrompt(input), changes: NO_CHANGES, note: undefined };
  }

  const visible = (hidden: ReadonlySet<ResourcePath>) =>
    new Set(resources.filter(({ id }) => !hidden.has(id)).map(({ id }) => id));
  const desiredVisible = visible(desiredHidden);
  const hidden = epoch === "frozen" ? frozenHidden(input, desiredHidden) : desiredHidden;
  const listed = visible(hidden);
  preserveAuthoredAdvice(input, listed, desiredVisible);
  const changes = toggleChanges(resources, listed, desiredVisible);

  const overrides = [...changes.enabled, ...changes.disabled];

  if (previousNote === undefined && overrides.length === 0) {
    return { hidden, changes, note: undefined };
  }

  const previews = [...new Set(overrides.map(({ kind }) => kind))].map((kind) =>
    sectionPreview(
      options,
      hidden,
      kind,
      input.sections[RESOURCE_SECTIONS[kind]] ?? null,
      previousNote?.previews?.[kind],
    ),
  );
  const next = toggleNote(changes, desiredVisible, skillReader(options));
  const needsNote =
    next.content !== previousNote?.content ||
    overrides.some(({ id }) => input.view.has(id) !== desiredVisible.has(id)) ||
    previews.some(({ changed }) => changed);

  if (!needsNote || previews.length === 0) {
    return { hidden, changes, note: needsNote ? next : undefined };
  }

  const previewIds = Object.fromEntries(previews.map(({ kind, id }) => [kind, id]));
  return { hidden, changes, note: { ...next, details: { ...next.details, previewIds } } };
}

function canRefresh(input: PromptPlanInput, kind: PromptResource["kind"]): boolean {
  return input.epoch === "model-change" || (input.refreshSkills && kind === "skill");
}

function preserveAuthoredAdvice(
  input: PromptPlanInput,
  listed: Set<ResourcePath>,
  desired: Set<ResourcePath>,
): void {
  for (const resource of input.resources) {
    const { id, kind } = resource;
    const key = RESOURCE_SECTIONS[kind];
    const body = input.options.sections?.[key];
    if (body === undefined || body === "" || !canRefresh(input, kind)) {
      continue;
    }
    if (
      sectionRenders(body, resource) ||
      (!desired.has(id) && isInPrompt(input.sections, resource))
    ) {
      listed.add(id);
      continue;
    }
    listed.delete(id);
    if (
      input.sections[key] !== `<${key}>\n${body}\n</${key}>` ||
      !input.view.has(id) ||
      !sectionRenders(input.previousNote?.content ?? "", resource)
    ) {
      desired.delete(id);
    }
  }
}

function notInPrompt(input: PromptPlanInput): Set<ResourcePath> {
  return new Set(
    input.resources.filter((resource) => !isInPrompt(input.sections, resource)).map(({ id }) => id),
  );
}

function frozenHidden(
  input: PromptPlanInput,
  desiredHidden: ReadonlySet<ResourcePath>,
): ReadonlySet<ResourcePath> {
  const hidden = new Set(desiredHidden);
  for (const resource of input.resources) {
    if (canRefresh(input, resource.kind)) {
      continue;
    }
    if (isInPrompt(input.sections, resource)) {
      hidden.delete(resource.id);
    } else {
      hidden.add(resource.id);
    }
  }
  return hidden;
}
