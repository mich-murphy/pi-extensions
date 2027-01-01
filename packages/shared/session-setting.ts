import type { CustomEntry, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  Boolean as SchemaBoolean,
  Literal,
  String as SchemaString,
  Struct,
  is,
} from "effect/Schema";

const SavedSetting = Struct({
  version: Literal(1),
  enabled: SchemaBoolean,
  sessionId: SchemaString,
});

export type SavedSetting = typeof SavedSetting.Type;

const isSaved = is(SavedSetting);

export type SettingSession = Pick<
  ExtensionContext["sessionManager"],
  "getEntries" | "getSessionId"
>;

export type SettingHost = {
  readonly appendEntry: (customType: string, data: SavedSetting) => void;
};

export function saveSessionSetting(
  pi: SettingHost,
  customType: string,
  enabled: boolean,
  session: Pick<SettingSession, "getSessionId">,
): string | undefined {
  try {
    pi.appendEntry(customType, { version: 1, enabled, sessionId: session.getSessionId() });

    return undefined;
  } catch (error) {
    try {
      return String(error instanceof Error ? error.message : error);
    } catch {
      return "Unknown error";
    }
  }
}

export function readSessionSetting(
  session: SettingSession,
  customType: string,
): boolean | undefined {
  const sessionId = session.getSessionId();

  return session
    .getEntries()
    .findLast(
      (entry): entry is CustomEntry<SavedSetting> =>
        entry.type === "custom" &&
        entry.customType === customType &&
        isSaved(entry.data) &&
        entry.data.sessionId === sessionId,
    )?.data?.enabled;
}
