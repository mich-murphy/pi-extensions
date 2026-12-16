import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { Option, Schema } from "effect";
import { errnoCode } from "../shared/errno.ts";

const Holder = Schema.Struct({
  pid: Schema.Number,
  host: Schema.String,
  startedAt: Schema.String,
  command: Schema.Literals(["run", "sync"]),
});

export type Holder = typeof Holder.Type;

type Seen = { readonly text: string; readonly holder: Holder | undefined };

const decodeHolder = Schema.decodeUnknownOption(Schema.fromJsonString(Holder));

const ATTEMPTS = 3;

class TriageBusy extends Error {
  readonly _tag = "TriageBusy" as const;
}

export function isTriageBusy(error: unknown): error is Error {
  return (
    typeof error === "object" && error !== null && "_tag" in error && error._tag === "TriageBusy"
  );
}

function commandName(holder: Holder): string {
  return holder.command === "sync" ? "pi-feedback triage sync" : "pi-feedback triage";
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return errnoCode(error) !== "ESRCH";
  }
}

async function readHolder(file: string): Promise<Seen | undefined> {
  try {
    const text = await readFile(file, "utf8");

    return { text, holder: Option.getOrUndefined(decodeHolder(text)) };
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }

    throw error;
  }
}

async function linked(draft: string, file: string): Promise<boolean> {
  try {
    await link(draft, file);

    return true;
  } catch (error) {
    if (errnoCode(error) === "EEXIST") {
      return false;
    }

    throw error;
  }
}

function staleHolder(file: string, seen: Seen): Holder {
  const { holder } = seen;

  if (holder === undefined) {
    throw new TriageBusy(
      `The triage lock ${file} can't be read. Remove it if no triage command is running.`,
    );
  }

  if (holder.host !== hostname()) {
    throw new TriageBusy(
      `${commandName(holder)} holds the triage lock on ${holder.host} (pid ${String(holder.pid)}, started ${holder.startedAt}). Remove ${file} if that process has ended.`,
    );
  }

  if (isAlive(holder.pid)) {
    throw new TriageBusy(
      `Another triage command is running: ${commandName(holder)}, pid ${String(holder.pid)}, started ${holder.startedAt}. Wait for it to finish, or remove ${file} if that process isn't triage.`,
    );
  }

  return holder;
}

async function takeOver(file: string, seen: Seen, holder: Holder): Promise<void> {
  const claim = `${file}.${String(holder.pid)}-${String(Date.parse(holder.startedAt))}.takeover`;

  try {
    await writeFile(claim, `${String(process.pid)}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (errnoCode(error) === "EEXIST") {
      return;
    }

    throw error;
  }

  try {
    const current = await readHolder(file);

    if (current?.text === seen.text) {
      await unlink(file);
    }
  } finally {
    await unlink(claim);
  }
}

async function acquire(
  file: string,
  draft: string,
  out: (text: string) => void,
  attempt: number,
): Promise<void> {
  if (await linked(draft, file)) {
    return;
  }

  const seen = await readHolder(file);

  if (seen !== undefined) {
    const holder = staleHolder(file, seen);

    if (attempt >= ATTEMPTS) {
      throw new TriageBusy(
        `Another process is taking over the triage lock from pid ${String(holder.pid)}, which has ended. If none is, remove ${file}.`,
      );
    }

    await takeOver(file, seen, holder);
    out(
      `Took over the triage lock from ${commandName(holder)}, pid ${String(holder.pid)}, started ${holder.startedAt}, which has ended.\n`,
    );
  }

  await acquire(file, draft, out, attempt + 1);
}

async function release(file: string, text: string): Promise<void> {
  const current = await readHolder(file);

  if (current?.text === text) {
    await unlink(file);
  }
}

export async function withTriageLock<A>(
  ledger: string,
  command: Holder["command"],
  out: (text: string) => void,
  body: () => Promise<A>,
): Promise<A> {
  const file = join(dirname(ledger), "triage.lock");
  const holder: Holder = {
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
    command,
  };
  const text = `${JSON.stringify(holder)}\n`;
  const draft = `${file}.${randomUUID()}.draft`;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(draft, text, { flag: "wx", mode: 0o600 });

  try {
    await acquire(file, draft, out, 1);
  } finally {
    await unlink(draft);
  }

  try {
    return await body();
  } finally {
    await release(file, text);
  }
}
