import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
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

type Seen = {
  readonly text: string;
  readonly holder: Holder | undefined;
  readonly mtimeMs: number;
};

const decodeHolder = Schema.decodeUnknownOption(Schema.fromJsonString(Holder));

const ATTEMPTS = 3;
const HEARTBEAT = 30_000;
const STALE_AFTER = 4 * HEARTBEAT;
const CLAIM_STALE_AFTER = 60_000;
const STALE_TEXT = `${String(STALE_AFTER / 60_000)} minutes`;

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

function described(holder: Holder): string {
  return `${commandName(holder)}, pid ${String(holder.pid)}, started ${holder.startedAt}`;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return errnoCode(error) !== "ESRCH";
  }
}

async function removeIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      throw error;
    }
  }
}

async function readHolder(file: string): Promise<Seen | undefined> {
  try {
    const text = await readFile(file, "utf8");
    const { mtimeMs } = await stat(file);

    return { text, holder: Option.getOrUndefined(decodeHolder(text)), mtimeMs };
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

function staleNotice(holder: Holder | undefined): string {
  return holder === undefined
    ? `Took over an unreadable triage lock unchanged for ${STALE_TEXT}.\n`
    : `Took over the triage lock from ${described(holder)}, whose lock wasn't refreshed for ${STALE_TEXT}.\n`;
}

function takeoverNotice(file: string, seen: Seen): string {
  const { holder } = seen;

  if (Date.now() - seen.mtimeMs >= STALE_AFTER) {
    return staleNotice(holder);
  }

  if (holder === undefined) {
    throw new TriageBusy(
      `The triage lock ${file} can't be read. It is taken over once it has gone ${STALE_TEXT} without a change.`,
    );
  }

  if (holder.host !== hostname()) {
    throw new TriageBusy(
      `${commandName(holder)} holds the triage lock on ${holder.host} (pid ${String(holder.pid)}, started ${holder.startedAt}). It is taken over if it isn't refreshed for ${STALE_TEXT}.`,
    );
  }

  if (isAlive(holder.pid)) {
    throw new TriageBusy(
      `Another triage command is running: ${described(holder)}. Wait for it to finish.`,
    );
  }

  return `Took over the triage lock from ${described(holder)}, which has ended.\n`;
}

function claimPath(file: string, seen: Seen): string {
  const key =
    seen.holder === undefined
      ? createHash("sha256").update(seen.text).digest("hex").slice(0, 16)
      : `${String(seen.holder.pid)}-${String(Date.parse(seen.holder.startedAt))}`;

  return `${file}.${key}.takeover`;
}

async function claimIsStale(claim: string): Promise<boolean> {
  try {
    const { mtimeMs } = await stat(claim);

    return Date.now() - mtimeMs >= CLAIM_STALE_AFTER;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return true;
    }

    throw error;
  }
}

async function claimed(claim: string, retry = true): Promise<boolean> {
  try {
    await writeFile(claim, `${String(process.pid)}\n`, { flag: "wx", mode: 0o600 });

    return true;
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") {
      throw error;
    }
  }

  if (!retry || !(await claimIsStale(claim))) {
    return false;
  }

  await removeIfPresent(claim);

  return claimed(claim, false);
}

async function takeOver(file: string, seen: Seen): Promise<boolean> {
  const claim = claimPath(file, seen);

  if (!(await claimed(claim))) {
    return false;
  }

  try {
    const current = await readHolder(file);

    if (current?.text !== seen.text || current.mtimeMs !== seen.mtimeMs) {
      return false;
    }

    await removeIfPresent(file);

    return true;
  } finally {
    await removeIfPresent(claim);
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
    const notice = takeoverNotice(file, seen);

    if (attempt >= ATTEMPTS) {
      throw new TriageBusy(
        "Another process is taking over the triage lock. Try again in a moment.",
      );
    }

    if (await takeOver(file, seen)) {
      out(notice);
    }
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
  body: (requireOwner: () => Promise<void>, lost: AbortSignal) => Promise<A>,
): Promise<A> {
  const file = join(dirname(ledger), "triage.lock");
  const holder: Holder = {
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
    command,
  };
  const token = randomUUID();
  const text = `${JSON.stringify({ ...holder, token })}\n`;
  const draft = `${file}.${token}.draft`;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(draft, text, { flag: "wx", mode: 0o600 });

  try {
    await acquire(file, draft, out, 1);
  } finally {
    await unlink(draft);
  }

  const lost = new AbortController();
  const requireOwner = async (): Promise<void> => {
    const current = await readHolder(file);

    if (current?.text !== text) {
      const error = new TriageBusy(
        "This run no longer owns the triage lock. Check its trace and any already submitted effects before retrying.",
      );
      lost.abort(error);
      throw error;
    }
  };
  const refresh = async (): Promise<void> => {
    await requireOwner();
    const now = new Date();
    await utimes(file, now, now);
  };
  const beat = setInterval(() => {
    refresh().catch(() => undefined);
  }, HEARTBEAT);
  beat.unref();

  try {
    return await body(requireOwner, lost.signal);
  } finally {
    clearInterval(beat);
    await release(file, text);
  }
}
