import { TEXT } from "../../contract.ts";
import type { RunOutcome } from "../../contract.ts";
import type { RunScript } from "./convert.ts";

export const scriptsKey = "SUBAGENTS_REPLAY_SCRIPT";
export const stopMarker = "Replay scripted stop";
export const marker = (id: number) => `[replay:${id}]`;
export const replayId = (text: string) =>
  Number(/\[replay:(?<id>\d+)\]/u.exec(text)?.groups?.id ?? Number.NaN);
export const resultOf = (id: number, chars: number) => `[run:${id}]${"y".repeat(chars)}`;

export function outcomeOf(id: number, script?: RunScript): RunOutcome {
  const text = resultOf(id, script?.resultChars ?? 0);
  const status = script?.status ?? "completed";
  switch (status) {
    case "stopped": {
      return { state: "stopped", text: TEXT.userStopped };
    }
    case "completed": {
      break;
    }
    case "aborted":
    case "error": {
      return { state: "failed", text: TEXT.failed("child Pi request failed", text) };
    }
  }
  return { state: "answered", text };
}
