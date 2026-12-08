import process from "node:process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { agyRunner } from "./process.ts";
import { antigravityTool } from "./tool.ts";

export default function antigravity(pi: Pick<ExtensionAPI, "registerTool">): void {
  pi.registerTool(
    antigravityTool(agyRunner({ file: process.env.PI_ANTIGRAVITY_PATH ?? "agy", args: ["acp"] })),
  );
}
