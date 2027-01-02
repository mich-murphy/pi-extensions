import { createHash } from "node:crypto";

const SIGNAL_TEXT_LIMIT = 96;
const GROUP_ID_LENGTH = 12;

const NORMALIZERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[a-z][a-z0-9+.-]*:\/\/\S+/giu, "<url>"],
  [/(?<![\w/])(?:~|\.{1,2})?\/[^\s'"`,;:()[\]{}<>]+/gu, "<path>"],
  [/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/giu, "<id>"],
  [/\b(?=[0-9a-f]*\d)[0-9a-f]{7,}\b/giu, "<id>"],
  [/\d+(?:\.\d+)*/gu, "<n>"],
  [/\s+/gu, " "],
];

function normalizeErrorText(text: string): string {
  let current = text;

  for (const [pattern, replacement] of NORMALIZERS) {
    current = current.replaceAll(pattern, replacement);
  }

  return current.trim();
}

function fingerprintText(message: string): string {
  const normalized = normalizeErrorText(message);
  const splitsPair = (normalized.codePointAt(SIGNAL_TEXT_LIMIT - 1) ?? 0) > 0xff_ff;

  return normalized.slice(0, SIGNAL_TEXT_LIMIT - Number(splitsPair)).trimEnd();
}

export function signalFingerprint(tool: string, error: string): string {
  const message =
    tool === "peers_send" ? error.replace(/\nid m-[0-9a-f]{4,}(?:\/\d+)?$/u, "") : error;

  return `${tool}: ${fingerprintText(message)}`;
}

export function userFingerprint(reason: string): string {
  return `user/${fingerprintText(reason.toLowerCase())}`;
}

export function reportFingerprint(area: string, component: string, kind: string): string {
  return `${area}: ${component.trim().toLowerCase().replaceAll(/\s+/gu, " ")}/${kind}`;
}

export function groupId(owner: string, fingerprint: string): string {
  return createHash("sha256")
    .update(`${owner}\n${fingerprint}`)
    .digest("hex")
    .slice(0, GROUP_ID_LENGTH);
}
