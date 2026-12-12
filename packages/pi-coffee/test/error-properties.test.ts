import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { CaffeinateProcessError } from "../coffee-lifecycle";

const ERRNOS = ["EAGAIN", "EACCES", "EPERM", "E2BIG", "ESRCH", "ENOMEM", "EMFILE", "ENFILE"];
const RECOVERY = {
  start: "Sleep is allowed until the next agent run.",
  stop: "It may keep the Mac awake until Pi exits.",
};

const REACH = ["enoent-start", "allowlisted-stop", "unknown-unsafe"] as const;

function assertDiagnostic(tc: TestCase, hit: Hit<(typeof REACH)[number]>): void {
  const operation = tc.draw(sampledFrom(["start", "stop"] as const));
  const payload = tc.draw(text({ maxSize: 40 }));
  const unknown = tc.draw(sampledFrom(["", "ENOENT\n", `\u001b[2J${payload}\nforged`]));
  const family = tc.draw(sampledFrom(["missing", "approved", "unknown"] as const));
  const code = { missing: "ENOENT", approved: tc.draw(sampledFrom(ERRNOS)), unknown }[family];
  const cause = new Error(`private cause\u001b[2J\n${payload}`);
  tc.note(`${operation} ${JSON.stringify(code)}`);
  const error = new CaffeinateProcessError(operation, code, cause);
  const diagnostic = family === "approved" ? code : "system error";
  const standard = `Could not ${operation} caffeinate (${diagnostic}). ${RECOVERY[operation]}`;
  const missingStart = family === "missing" && operation === "start";
  assert.equal(
    error.message,
    missingStart
      ? "/usr/bin/caffeinate was not found, so sleep prevention is unavailable."
      : standard,
  );
  assert.equal(error._tag, "CaffeinateProcessError");
  assert.equal(error.code, code);
  assert.equal(error.cause, cause);
  assert.equal(error.operation, operation);
  if (missingStart) {
    hit("enoent-start");
  }
  if (family === "approved" && operation === "stop") {
    hit("allowlisted-stop");
  }
  if (family === "unknown" && unknown.includes("\n")) {
    hit("unknown-unsafe");
  }
}

describe("Coffee error diagnostics", () => {
  test("CF05 diagnostics show only approved errno names and recovery advice", async () => {
    await reachRun(propertySettings(), REACH, (tc, hit) => {
      assertDiagnostic(tc, hit);
    });
  });
});
