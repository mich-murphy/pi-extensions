import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { readSessionSetting } from "../session-setting.ts";

describe("readSessionSetting", () => {
  test("accepts a saved setting with extra fields", () => {
    const session = SessionManager.inMemory();
    const customType = "example-toggle";
    session.appendCustomEntry(customType, {
      version: 1,
      enabled: false,
      sessionId: session.getSessionId(),
      extra: "metadata",
    });

    expect(readSessionSetting(session, customType)).toBe(false);
  });
});
