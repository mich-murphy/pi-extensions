import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Option, Schema } from "effect";
import { isInPrompt, RESOURCE_SECTIONS } from "./prompt-view";
import type { PromptResource, SkillReader } from "./prompt-view";
import type { ResourcePath } from "./resource-path";
import { noteView, toggleChanges, toggleNote } from "./toggle-note";
import type { ToggleChanges, ToggleNote } from "./toggle-note";

export type Epoch = "initial" | "model-change" | "frozen";

export type TranscriptMessage = { readonly role: string };

export type ModelRef = Pick<Model<Api>, "provider" | "id" | "compat">;

export type PromptSections = Readonly<Record<string, string | null>>;

export type PromptSnapshot = {
  readonly epoch: Epoch;
  readonly sections: PromptSections;
  readonly view: ReadonlySet<ResourcePath>;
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

  return {
    epoch: system === undefined ? "initial" : laterEpoch(entries),
    sections,
    view: modelView(messages, sections, resources),
  };
}

function laterEpoch(entries: ReadonlyArray<ProjectedEntry>): Epoch {
  const answer = entries.findLastIndex(({ sourceEntry }) => responseModel(sourceEntry) !== null);
  const response = entries[answer];
  const selected = latestSelection(entries.slice(answer + 1));

  if (response === undefined || selected === undefined) {
    return "frozen";
  }

  const before = latestSelection(entries.slice(0, answer)) ?? responseModel(response.sourceEntry);

  return before && !sameSelection(selected, before) ? "model-change" : "frozen";
}

function sameSelection(left: Selection, right: Selection): boolean {
  return left.provider === right.provider && left.modelId === right.modelId;
}

function latestSelection(entries: ReadonlyArray<ProjectedEntry>): Selection | undefined {
  return entries
    .map(({ sourceEntry }) => modelChange(sourceEntry))
    .findLast((selection) => selection !== undefined);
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
): ReadonlySet<ResourcePath> {
  const noteIndex = messages.findLastIndex((message) => noteView(message) !== undefined);
  const latest = messages[noteIndex];
  const note = latest === undefined ? undefined : noteView(latest);

  const visible = resources.filter((resource) =>
    note !== undefined && noteIndex > lastSetting(messages, RESOURCE_SECTIONS[resource.kind])
      ? note.has(resource.id)
      : isInPrompt(sections, resource),
  );

  return new Set(visible.map(({ id }) => id));
}

function lastSetting(messages: ReadonlyArray<TranscriptMessage>, section: string): number {
  return messages.findLastIndex((message) => {
    if (message.role !== "system" || !("sections" in message)) {
      return false;
    }

    const { sections } = message;

    return Schema.is(Schema.ObjectKeyword)(sections) && Object.hasOwn(sections, section);
  });
}

export type PromptPlanInput = PromptSnapshot & {
  readonly refreshSkills?: boolean;
  readonly resources: ReadonlyArray<PromptResource>;
  readonly desiredHidden: ReadonlySet<ResourcePath> | undefined;
  readonly reader: SkillReader;
};

export type PromptPlan = {
  readonly hidden: ReadonlySet<ResourcePath>;
  readonly changes: ToggleChanges;
  readonly note: ToggleNote | undefined;
};

const NO_CHANGES: ToggleChanges = { enabled: [], disabled: [] };

export function planPrompt(input: PromptPlanInput): PromptPlan {
  const { epoch, desiredHidden, resources } = input;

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
  const changes = toggleChanges(resources, listed, desiredVisible);

  return {
    hidden,
    changes,
    note: toggleNote({
      resources,
      ...viewAfterPatch(input, listed),
      desired: desiredVisible,
      changes,
      reader: input.reader,
    }),
  };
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
    if (input.refreshSkills === true && resource.kind === "skill") {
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

function viewAfterPatch(input: PromptPlanInput, listed: ReadonlySet<ResourcePath>) {
  const patched = new Set(
    input.resources
      .filter((resource) => isInPrompt(input.sections, resource) !== listed.has(resource.id))
      .map(({ kind }) => kind),
  );

  const resetSkillOverride =
    input.refreshSkills === true &&
    patched.has("skill") &&
    input.resources.some(
      (resource) =>
        resource.kind === "skill" &&
        input.view.has(resource.id) !== isInPrompt(input.sections, resource),
    );

  const view = new Set(
    input.resources
      .filter(({ id, kind }) => (patched.has(kind) ? listed : input.view).has(id))
      .map(({ id }) => id),
  );
  return { view, resetSkillOverride };
}
