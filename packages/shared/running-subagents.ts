import { Schema } from "effect";

export const RUNNING_SUBAGENTS_CHANNEL = "running-subagents";

export const RUNNING_SUBAGENTS_NOTICE = Schema.Struct({ running: Schema.Number });

export type RunningSubagentsNotice = typeof RUNNING_SUBAGENTS_NOTICE.Type;
