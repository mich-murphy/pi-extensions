import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Marked } from "@earendil-works/pi-tui";
import { onTestFinished } from "vitest";
import diagrams from "../index";

export async function host(
  hasUI = false,
  before: ReadonlyArray<ExtensionFactory> = [],
  settings: ReturnType<SettingsManager["getSettings"]> = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-diagrams-sdk-"));
  onTestFinished(() => {
    rmSync(cwd, { recursive: true, force: true });
  });
  const settingsManager = SettingsManager.inMemory(settings);
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    noThemes: true,
    extensionFactories: [...before, diagrams],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
    noTools: "all",
  });
  onTestFinished(() => {
    session.dispose();
  });
  const runner = session.extensionRunner;
  await session.bindExtensions(hasUI ? { mode: "tui", uiContext: runner.getUIContext() } : {});

  return runner;
}

const parser = new Marked();

export function codeRows(markdown: string): Array<string> {
  return parser
    .lexer(markdown)
    .flatMap((token) =>
      token.type === "paragraph"
        ? (token.tokens ?? []).flatMap((part) =>
            part.type === "codespan" && typeof part.text === "string" ? [part.text] : [],
          )
        : [],
    );
}
