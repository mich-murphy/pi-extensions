import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import plugin from "../config/oxlint/notify-length.ts";

RuleTester.describe = (text, fn) => {
  void describe(text, fn);
};

RuleTester.it = (text, fn) => {
  void it(text, fn);
};

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const tooLong = { message: /^Notification text is \d+ characters; keep it to 100/u };

tester.run("max-length", plugin.rules["max-length"], {
  valid: [
    'ctx.ui.notify(`Quarantined ${kind}-like bash output; it was kept out of the context.`, "warning");',
    'ctx.ui.notify(`${NAME}: could not register web authentication. Remove a duplicate pi-web or update Pi.`, "error");',
    'const BUSY = "Peers is busy with another action. Try again when it finishes.";\nctx.ui.notify(BUSY, "warning");',
    'ctx.ui.notify(`${await doctor(dir)}\\nLive: ${summary().headline}`, "info");',
    'ctx.ui.notify(outcomeText(outcome), "info");',
    'ctx.ui.notify(message, "info");',
    `logger.info("${"x".repeat(150)}");`,
  ],
  invalid: [
    {
      code: 'ctx.ui.notify(`Quarantined ${kind}-like bash output before it entered context. Compact or start a new session if similar output was recorded earlier.`, "warning");',
      errors: [tooLong],
    },
    {
      code: 'ctx.ui.notify(`${NAME}: could not register web authentication providers (provider ID conflict or unsupported runtime). Check for duplicate pi-web extensions and Pi compatibility, then /reload.`, "error");',
      errors: [tooLong],
    },
    {
      code: 'const MANAGED = "Managed activation unavailable or unconfirmed; no admitted work was replayed. Passive reconnect never restarts a shared gateway.";\nctx.ui.notify(MANAGED, "warning");',
      errors: [tooLong],
    },
    {
      code: 'const HEAD = "Installation repaired; guarded activation pending or unconfirmed. ";\nctx.ui.notify(HEAD + "No runtime or state was replaced and no control request was replayed.", "warning");',
      errors: [tooLong],
    },
  ],
});
