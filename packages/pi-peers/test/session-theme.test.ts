import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { assert, describe, expect, test, vi } from "vitest";
import {
  initTheme,
  theme,
} from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { themedUi } from "../../../test-support/themed-ui.js";
import { AdapterSession } from "../adapter/session.js";
import registerPeers from "../index.js";
import { extensionHost, rpcMenu, sandbox } from "./onboarding/support.js";
import { config, peer } from "./support/frames.js";
import { extensionFixture } from "./support/host.js";

describe("Peers footer colours", () => {
  test("an idle session's footer follows a theme change", () => {
    const host = themedUi();
    const session = new AdapterSession(
      config(),
      peer(),
      { getActiveTools: () => [], sendMessage: () => undefined },
      () => ({ isIdle: () => true, ui: host.ui }),
      () => undefined,
    );
    session.publishStatus();
    expect(host.statuses.get("peers")).toBe("<dark:dim>peers <dark:warning>✕ offline");
    host.switchTheme("light");
    expect(host.statuses.get("peers")).toBe("<light:dim>peers <light:warning>✕ offline");
    session.close();
  });

  test("a failed startup's footer follows a theme change", async () => {
    const box = await sandbox();
    await mkdir(box.agentDir, { recursive: true });
    await writeFile(join(box.agentDir, "pi-peers.json"), "invalid", { mode: 0o600 });
    const themed = themedUi();
    const menu = rpcMenu();
    const ui = { ...menu.context.ui, theme: themed.ui.theme, setWidget: themed.ui.setWidget };
    const host = extensionHost(box, { menu: { ...menu, context: { ...menu.context, ui } } });
    await host.start();
    themed.switchTheme("light");
    expect(host.statuses.items.at(-1)).toStrictEqual({
      key: "peers",
      text: "<light:dim>peers <light:error>✕ setup failed",
    });
  });
});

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
