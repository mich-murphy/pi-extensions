import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { copyToClipboard, getAgentDir } from "@earendil-works/pi-coding-agent";
import { registerArtifacts } from "./artifacts.ts";
import type { ArtifactsRegistration } from "./artifacts.ts";
import { createClient } from "./client.ts";
import { configPath } from "./config.ts";

const READY_RETRY_MS = 5000;

export default function artifacts(pi: ArtifactsRegistration): void {
  registerArtifacts(pi, {
    configFile: configPath(getAgentDir()),
    home: homedir(),
    workerEntry: fileURLToPath(new URL("worker/index.ts", import.meta.url)),
    connect: createClient,
    copy: copyToClipboard,
    readyRetryMs: READY_RETRY_MS,
  });
}
