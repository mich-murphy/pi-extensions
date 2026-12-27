import { homedir } from "node:os";
import { join } from "node:path";
import { copyToClipboard, getAgentDir } from "@earendil-works/pi-coding-agent";
import open from "open";
import { registerArtifacts } from "./artifacts.ts";
import type { ArtifactsRegistration } from "./artifacts.ts";
import { createSignIn } from "./sign-in.ts";
import { openTokens } from "./tokens.ts";

async function openPage(url: string): Promise<void> {
  await open(url);
}

export default async function artifacts(pi: ArtifactsRegistration): Promise<void> {
  const directory = getAgentDir();
  await registerArtifacts(pi, {
    settingsFile: join(directory, "pi-artifacts.json"),
    home: homedir(),
    signIn: createSignIn(openTokens(join(directory, "pi-artifacts")), openPage),
    openPage,
    copy: copyToClipboard,
  });
}
