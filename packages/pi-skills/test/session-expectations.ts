import { expect } from "vitest";
import { ToggleStateUnavailable } from "../state.ts";
import type { FakeHost } from "./support/host.ts";

export const loadFailure = new ToggleStateUnavailable("load", "/state.json", "EACCES", undefined);

export const loadNotice = [
  "Could not load pi-skills state at /state.json: permission denied. Check the file and folder permissions.\nUntil the file is fixed, saved choices may not apply and reads of managed files may be blocked.",
  "error",
];

export const adviceHeader =
  "This note supersedes earlier /skills notes and overrides the skills and project instructions listed in the system prompt.";

export function refusal(name: string, prefix = "") {
  return {
    block: true,
    reason: `${prefix}/skills blocked access to ${name}. Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.`,
  };
}

export function unavailable(name: string) {
  return refusal(name, "pi-skills could not read its settings. ");
}

export async function expectReads(
  host: FakeHost,
  paths: ReadonlyArray<string>,
  expected: ReadonlyArray<ReturnType<typeof refusal> | undefined>,
) {
  const actual = [];
  for (const path of paths) {
    actual.push(await host.read(path));
  }
  expect(actual).toStrictEqual(expected);
}
