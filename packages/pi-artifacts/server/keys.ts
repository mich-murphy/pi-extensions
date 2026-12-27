import { createHash } from "node:crypto";
import type { Key } from "./table.ts";

export const STORAGE_KEY: Key = { pk: "STORAGE", sk: "META" };
export const DEFAULTS_KEY: Key = { pk: "DEFAULTS", sk: "META" };

export function artifactKey(id: string): Key {
  return { pk: `A#${id}`, sk: "META" };
}

export function personKey(id: string): Key {
  return { pk: `P#${id}`, sk: "META" };
}

export function secretKey(
  purpose: "SIGNIN" | "SESSION" | "CODE" | "TICKET" | "VIEW" | "WORKFLOW",
  secret: string,
): Key {
  return { pk: `${purpose}#${createHash("sha256").update(secret).digest("hex")}`, sk: "META" };
}

export function uploadKey(id: string): Key {
  return { pk: `U#${id}`, sk: "META" };
}

export function versionKey(id: string, version: number): Key {
  return { pk: `A#${id}`, sk: `V#${String(version).padStart(9, "0")}` };
}

export function manifestKey(id: string, version: number): Key {
  return { pk: `A#${id}`, sk: `F#${String(version).padStart(9, "0")}` };
}

export function artifactPrefix(artifactId: string): string {
  return `blobs/${artifactId}/`;
}

export function uploadPrefix(artifactId: string, uploadId: string): string {
  return `${artifactPrefix(artifactId)}${uploadId}/`;
}
