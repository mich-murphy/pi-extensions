import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { errnoCode } from "../shared/errno.ts";
import {
  CHILD_MESSAGE_ID,
  CHILD_RPC,
  MissingTranscript,
  RUN_ENTRY,
  RUN_RECORD,
  TEXT,
} from "./contract.ts";
import type { ChildSessions, RunOutcome } from "./contract.ts";

const json = (value: unknown) => `${JSON.stringify(value)}\n`;
const entry = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal("custom"),
        customType: Schema.Literal(RUN_ENTRY),
        data: RUN_RECORD,
      }),
      Schema.Struct({
        type: Schema.Literal("custom_message"),
        customType: Schema.Literal(CHILD_RPC.messageCommand),
        details: CHILD_MESSAGE_ID,
      }),
      Schema.Struct({
        type: Schema.Literal("message"),
        message: Schema.Struct({ role: Schema.Literal("user") }),
      }),
    ]),
  ),
);

function lines(file: string): Array<string> {
  try {
    return readFileSync(file, "utf8").split("\n");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return [];
    }
    throw error;
  }
}

function* transcript(file: string) {
  for (const line of lines(file)) {
    const decoded = entry(line);
    if (decoded._tag === "Some") {
      yield decoded.value;
    }
  }
}

function* runEntries(file: string, run: string) {
  let started = false;
  for (const value of transcript(file)) {
    if (value.type === "custom") {
      const record = value.data;
      if (record.run !== run) {
        continue;
      }
      if (record.state === "started") {
        started = true;
      } else if (started) {
        yield { type: "outcome" as const, record };
      }
    } else if (started) {
      yield value;
    }
  }
}

export const childSessions: ChildSessions = {
  async create({ parentSession, parentSessionFile, cwd, context, forkBeforeEntryId }) {
    const conversation = randomUUID();
    const dir = join(dirname(parentSessionFile), "subagents");
    const sessionFile = join(dir, `${conversation}.jsonl`);
    const header = {
      type: "session",
      version: CURRENT_SESSION_VERSION,
      id: conversation,
      timestamp: new Date().toISOString(),
      cwd,
      parentSession,
    };
    const branch =
      context === "fork" && forkBeforeEntryId !== undefined
        ? SessionManager.open(parentSessionFile, dir).getBranch(forkBeforeEntryId)
        : [];
    if (context === "fork" && forkBeforeEntryId !== undefined && branch.length === 0) {
      throw new Error(`No parent entry ${forkBeforeEntryId} to fork`);
    }
    await mkdir(dir, { recursive: true });
    await writeFile(sessionFile, json(header) + branch.map((item) => json(item)).join(""), {
      flag: "wx",
    });
    return { conversation, sessionFile };
  },

  async relocate(agent, cwd) {
    const session = SessionManager.open(agent.sessionFile, dirname(agent.sessionFile));
    const header = session.getHeader();
    if (!header || header.id !== agent.conversation) {
      throw new MissingTranscript(TEXT.transcriptMissing(agent.name));
    }
    if (header.cwd === cwd) {
      return { conversation: agent.conversation, sessionFile: agent.sessionFile };
    }
    const sessionFile = join(dirname(agent.sessionFile), `${randomUUID()}.jsonl`);
    const contents =
      json({ ...header, cwd }) +
      session
        .getEntries()
        .map((item) => json(item))
        .join("");
    await writeFile(sessionFile, contents, { flag: "wx" });
    return { conversation: agent.conversation, sessionFile };
  },

  readRun(sessionFile, run, first) {
    const taken = new Map<string, number>();
    const outcomes: Array<RunOutcome> = [];
    for (const value of runEntries(sessionFile, run)) {
      if (value.type === "outcome") {
        outcomes.push(value.record.outcome);
        if (value.record.state !== "answered") {
          return { taken, outcomes, ended: true };
        }
      } else {
        const id = value.type === "message" ? first : value.details.id;
        taken.set(id, taken.get(id) ?? outcomes.length);
      }
    }
    return { taken, outcomes, ended: false };
  },
};
