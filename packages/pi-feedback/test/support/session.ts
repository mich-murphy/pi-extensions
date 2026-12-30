import type {
  ExtensionContext,
  MessageEndEvent,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { rowAt } from "./rows.ts";

export type Header = NonNullable<ReturnType<ExtensionContext["sessionManager"]["getHeader"]>>;
export type Entry = Extract<SessionEntry, { type: "custom" | "message" }>;
type Body =
  | Pick<Extract<Entry, { type: "message" }>, "type" | "message">
  | Pick<Extract<Entry, { type: "custom" }>, "type" | "customType" | "data">;

export type TestSession = ReturnType<typeof createSession>;

export function createSession(
  id = "session-a",
  options?: {
    readonly header?: Partial<Header> | null;
    readonly file?: string;
    readonly entries?: ReadonlyArray<Entry>;
  },
) {
  const file = options?.file ?? `/synthetic-sessions/2026-11-25T00-00-00-000Z_${id}.jsonl`;
  const header: Header | null =
    options?.header === null
      ? null
      : {
          type: "session",
          version: 3,
          id,
          timestamp: rowAt(0),
          cwd: "/synthetic-project",
          ...options?.header,
        };
  const entries = [...(options?.entries ?? [])];
  let leaf = entries.at(-1)?.id ?? null;

  const branch = (target = leaf): Array<Entry> => {
    const path: Array<Entry> = [];
    let next = target;
    while (next !== null) {
      const entry = entries.find(({ id: entryId }) => entryId === next);
      if (entry === undefined || path.includes(entry)) {
        throw new Error(`Invalid session branch at ${next}.`);
      }
      path.push(entry);
      next = entry.parentId;
    }
    return path.toReversed();
  };

  const append = (body: Body) => {
    let n = entries.length + 1;
    while (entries.some(({ id: entryId }) => entryId === `entry-${n}`)) {
      n += 1;
    }
    const entry = { ...body, id: `entry-${n}`, parentId: leaf, timestamp: rowAt(n) };
    entries.push(entry);
    leaf = entry.id;
    return entry;
  };

  return {
    file,
    getSessionId: () => id,
    getHeader: () => header,
    getEntries: () => [...entries],
    getBranch: branch,
    appendCustom: (customType: string, data: unknown) =>
      append({ type: "custom", customType, data }),
    appendMessage: (message: MessageEndEvent["message"]) => append({ type: "message", message }),
    branchAt: (entryId: string) => {
      branch(entryId);
      leaf = entryId;
    },
    reopen: () => createSession(id, { header, file, entries }),
    fork: (newId: string, at = leaf) => {
      if (at === null || newId === id) {
        throw new Error("A fork needs an existing leaf and a new session ID.");
      }
      return createSession(newId, { header: { parentSession: file }, entries: branch(at) });
    },
  };
}
