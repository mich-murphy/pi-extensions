import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { isOneOf } from "../../../shared/is-one-of.ts";
import { ledgerPath, readLedger } from "../../ledger.ts";
import { selectCandidate } from "../../triage-select.ts";
import { writeSeed } from "./feedback-ledger.ts";
import { LEDGER_COMMAND, ORACLE, SEEDS } from "./feedback-prompts.ts";
import type { Seed } from "./feedback-prompts.ts";

const TOGGLE_TYPE = "pi-feedback-toggle";
const FEEDBACK_NOTE_TYPE = "feedback-report";
const POLL_MS = 25;
const QUIET_MS = 1000;
const TRIGGER_TYPES: ReadonlySet<string> = new Set([TOGGLE_TYPE, FEEDBACK_NOTE_TYPE]);

type Oracle = {
  selected: boolean;
  generation: number;
  busy: boolean;
  pending: boolean;
  unread: boolean;
};

type Entries = ExtensionContext["sessionManager"];

function isTrigger(entry: SessionEntry): boolean {
  return entry.type === "custom" && TRIGGER_TYPES.has(entry.customType);
}

function triggerCount(manager: Entries): number {
  return manager.getEntries().filter((entry) => isTrigger(entry)).length;
}

function toggleData(entry: SessionEntry): { sessionId?: unknown; enabled?: unknown } | undefined {
  if (entry.type !== "custom" || entry.customType !== TOGGLE_TYPE) {
    return undefined;
  }

  const data: unknown = entry.data;

  return typeof data === "object" && data !== null ? data : undefined;
}

function savedRecording(manager: Entries): boolean {
  const id = manager.getSessionId();
  const saved = manager
    .getEntries()
    .map((entry) => toggleData(entry))
    .findLast((data) => data?.sessionId === id);

  return saved === undefined || saved.enabled === true;
}

function noRepaint(): void {
  return undefined;
}

function isSeed(value: string): value is Seed {
  return isOneOf(SEEDS, value);
}

function oracleLine(oracle: Oracle, recording: boolean): string {
  const expected = recording && oracle.selected ? "shown" : "hidden";
  const settled = oracle.busy || oracle.pending ? "pending" : "settled";
  const unread = oracle.unread ? " unread" : "";

  return `${ORACLE} ${expected} recording=${recording ? "on" : "off"} ${settled} gen=${oracle.generation}${unread}`;
}

export default function feedbackProbe(pi: ExtensionAPI): void {
  const ledger = ledgerPath(getAgentDir());
  const oracle: Oracle = {
    selected: false,
    generation: 0,
    busy: false,
    pending: true,
    unread: false,
  };
  let manager: Entries | undefined;
  let repaint = noRepaint;
  let triggers = 0;
  let requested = 0;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;

  const activity = (): void => {
    oracle.pending = true;
    clearTimeout(quiet);
    quiet = setTimeout(() => {
      oracle.pending = false;
      repaint();
    }, QUIET_MS);
    repaint();
  };

  const snapshot = async (): Promise<void> => {
    requested += 1;
    const mine = requested;
    activity();
    let selected = false;
    let unread = false;

    try {
      const read = await readLedger(ledger);
      selected = selectCandidate(read.events) !== undefined;
    } catch {
      unread = true;
    }

    if (mine === requested) {
      oracle.selected = selected;
      oracle.unread = unread;
      oracle.generation += 1;
      activity();
    }
  };

  const watchTriggers = (): void => {
    const seen = manager === undefined ? triggers : triggerCount(manager);

    if (seen !== triggers) {
      triggers = seen;
      void snapshot();
    }
  };

  const busy = (value: boolean) => (): void => {
    oracle.busy = value;
    activity();
  };

  pi.on("session_start", (_event, ctx) => {
    const sessions = ctx.sessionManager;
    manager = sessions;
    triggers = triggerCount(sessions);
    ctx.ui.setWidget(
      ORACLE,
      (tui) => {
        repaint = () => {
          tui.requestRender();
        };

        return {
          render: () => [oracleLine(oracle, savedRecording(sessions))],
          invalidate: () => undefined,
        };
      },
      { placement: "belowEditor" },
    );
    ctx.ui.onTerminalInput((data) => {
      if (data.includes("\r")) {
        activity();
      }

      return undefined;
    });
    poll = setInterval(watchTriggers, POLL_MS);
    void snapshot();
  });

  pi.on("session_shutdown", () => {
    clearInterval(poll);
    clearTimeout(quiet);
    manager = undefined;
    repaint = noRepaint;
  });

  pi.on("agent_start", busy(true));
  pi.on("agent_settled", busy(false));
  pi.on("session_before_compact", busy(true));
  pi.on("session_compact_failed", busy(false));
  pi.on("session_compact", () => {
    oracle.busy = false;
    void snapshot();
  });

  pi.registerCommand(LEDGER_COMMAND, {
    description: "Replace the feedback ledger with a Bombadil seed, as another process would",
    handler: async (args, command) => {
      const seed = args.trim();

      if (isSeed(seed)) {
        writeSeed(ledger, seed);
        command.ui.notify(`Ledger replaced with seed ${seed}`, "info");
      } else {
        command.ui.notify(`Unknown seed ${seed}`, "warning");
      }
    },
  });
}
