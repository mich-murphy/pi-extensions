import type {
  ExtensionUIContext,
  ExtensionContext,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { Component, KeybindingsManager } from "@earendil-works/pi-tui";
import { Text, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { RUNNING_SUBAGENTS_CHANNEL } from "../shared/running-subagents.ts";
import type { RunningSubagentsNotice } from "../shared/running-subagents.ts";
import type { SavedAgent } from "./contract.ts";
import { agentState } from "./tools.ts";

export const REPORT_TYPE = "pi-subagents-report";

export const STATUS_KEY = "pi-subagents";

const plain = (value: string) =>
  stripTerminalSequences(value).replaceAll(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ");

export function registerReport(pi: ExtensionAPI) {
  pi.registerMessageRenderer(REPORT_TYPE, (message) => {
    if (typeof message.content !== "string") {
      return undefined;
    }
    const boundary = message.content.indexOf("/>\n");
    const content = boundary < 0 ? message.content : message.content.slice(boundary + 3);
    const sender = /\bname="(?<name>[^"]*)"/u.exec(message.content)?.groups?.name ?? "";
    return new Text(`${plain(sender)} · Subagents\n${stripTerminalSequences(content)}`, 0, 0);
  });
}

export function status(
  { pi, ctx }: { pi: Pick<ExtensionAPI, "events">; ctx: ExtensionContext },
  agents: ReadonlyArray<SavedAgent>,
) {
  const active = agents.filter(({ archived }) => !archived);
  const running = active.filter((agent) => agentState(agent) === "working").length;
  const failed = active.filter((agent) => agentState(agent) === "failed").length;
  const inactive = active.length - running - failed;
  pi.events.emit(RUNNING_SUBAGENTS_CHANNEL, { running } satisfies RunningSubagentsNotice);
  ctx.ui.setStatus(
    STATUS_KEY,
    active.length === 0
      ? undefined
      : `Subagents · ${running} running · ${failed} failed · ${inactive} inactive`,
  );
}

export type Controls = {
  list: () => ReadonlyArray<SavedAgent>;
  sendFromView: (conversation: string, message: string) => void;
  stopFromView: (conversation: string, archive: boolean) => Promise<void>;
  restoreFromView: (conversation: string) => void;
};

function group(agent: SavedAgent) {
  if (agent.archived) {
    return "Archived";
  }
  const state = agentState(agent);
  if (state === "working") {
    return "Running";
  }
  return state === "failed" ? "Failed" : "Inactive";
}

function picker(
  agents: ReadonlyArray<SavedAgent>,
  requestRender: () => void,
  keys: KeybindingsManager,
  done: (agent: SavedAgent | undefined) => void,
) {
  const rows = ["Failed", "Running", "Inactive", "Archived"].flatMap((label) =>
    agents.flatMap((agent) => (group(agent) === label ? [{ agent, label }] : [])),
  );
  let cursor = 0;
  const hint = (["up", "down", "confirm", "cancel"] as const)
    .map((action) => `${keys.getKeys(`tui.select.${action}`).join("/")} ${action}`)
    .join(" · ");
  return {
    invalidate: () => undefined,
    render(width: number) {
      const start = Math.max(0, Math.min(cursor - 4, rows.length - 9));
      const visible = rows.slice(start, start + 9).map(({ agent, label }, index) => {
        const marker = start + index === cursor ? "›" : " ";
        return `${marker} ${label} · ${plain(agent.name)} · ${plain(`${agent.model.provider}/${agent.model.model}`)}`;
      });
      return ["Subagents", ...visible, hint].map((row) => truncateToWidth(row, width));
    },
    handleInput(data: string) {
      if (keys.matches(data, "tui.select.cancel")) {
        done(undefined);
      } else if (keys.matches(data, "tui.select.confirm")) {
        done(rows[cursor]?.agent);
      } else if (keys.matches(data, "tui.select.up")) {
        cursor = Math.max(0, cursor - 1);
      } else if (keys.matches(data, "tui.select.down")) {
        cursor = Math.min(rows.length - 1, cursor + 1);
      }
      requestRender();
    },
  };
}

export type MenuUI = Pick<ExtensionUIContext, "notify" | "select" | "input"> & {
  custom: (
    build: (
      tui: { requestRender: () => void },
      theme: unknown,
      keys: KeybindingsManager,
      done: (agent: SavedAgent | undefined) => void,
    ) => Component & { handleInput: (data: string) => void },
  ) => Promise<SavedAgent | undefined>;
};

export async function showSubagents(ui: MenuUI, controls: Controls) {
  const agents = controls.list();
  if (agents.length === 0) {
    ui.notify("No subagents in this session.", "info");
    return;
  }
  const agent = await ui.custom((tui, _theme, keys, done) =>
    picker(
      agents,
      () => {
        tui.requestRender();
      },
      keys,
      done,
    ),
  );
  if (agent === undefined) {
    return;
  }
  const name = plain(agent.name);
  const action = await ui.select(
    name,
    agent.archived ? ["Restore"] : ["Message", "Stop", "Archive"],
  );
  if (action === "Restore") {
    controls.restoreFromView(agent.conversation);
  } else if (action === "Stop" || action === "Archive") {
    await controls.stopFromView(agent.conversation, action === "Archive");
  } else if (action === "Message") {
    const message = await ui.input(`Message ${name} as main, which also gets the answer`);
    if (message !== undefined && message.length > 0) {
      controls.sendFromView(agent.conversation, message);
    }
  }
}
