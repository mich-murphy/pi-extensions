import { randomUUID } from "node:crypto";
import fs, { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import { lockSync } from "proper-lockfile";
import { errnoCode } from "../shared/errno.ts";
import { Refusal, SAVED_STATE, TEXT, reportText } from "./contract.ts";
import type {
  OwedMessage,
  RunOutcome,
  RunTranscript,
  SavedAgent,
  SavedState,
  WaitedAnswer,
} from "./contract.ts";

export type Settled = { state: SavedState; answers: ReadonlyMap<string, WaitedAnswer> };

const aborted: WaitedAnswer = { error: TEXT.endedWithoutAnswer("aborted") };
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(SAVED_STATE));

export const stateFile = (parentFile: string, owner: string) =>
  join(dirname(parentFile), "subagents", `${owner}.json`);

function read(file: string, owner: string): SavedState {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return { version: 1, owner, agents: [], messages: [] };
    }
    throw error;
  }
  const state = decode(raw);
  if (state.owner !== owner) {
    throw new Refusal(TEXT.noSession);
  }
  return state;
}

const notOurs = "not ours";

const disk = {
  lock: (file: string, onCompromised: () => void, isOurs: () => boolean) =>
    lockSync(`${file}#${randomUUID()}`, {
      lockfilePath: `${file}.lock`,
      realpath: false,
      onCompromised,
      fs: {
        ...fs,
        statSync(path: string) {
          if (!isOurs()) {
            throw Object.assign(new Error("The lock was replaced"), { code: "ENOENT" });
          }
          return fs.statSync(path);
        },
        rmdirSync(path: string) {
          if (isOurs()) {
            fs.rmdirSync(path);
          }
        },
      },
    }),
  stat: (path: string) => statSync(path, { throwIfNoEntry: false }),
  write(file: string, data: string) {
    writeFileSync(file, data);
  },
};

export function openStore(
  file: string,
  owner: string,
  lost: () => void,
  io: Partial<typeof disk> = {},
) {
  const { lock, stat, write } = { ...disk, ...io };
  let state: SavedState = { version: 1, owner, agents: [], messages: [] };
  let unlock: (() => void) | undefined;
  let mine: string | undefined;

  function folder() {
    const found = stat(`${file}.lock`);
    return found === undefined ? undefined : `${found.ino}:${found.birthtimeMs}`;
  }

  function lose() {
    mine = notOurs;
    if (unlock !== undefined) {
      unlock = undefined;
      lost();
    }
  }

  function owns() {
    if (unlock !== undefined && folder() !== mine) {
      lose();
    }
    return unlock !== undefined;
  }

  return {
    get: () => state,
    held: () => unlock !== undefined,
    owns,
    commit(next: SavedState) {
      if (!owns()) {
        throw new Refusal(TEXT.takenOver);
      }
      const temp = `${file}.tmp`;
      write(temp, `${JSON.stringify(next)}\n`);
      renameSync(temp, file);
      state = next;
    },
    claim() {
      mkdirSync(dirname(file), { recursive: true });
      mine = undefined;
      let free: () => void;
      try {
        free = lock(file, lose, () => mine === undefined || folder() === mine);
      } catch (error) {
        if (errnoCode(error) === "ELOCKED") {
          throw new Refusal(TEXT.heldElsewhere);
        }
        throw error;
      }
      try {
        mine = folder() ?? notOurs;
        state = read(file, owner);
      } catch (error) {
        free();
        throw error;
      }
      unlock = free;
    },
    release() {
      const free = unlock;
      unlock = undefined;
      free?.();
    },
  };
}

export const patchAgent = (
  state: SavedState,
  conversation: string,
  changes: Partial<SavedAgent>,
): SavedState => ({
  ...state,
  agents: state.agents.map((agent) =>
    agent.conversation === conversation ? { ...agent, ...changes } : agent,
  ),
});

export const owedTo = (state: SavedState, conversation: string) =>
  state.messages.filter(({ to }) => to.conversation === conversation);

export function claimRuns(state: SavedState): SavedState {
  const oldest = new Map<string, string>();
  const ready = new Set<string>();
  for (const { id, to, held, withdrawn } of state.messages) {
    if (withdrawn === true) {
      continue;
    }
    if (!oldest.has(to.conversation)) {
      oldest.set(to.conversation, id);
    }
    if (held !== true) {
      ready.add(to.conversation);
    }
  }
  const resumed = new Set<string>();
  const agents = state.agents.map((agent) => {
    const first = oldest.get(agent.conversation);
    if (
      agent.archived ||
      agent.run !== null ||
      first === undefined ||
      !ready.has(agent.conversation)
    ) {
      return agent;
    }
    resumed.add(agent.conversation);
    return { ...agent, run: { id: randomUUID(), first, stop: null } };
  });
  const messages = state.messages.map(({ held, ...message }) =>
    held === true && !resumed.has(message.to.conversation) ? { ...message, held } : message,
  );
  return { ...state, agents, messages };
}

function waited(reply: boolean, outcome: RunOutcome): WaitedAnswer {
  if (outcome.state !== "answered") {
    return { error: outcome.text };
  }
  if (!reply) {
    return { text: outcome.text };
  }
  return outcome.reply === undefined ? { error: TEXT.missingReply } : { result: outcome.reply };
}

type AnsweredPart = { outcome: RunOutcome; part: number };
type Resolution = AnsweredPart | "queue" | "hold" | "withdraw";
export type Ending = RunTranscript & {
  otherwise: RunOutcome;
  outstanding: ReadonlySet<string>;
};
type Candidate = { message: OwedMessage; outcome: RunOutcome; key: string };
const answerKey = (message: OwedMessage, part: number) =>
  JSON.stringify([message.from.conversation, part]);

function reports(agent: SavedAgent, candidates: ReadonlyArray<Candidate>, quiet: boolean) {
  const from = { kind: "subagent", conversation: agent.conversation, name: agent.name } as const;
  const reported = new Set<string>();
  return candidates.flatMap(({ message, outcome, key }): Array<OwedMessage> => {
    const stopped = outcome.state === "stopped" && outcome.cause !== "provider";
    const shared = stopped || outcome.state === "answered";
    if ((quiet && stopped) || (shared && reported.has(key))) {
      return [];
    }
    if (shared) {
      reported.add(key);
    }
    return [
      {
        id: `report:${message.id}`,
        from,
        to: message.from,
        text: reportText(from, outcome),
        answer: "none",
      },
    ];
  });
}

export function settleAgent(
  state: SavedState,
  agent: SavedAgent,
  options: {
    ending?: Ending;
    archive?: boolean;
    hold?: ReadonlySet<string> | undefined;
    recovering?: boolean;
  },
): Settled {
  const { ending, archive, hold, recovering } = options;
  const { run } = agent;
  const latest = ending?.ended === true ? ending.outcomes.at(-1) : ending?.otherwise;
  const firstFailed = latest?.state === "failed";
  const pending = run !== null && ending === undefined;
  const inbox = owedTo(state, agent.conversation);
  const first = inbox.find(({ id }) => id === run?.first);
  const failedReport =
    ending !== undefined && firstFailed && first?.answer === "none" && !ending.taken.has(first.id);
  const nextQuestion = failedReport
    ? inbox.find(
        ({ id, answer, withdrawn }) =>
          answer !== "none" &&
          withdrawn !== true &&
          ending.outstanding.has(id) &&
          !ending.taken.has(id),
      )?.id
    : undefined;
  const automatic = inbox.some((message) => {
    if (message.task?.archive !== true || message.withdrawn === true) {
      return false;
    }
    return typeof disposition(message, false) === "object";
  });
  const answers = new Map<string, WaitedAnswer>();
  const candidates: Array<Candidate> = [];
  const messages = state.messages.flatMap((message): Array<OwedMessage> => {
    if (message.to.conversation !== agent.conversation) {
      return [message];
    }
    const result = disposition(message, automatic);
    switch (result) {
      case "queue": {
        return [message];
      }
      case "hold": {
        return [{ ...message, held: true }];
      }
      case "withdraw": {
        if (pending) {
          return [{ ...message, withdrawn: true }];
        }
        if (message.answer === "wait") {
          answers.set(message.id, aborted);
        }
        return [];
      }
      default: {
        collectAnswer(message, result);
        return [];
      }
    }
  });
  const next = patchAgent(state, agent.conversation, {
    archived: agent.archived || archive === true || automatic,
    run: pending ? run : null,
    latestOutcome: latest ?? agent.latestOutcome,
  });
  return {
    state: {
      ...next,
      messages: [...messages, ...reports(agent, candidates, run?.stop === "quiet")],
    },
    answers,
  };

  function disposition(message: OwedMessage, autoArchive: boolean): Resolution {
    const result = established(message);
    if (result !== undefined) {
      return result;
    }
    if (message.answer !== "none" && (archive === true || message.withdrawn === true)) {
      return "withdraw";
    }
    if (message.held === true || hold?.has(message.id) === true) {
      return "hold";
    }
    if (message.answer === "none") {
      return failedReport && ending.outstanding.has(message.id) ? "hold" : "queue";
    }
    if (recovering === true) {
      return { outcome: { state: "failed", text: TEXT.interrupted }, part: -1 };
    }
    return autoArchive
      ? { outcome: { state: "failed", text: TEXT.archivedBeforeReading }, part: -1 }
      : "queue";
  }

  function established(message: OwedMessage): AnsweredPart | undefined {
    if (ending === undefined) {
      return undefined;
    }
    if (message.id === nextQuestion) {
      return { outcome: latest ?? ending.otherwise, part: -1 };
    }
    const failedFirst = firstFailed && message.id === run?.first && message.answer !== "none";
    const part = ending.taken.get(message.id) ?? (failedFirst ? 0 : undefined);
    if (part === undefined) {
      return undefined;
    }
    return message.task?.reply === true
      ? {
          outcome: latest ?? ending.otherwise,
          part: ending.outcomes.length - Number(ending.ended),
        }
      : { outcome: ending.outcomes[part] ?? ending.otherwise, part };
  }

  function collectAnswer(message: OwedMessage, { outcome, part }: AnsweredPart) {
    if (message.answer === "report") {
      candidates.push({ message, outcome, key: answerKey(message, part) });
    } else if (message.answer === "wait") {
      answers.set(message.id, waited(message.task?.reply === true, outcome));
    }
  }
}
