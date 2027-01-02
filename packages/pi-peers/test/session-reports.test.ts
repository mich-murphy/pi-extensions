import { stripVTControlCharacters } from "node:util";
import { assert, describe, expect, test, vi } from "vitest";
import {
  initTheme,
  theme,
} from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import registerPeers from "../index.js";
import { extensionFixture } from "./support/host.js";

const storedEntry = {
  type: "custom",
  id: "stored-id",
  parentId: null,
  timestamp: "2025-01-01T00:00:00.000Z",
  customType: "peers-report",
} as const;

function reportRenderer() {
  const { api } = extensionFixture();
  const registered = vi.spyOn(api, "registerEntryRenderer");
  registerPeers(api);
  const render = new Map(registered.mock.calls).get(storedEntry.customType);
  assert(render);
  return (data: unknown) =>
    render(
      { ...storedEntry, data },
      {
        expanded: false,
        keyText: () => "",
        keyHint: (_key, description) => description,
      },
      theme,
    );
}

describe("Stored peers reports", () => {
  test.each([
    { ok: true, tone: "accent", headline: "Settings saved" },
    { ok: false, tone: "error", headline: "Could not reconnect" },
  ] as const)("replays $headline safely with its own headline tone", ({ ok, tone, headline }) => {
    initTheme("dark");
    const render = reportRenderer();
    expect(render({ headline })).toBeUndefined();
    const view = render({
      ok,
      headline,
      facts: [["Connection", "x\u001b[2J"]],
      grant: "Run this\u202e now",
    });
    assert(view);
    const lines = view.render(100);
    expect(lines[0]).toContain(theme.fg(tone, headline));
    expect(lines.map((line) => stripVTControlCharacters(line).trim())).toStrictEqual([
      headline,
      String.raw`Run this\u202e now`,
      String.raw`Connection: x\u001b[2J`,
    ]);
  });
});
