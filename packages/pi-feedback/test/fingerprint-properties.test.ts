import assert from "node:assert/strict";
import { integers, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { normalizeErrorText, reportFingerprint, signalFingerprint } from "../fingerprint.ts";

const windows = ["before", "at", "after"] as const;
const lengths = { before: 95, at: 96, after: 97 } as const;

describe("semantic fingerprints", () => {
  test("folds volatile fragments before applying the signal fingerprint window", async () =>
    reachRun(propertySettings(), windows, (tc, hit) => {
      const boundary = tc.draw(sampledFrom(windows), "window");
      const n = tc.draw(integers({ minValue: 10, maxValue: 999 }), "volatile number");
      const gap = tc.draw(sampledFrom([" ", "\n\t", "    "]), "whitespace");
      const uuid = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const normalized = "copy <path> to <url> issue <id> after <n> deadbeef ";
      const fixed = "x".repeat(lengths[boundary] - normalized.length - 1);
      const error = ` ${["copy", `/tmp/${uuid}/file`, "to", `https://example.invalid/${n}`, "issue", uuid, "after", `${n}.1.42`, "deadbeef", `${fixed}a`].join(gap)} `;
      const other = `copy ~/another/file to https://other.invalid/test issue feedface1 after 9 deadbeef ${fixed}a`;
      const expected = `${normalized}${fixed}a`;
      tc.note(`normalized length=${expected.length}`);
      assert.equal(normalizeErrorText(error), expected);
      assert.equal(signalFingerprint("read", error), `read: ${expected.slice(0, 96)}`);
      assert.equal(signalFingerprint("read", other), signalFingerprint("read", error));
      assert.notEqual(signalFingerprint("bash", error), signalFingerprint("read", error));
      assert.notEqual(
        signalFingerprint("read", error.replace("copy", "move")),
        signalFingerprint("read", error),
      );
      hit(boundary);
    }));

  test("omits a whole astral character when the signal window would split it", async () =>
    reachRun(propertySettings(), [], (tc) => {
      const [length, keptAstral] = tc.draw(
        sampledFrom([
          [94, 1],
          [95, 0],
          [96, 0],
        ] as const),
        "prefix length and whole characters kept",
      );
      const prefix = "x".repeat(length);
      const astral = tc.draw(sampledFrom(["🌱", "𐍈", "🛠"]), "astral character");
      const kept = `${prefix}${astral.repeat(keptAstral)}`;
      assert.equal(signalFingerprint("bash", `${prefix}${astral}end`), `bash: ${kept}`);
    }));

  test("matches legacy fingerprints for text without astral characters", async () =>
    reachRun(propertySettings(), [], (tc) => {
      const error = tc.draw(text({ maxCodepoint: 0xff_ff, maxSize: 200 }), "BMP error");
      assert.equal(
        signalFingerprint("bash", error),
        `bash: ${normalizeErrorText(error).slice(0, 96).trimEnd()}`,
      );
    }));

  test("folds component spelling without erasing report kind or component identity", async () =>
    reachRun(propertySettings(), [], (tc) => {
      const name = tc.draw(sampledFrom(["SKILLS", "CLAuDE", "FEEDBACK"]), "component name");
      const gap = tc.draw(sampledFrom([" ", "  ", "\n\t"]), "whitespace");
      const kind = tc.draw(sampledFrom(["tool_error", "missing_capability", "workaround"]), "kind");
      const component = `  Pi-${name}${gap}Addon\t`;
      const normalized = `pi-${name.toLowerCase()} addon`;
      assert.equal(reportFingerprint("pi", component, kind), `pi: ${normalized}/${kind}`);
      assert.notEqual(
        reportFingerprint("pi", component, "unexpected_behavior"),
        reportFingerprint("pi", component, kind),
      );
      assert.notEqual(
        reportFingerprint("pi", `${normalized}-other`, kind),
        reportFingerprint("pi", component, kind),
      );
    }));
});
