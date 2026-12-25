import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { registerPiSkills } from "../index";
import type { GuardContext, GuardedToolCall, ToggleHandlers } from "../index";
import { resourcePathId } from "../resource-path";
import type { ToggleResource, ToggleValue } from "../resources";
import type { ToggleStateStore } from "../state";

export async function withPolicyDirectory<T>(run: (root: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "pi-policy-prop-"));

  try {
    return await run(realpathSync(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function fixtureResource(
  path: string,
  kind: ToggleResource["kind"],
  label: string,
): ToggleResource {
  return {
    id: resourcePathId(path, "/"),
    kind,
    label,
    origin: "project",
    description: label,
    editability: "editable",
  };
}

export function fixtureSkill({ id, label, description }: ToggleResource): Skill {
  return {
    name: label,
    description,
    filePath: id,
    baseDir: dirname(id),
    sourceInfo: { path: id, source: "local", scope: "project", origin: "top-level" },
    disableModelInvocation: false,
  };
}

export function fileChoices(entries: Iterable<readonly [string, ToggleValue]>) {
  return {
    files: new Map([...entries].map(([path, value]) => [resourcePathId(path, "/"), value])),
    repositories: new Map(),
  };
}

export function policyHooks(store: ToggleStateStore) {
  const handlers: Partial<ToggleHandlers> = {};

  registerPiSkills(
    {
      on: <K extends keyof ToggleHandlers>(name: K, handler: ToggleHandlers[K]) => {
        handlers[name] = handler;
      },
      registerCommand: () => undefined,
      getCommands: () => [],
      exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false, truncated: false }),
    },
    store,
    () => undefined,
  );

  const { before_agent_start: prompt, tool_call: tool, session_shutdown: close } = handlers;

  if (prompt === undefined || tool === undefined || close === undefined) {
    throw new Error("missing pi-skills hooks");
  }

  return { prompt, tool, close };
}

export function guardCall(cwd: string, tool: ToggleHandlers["tool_call"]) {
  return async (
    event: GuardedToolCall,
    header: ReturnType<GuardContext["sessionManager"]["getHeader"]>,
  ) =>
    tool(event, {
      cwd,
      ui: { notify: () => undefined },
      sessionManager: { getHeader: () => header },
    });
}
