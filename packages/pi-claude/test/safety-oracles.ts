import type { TextContent } from "@earendil-works/pi-ai";

export const refusal =
  'Blocked, so the command did not run: it may print an executable, or its shell syntax cannot be checked. If the current Pi tools provide shell access, use an available utility such as file "$(which COMMAND)", otool, or strings. If a file-writing tool is available, use it for literal content.';

export const textBlock = (text: string): TextContent => ({ type: "text", text });

export function binaryNotice(count: string, status = ""): string {
  return `[Binary-like bash output quarantined by pi-claude and kept out of context (${count} characters${status}). If the current Pi tools provide shell access, use available utilities such as file, otool, or strings instead of cat for executables.]`;
}

export function base64Notice(count: string, status = ""): string {
  return `[Base64-like bash output quarantined by pi-claude and kept out of context (${count} characters${status}). If the current Pi tools can save encoded data, write it to a file instead of printing it. Check its type or size if a tool can do so.]`;
}
