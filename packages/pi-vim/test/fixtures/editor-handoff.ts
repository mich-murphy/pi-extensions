import { renameSync, writeFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import vim from "../../index";
import type { VimRegistration } from "../../index";

export const DRAFT = "VIM_DRAFT 界 👩‍💻\n  next e\u0301  ";

type Handler = Parameters<VimRegistration["registerCommand"]>[1]["handler"];

function report(ctx: ExtensionContext, phase: string): void {
  const text = ctx.ui.getEditorText();
  const vimActive = ctx.ui.getEditorComponent() !== undefined;
  const path = `${phase}.json`;
  writeFileSync(`${path}.tmp`, JSON.stringify({ text, vimActive }));
  renameSync(`${path}.tmp`, path);
}

export default function register(pi: ExtensionAPI): void {
  let toggle: Handler | undefined;
  vim({
    on: (event, handler) => pi.on(event, handler),
    appendEntry: (customType, data) => {
      pi.appendEntry(customType, data);
    },
    registerCommand: (name, options) => {
      pi.registerCommand(name, options);
      toggle = options.handler;
    },
  });

  pi.registerShortcut("f6", {
    description: "Seed an unsubmitted Vim draft",
    handler: (ctx) => {
      ctx.ui.setEditorText(DRAFT);
      report(ctx, "before");
    },
  });

  const run = toggle;
  if (run === undefined) {
    throw new Error("Vim did not register its command");
  }

  for (const [key, mode] of [
    ["f7", "off"],
    ["f8", "on"],
  ] as const) {
    pi.registerShortcut(key, {
      description: `Invoke /vim ${mode} without submitting the draft`,
      handler: async (ctx) => {
        await run(mode, ctx);
        report(ctx, mode);
      },
    });
  }
}
