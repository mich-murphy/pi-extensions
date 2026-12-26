import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionContext, ToolAnnotations } from "@earendil-works/pi-coding-agent";
import { Effect, Schedule } from "effect";
import { Type } from "typebox";
import type { Static, TSchema } from "typebox";
import { bundle } from "./bundle.ts";
import type { SessionExporter } from "./bundle.ts";
import type { Artifact, ArtifactsClient } from "./client.ts";
import { readConfig, writeConfig } from "./config.ts";
import type { Config } from "./config.ts";
import { setUp } from "./setup.ts";
import type { Exec } from "./setup.ts";
import { RETENTION_DAYS } from "./worker/handler.ts";

const EXPORT_TIMEOUT_MS = 60_000;
const SETUP_HINT = "Artifacts aren't set up. Run /artifacts setup.";
const SHOWN_SKIPPED = 5;
const READY_RETRIES = 12;

const ID = Type.String({
  pattern: "^[A-Za-z0-9_-]{22}$",
  description: "Artifact ID: the part of its link after /a/.",
});

const PUBLISH_PARAMETERS = Type.Object({
  path: Type.String({
    description:
      "File, or folder with an index.html or index.md. For this Pi session, pass the file that $PI_SESSION_FILE names.",
  }),
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  id: Type.Optional({
    ...ID,
    description: "Existing artifact to add a new version to. Its link stays the same.",
  }),
});
const LIST_PARAMETERS = Type.Object({
  id: Type.Optional({ ...ID, description: "List the versions of this artifact instead." }),
});
const DELETE_PARAMETERS = Type.Object({ id: ID });

const LINKED_ARTIFACT = Type.Object({
  id: Type.String(),
  version: Type.Number(),
  title: Type.String(),
  files: Type.Number(),
  bytes: Type.Number(),
  publishedAt: Type.String(),
  expiresAt: Type.String(),
  url: Type.String(),
  versionUrl: Type.String(),
});
const PUBLISH_OUTPUT = Type.Object({
  artifact: LINKED_ARTIFACT,
  skipped: Type.Array(Type.String()),
});
const LIST_OUTPUT = Type.Object({ artifacts: Type.Array(LINKED_ARTIFACT) });
const DELETE_OUTPUT = Type.Object({ deleted: Type.String() });

type LinkedArtifact = Static<typeof LINKED_ARTIFACT>;

export type ToolResult<Output> = {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly details: undefined;
  readonly structuredContent: Output;
};

export type ArtifactTool<Parameters extends TSchema, Output extends TSchema> = {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly promptGuidelines?: Array<string>;
  readonly parameters: Parameters;
  readonly outputSchema: Output;
  readonly annotations: ToolAnnotations;
  readonly execute: (
    toolCallId: string,
    params: Static<Parameters>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: Pick<ExtensionContext, "cwd">,
  ) => Promise<ToolResult<Static<Output>>>;
};

export type CommandContext = {
  readonly hasUI: boolean;
  readonly ui: Pick<ExtensionContext["ui"], "select" | "confirm" | "notify" | "setStatus">;
};

export type ArtifactsRegistration = {
  readonly registerTool: <Parameters extends TSchema, Output extends TSchema>(
    tool: ArtifactTool<Parameters, Output>,
  ) => void;
  readonly registerCommand: (
    name: string,
    options: {
      readonly description: string;
      readonly getArgumentCompletions: (
        prefix: string,
      ) => Array<{ value: string; label: string }> | null;
      readonly handler: (args: string, ctx: CommandContext) => Promise<void>;
    },
  ) => void;
  readonly exec: Exec;
};

export type ArtifactsDependencies = {
  readonly configFile: string;
  readonly home: string;
  readonly workerEntry: string;
  readonly connect: (config: Config) => ArtifactsClient;
  readonly copy: (text: string) => Promise<void>;
  readonly readyRetryMs: number;
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function result<Output>(text: string, structuredContent: Output): ToolResult<Output> {
  return { content: [{ type: "text", text }], details: undefined, structuredContent };
}

function link(config: Config, artifact: Artifact): LinkedArtifact {
  return {
    ...artifact,
    url: `${config.url}/a/${artifact.id}/`,
    versionUrl: `${config.url}/v/${artifact.id}/${artifact.version}/`,
  };
}

function day(timestamp: string): string {
  return timestamp.slice(0, 10);
}

function summarise(artifact: LinkedArtifact, url: string): string {
  return `${artifact.title} (version ${artifact.version}, expires ${day(artifact.expiresAt)}): ${url}`;
}

function skippedNote(skipped: ReadonlyArray<string>): string {
  if (skipped.length === 0) {
    return "";
  }

  const more = skipped.length > SHOWN_SKIPPED ? ", and more" : "";

  return `\nLeft out hidden files, links and node_modules: ${skipped.slice(0, SHOWN_SKIPPED).join(", ")}${more}.`;
}

function sessionExporter(exec: Exec, signal: AbortSignal | undefined): SessionExporter {
  return async (sessionFile) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-artifacts-"));
    const page = join(directory, "session.html");

    try {
      const { code, stderr } = await exec("pi", ["--export", sessionFile, page], {
        cwd: directory,
        timeout: EXPORT_TIMEOUT_MS,
        ...(signal === undefined ? null : { signal }),
      });

      if (code !== 0) {
        throw new Error(`Pi could not export the session. ${stderr.trim()}`);
      }

      return await readFile(page);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
}

function registerTools(pi: ArtifactsRegistration, dependencies: ArtifactsDependencies): void {
  const connect = () => {
    const config = readConfig(dependencies.configFile);

    if (config === undefined) {
      throw new Error(SETUP_HINT);
    }

    return { config, client: dependencies.connect(config) };
  };

  pi.registerTool({
    name: "artifacts_publish",
    label: "Publish artifact",
    description: `Upload a file or folder and get a link that anyone who has it can open. Markdown, Mermaid, CSV, JSON, JSON Lines and Pi sessions become readable pages. HTML runs in a sandbox without cookies or local storage. Links expire ${RETENTION_DAYS} days after the last publish.`,
    promptGuidelines: [
      "Call artifacts_publish only when the user asks to publish or share something, and check the content for secrets first.",
    ],
    parameters: PUBLISH_PARAMETERS,
    outputSchema: PUBLISH_OUTPUT,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const { client, config } = connect();
      const path = params.path.startsWith("~/")
        ? join(dependencies.home, params.path.slice(2))
        : resolve(ctx.cwd, params.path);
      const content = await bundle(path, sessionExporter(pi.exec, signal));
      const published = await client.publish(content, params, signal);
      const artifact = link(config, published);

      return result(
        `Published ${summarise(artifact, artifact.url)}${skippedNote(content.skipped)}`,
        { artifact, skipped: [...content.skipped] },
      );
    },
  });

  pi.registerTool({
    name: "artifacts_list",
    label: "List artifacts",
    description: "List published artifacts, or the versions of one, newest first.",
    parameters: LIST_PARAMETERS,
    outputSchema: LIST_OUTPUT,
    annotations: { readOnlyHint: true, openWorldHint: true },
    execute: async (_id, params, signal) => {
      const { client, config } = connect();
      const found =
        params.id === undefined
          ? await client.list(signal)
          : await client.versions(params.id, signal);
      const artifacts = found.map((artifact) => link(config, artifact));
      const lines = artifacts.map((artifact) =>
        summarise(artifact, params.id === undefined ? artifact.url : artifact.versionUrl),
      );

      return result(lines.length === 0 ? "There are no artifacts." : lines.join("\n"), {
        artifacts,
      });
    },
  });

  pi.registerTool({
    name: "artifacts_delete",
    label: "Delete artifact",
    description: "Permanently delete an artifact and all its versions.",
    promptGuidelines: ["Call artifacts_delete only for an artifact the user asked to delete."],
    parameters: DELETE_PARAMETERS,
    outputSchema: DELETE_OUTPUT,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    execute: async (_id, params, signal) => {
      const { client } = connect();
      await client.remove(params.id, signal);

      return result(`Deleted ${params.id}.`, { deleted: params.id });
    },
  });
}

async function browse(
  config: Config,
  dependencies: ArtifactsDependencies,
  ui: CommandContext["ui"],
): Promise<void> {
  const client = dependencies.connect(config);
  const found = await client.list();

  if (found.length === 0) {
    ui.notify("There are no artifacts. Ask Pi to publish a file.", "info");

    return;
  }

  const artifacts = found.map((artifact) => link(config, artifact));
  const labels = artifacts.map(
    ({ expiresAt, id, title, version }) =>
      `${title} · version ${version} · expires ${day(expiresAt)} · ${id.slice(0, 6)}`,
  );
  const choice = await ui.select("Artifacts", labels);
  const artifact = artifacts.find((_artifact, index) => labels[index] === choice);

  if (artifact === undefined) {
    return;
  }

  const action = await ui.select(artifact.title, ["Copy link", "Delete"]);

  if (action === "Copy link") {
    await dependencies.copy(artifact.url);
    ui.notify(`Copied ${artifact.url}`, "info");
  }

  if (
    action === "Delete" &&
    (await ui.confirm(`Delete ${artifact.title}?`, "This deletes every version for good."))
  ) {
    await client.remove(artifact.id);
    ui.notify(`Deleted ${artifact.title}.`, "info");
  }
}

function mayBeConfigured(configFile: string): boolean {
  try {
    return readConfig(configFile) !== undefined;
  } catch {
    return true;
  }
}

export function registerArtifacts(
  pi: ArtifactsRegistration,
  dependencies: ArtifactsDependencies,
): void {
  const { configFile } = dependencies;
  let toolsRegistered = false;

  const showTools = (): void => {
    if (!toolsRegistered) {
      toolsRegistered = true;
      registerTools(pi, dependencies);
    }
  };

  const waitUntilReady = async (config: Config): Promise<void> => {
    await Effect.runPromise(
      Effect.tryPromise({
        try: async (signal) => dependencies.connect(config).list(signal),
        catch: (error) => new Error(messageOf(error)),
      }).pipe(
        Effect.retry({
          schedule: Schedule.spaced(dependencies.readyRetryMs),
          times: READY_RETRIES,
        }),
      ),
    );
  };

  const runSetup = async (ui: CommandContext["ui"]): Promise<void> => {
    const config = await setUp({
      exec: async (command, args, options) => pi.exec(command, args, options),
      ui,
      workerEntry: dependencies.workerEntry,
      current: readConfig(configFile),
    });

    if (config === undefined) {
      ui.notify("Setup was cancelled. Nothing changed.", "info");

      return;
    }

    writeConfig(configFile, config);
    showTools();
    ui.setStatus("pi-artifacts", "artifacts: waiting for the Worker to answer");

    try {
      await waitUntilReady(config);
      ui.notify(`Artifacts are ready at ${config.url}. Ask Pi to publish a file.`, "info");
    } catch (error) {
      ui.notify(
        `The Worker is deployed, but it isn't answering yet: ${messageOf(error)} Try /artifacts soon.`,
        "warning",
      );
    } finally {
      ui.setStatus("pi-artifacts", undefined);
    }
  };

  const open = async (ui: CommandContext["ui"]): Promise<void> => {
    const config = readConfig(configFile);

    if (config === undefined) {
      ui.notify(SETUP_HINT, "info");

      return;
    }

    showTools();
    await browse(config, dependencies, ui);
  };

  pi.registerCommand("artifacts", {
    description: "Browse published artifacts, or set up publishing",
    getArgumentCompletions: (prefix) =>
      "setup".startsWith(prefix) ? [{ value: "setup", label: "setup" }] : null,
    handler: async (args, { hasUI, ui }) => {
      const action = args.trim();

      if (!hasUI) {
        throw new Error("/artifacts needs Pi's terminal UI.");
      }

      if (action !== "" && action !== "setup") {
        ui.notify("Usage: /artifacts [setup]", "warning");

        return;
      }

      try {
        await (action === "setup" ? runSetup(ui) : open(ui));
      } catch (error) {
        ui.notify(messageOf(error), "error");
      }
    },
  });

  if (mayBeConfigured(configFile)) {
    showTools();
  }
}
