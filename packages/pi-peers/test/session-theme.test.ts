import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { themedUi } from "../../../test-support/themed-ui.js";
import { AdapterSession } from "../adapter/session.js";
import { extensionHost, terminalMenu, sandbox } from "./onboarding/support.js";
import { config, peer } from "./support/frames.js";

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
    const menu = terminalMenu();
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
