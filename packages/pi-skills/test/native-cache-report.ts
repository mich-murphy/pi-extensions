import { writeFileSync } from "node:fs";
import { stdout } from "node:process";
import {
  collapseSystemMessages,
  getSystemMessageText,
  normalizeContext,
  renderSystemMessageUpdate,
} from "@earendil-works/pi-ai";
import type { Message, SystemMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { buildAgentRequest } from "../../pi-claude/agent-request.ts";

const renderingNames = ["midConvo", "collapsed", "claudeSdk"] as const;
export type RenderingName = (typeof renderingNames)[number];

export type Renderings = {
  midConvo: string;
  collapsed: string;
  claudeSdk: ReadonlyArray<string>;
};

export type RequestReuse = {
  chars: number;
  reused: number;
  previousChars: number;
  reusedBlocks?: number;
  previousBlocks?: number;
};

export type RenderingReport = {
  requests: number;
  totalChars: number;
  reusedChars: number;
  unreusedChars: number;
  reuseRatio: number;
  perRequest: ReadonlyArray<RequestReuse>;
};

export type ScenarioReport = {
  name: string;
  requests: number;
  systemPatches: number;
  patchChars: number;
  noteMessages: number;
  noteChars: number;
  compaction: string | null;
  renderings: Record<RenderingName, RenderingReport>;
};

export function patches(messages: ReadonlyArray<Message>): Array<SystemMessage> {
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

export function renderRequest(messages: Array<Message>): Renderings {
  const context = normalizeContext({ messages });
  return {
    midConvo: renderTranscript(context),
    collapsed: renderTranscript(collapseSystemMessages(context)),
    claudeSdk: buildAgentRequest(context).promptBlocks.map(({ text }) => text),
  };
}

function prefixLength<T>(left: ArrayLike<T>, right: ArrayLike<T>): number {
  let length = 0;
  while (length < left.length && length < right.length && left[length] === right[length]) {
    length++;
  }
  return length;
}

export function measure(snapshots: ReadonlyArray<string | ReadonlyArray<string>>): RenderingReport {
  const perRequest = snapshots.map((current, index): RequestReuse => {
    const previous = snapshots[index - 1];
    if (typeof current === "string") {
      const prior = typeof previous === "string" ? previous : "";
      return {
        chars: current.length,
        reused: prefixLength(prior, current),
        previousChars: prior.length,
      };
    }
    const chars = blockChars(current);
    if (previous === undefined || typeof previous === "string") {
      return { chars, reused: 0, previousChars: 0 };
    }
    const reusedBlocks = prefixLength(previous, current);
    return {
      chars,
      reused: blockChars(current.slice(0, reusedBlocks)),
      previousChars: blockChars(previous),
      reusedBlocks,
      previousBlocks: previous.length,
    };
  });
  const totalChars = perRequest.reduce((total, row) => total + row.chars, 0);
  const reusedChars = perRequest.reduce((total, row) => total + row.reused, 0);
  const laterChars = totalChars - (perRequest[0]?.chars ?? 0);
  return {
    requests: perRequest.length,
    totalChars,
    reusedChars,
    unreusedChars: totalChars - reusedChars,
    reuseRatio: laterChars === 0 ? 1 : reusedChars / laterChars,
    perRequest,
  };
}

function blockChars(blocks: ReadonlyArray<string>): number {
  return blocks.reduce((total, block) => total + block.length, 0);
}

export function scenarioReport(
  name: string,
  inputs: ReadonlyArray<Renderings>,
  lastMessages: ReadonlyArray<Message>,
  notes: ReadonlyArray<string>,
  compaction: string | null,
): ScenarioReport {
  const systemPatches = patches(lastMessages);
  return {
    name,
    requests: inputs.length,
    systemPatches: systemPatches.length,
    patchChars: blockChars(systemPatches.map((patch) => renderSystemMessageUpdate(patch))),
    noteMessages: notes.length,
    noteChars: blockChars(notes),
    compaction,
    renderings: {
      midConvo: measure(inputs.map(({ midConvo }) => midConvo)),
      collapsed: measure(inputs.map(({ collapsed }) => collapsed)),
      claudeSdk: measure(inputs.map(({ claudeSdk }) => claudeSdk)),
    },
  };
}

function meanToggle(reports: ReadonlyArray<ScenarioReport>, rendering: RenderingName): number {
  const rows = reports.filter(
    ({ name }) => name !== "a-steady" && name !== "k-toggle-before-first-prompt",
  );
  return (
    rows.reduce((sum, report) => sum + report.renderings[rendering].reuseRatio, 0) /
    Math.max(1, rows.length)
  );
}

function percent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

export function emitReport(
  reports: ReadonlyArray<ScenarioReport>,
  output: string | undefined,
  print: (report: string) => void = (report) => {
    stdout.write(report);
  },
): void {
  const toggleMeanReuse = {
    midConvo: meanToggle(reports, "midConvo"),
    collapsed: meanToggle(reports, "collapsed"),
    claudeSdk: meanToggle(reports, "claudeSdk"),
  };
  const rows = [
    "scenario\trendering\treq\tchars\treused\tunreused\treuse\tpatches\tpatchChars\tnotes\tnoteChars\tcompaction",
    ...reports.flatMap((report) =>
      renderingNames.map((name) => {
        const rendering = report.renderings[name];
        return [
          report.name,
          name,
          report.requests,
          rendering.totalChars,
          rendering.reusedChars,
          rendering.unreusedChars,
          percent(rendering.reuseRatio),
          report.systemPatches,
          report.patchChars,
          report.noteMessages,
          report.noteChars,
          report.compaction ?? "-",
        ].join("\t");
      }),
    ),
    ...renderingNames.map((name) =>
      ["mean-toggle", name, percent(toggleMeanReuse[name])].join("\t"),
    ),
  ];
  print(`${rows.join("\n")}\n`);
  if (output !== undefined && output !== "") {
    writeFileSync(
      output,
      `${JSON.stringify({ reports, summary: { toggleMeanReuse } }, null, 2)}\n`,
    );
  }
}
