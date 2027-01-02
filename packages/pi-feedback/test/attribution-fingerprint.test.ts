import { describe, expect, test } from "vitest";
import { groupId, reportFingerprint, signalFingerprint, userFingerprint } from "../fingerprint.ts";
import { deriveGroups } from "../queue.ts";
import { signal } from "./support/index.ts";

const prefix = "copy <path> to <url> issue <id> after <n> deadbeef ";

describe("feedback fingerprints", () => {
  test.each([
    [95, "a"],
    [96, "a"],
    [97, ""],
  ] as const)("normalizes the whole signal before clipping %i units", (length, final) => {
    const filler = "x".repeat(length - prefix.length - 1);
    const first = ` \tcopy /some/file to ssh+git://first.invalid/test issue 00000000-0000-4000-8000-000000000010 after 2.19 deadbeef \n\t${filler}a `;
    const second = `copy ~/another/file to https://other.invalid/test issue feedface1 after 9 deadbeef ${filler}a`;
    expect(signalFingerprint("read", first)).toBe(`read: ${prefix}${filler}${final}`);
    expect(signalFingerprint("read", second)).toBe(`read: ${prefix}${filler}${final}`);
    expect(signalFingerprint("bash", second)).toBe(`bash: ${prefix}${filler}${final}`);
    expect(signalFingerprint("read", second.replace("copy", "move"))).toBe(
      `read: move${prefix.slice(4)}${filler}${final}`,
    );
  });

  test("normalizes relative paths and numbers only in their applicable forms", () => {
    expect(
      signalFingerprint(
        "read",
        "open './file' then ../other or key/path: 0000001 ab12de deadbeef ABCDE12 17.4.3",
      ),
    ).toBe("read: open '<path>' then <path> or key/path: <id> ab<n>de deadbeef <id> <n>");
    expect(signalFingerprint("read", `${"a".repeat(95)} tail`)).toBe(`read: ${"a".repeat(95)}`);
  });

  test.each([
    [94, "🌱", "🌱"],
    [95, "𐍈", ""],
    [96, "🛠", ""],
  ] as const)("does not split a surrogate pair after %i ASCII characters", (size, astral, kept) => {
    expect(signalFingerprint("bash", `${"x".repeat(size)}${astral}end`)).toBe(
      `bash: ${"x".repeat(size)}${kept}`,
    );
  });

  test("keeps a BMP character at the last retained position", () => {
    const full = `${"x".repeat(95)}\uFFFF`;
    expect(signalFingerprint("bash", `${full}end`)).toBe(`bash: ${full}`);
  });

  test.each([
    ["pi", "  PI-SKILLS  Addon ", "tool_error", "pi: pi-skills addon/tool_error"],
    ["pi", "\tpi-CLAuDE\n\tAddon", "missing_capability", "pi: pi-claude addon/missing_capability"],
    ["pi", "PI-FEEDBACK Addon ", "workaround", "pi: pi-feedback addon/workaround"],
    [
      "pi",
      "PI-FEEDBACK Addon ",
      "unexpected_behavior",
      "pi: pi-feedback addon/unexpected_behavior",
    ],
    [
      "pi-feedback",
      "PI-FEEDBACK Addon ",
      "workaround",
      "pi-feedback: pi-feedback addon/workaround",
    ],
    ["pi", "PI-FEEDBACK-other Addon ", "workaround", "pi: pi-feedback-other addon/workaround"],
  ])("preserves report area and kind in %s / %s / %s", (area, component, kind, expected) => {
    expect(reportFingerprint(area, component, kind)).toBe(expected);
  });

  test("normalizes user reasons and derives distinct UTF-8 group IDs by owner", () => {
    expect(userFingerprint("  Moving /tmp/a 2 TIMES ")).toBe("user/moving <path> <n> times");
    expect(userFingerprint(` ${"X".repeat(95)}🌱END `)).toBe(`user/${"x".repeat(95)}`);
    const fingerprint = "pi: café/workaround";
    expect(groupId("unattributed", fingerprint)).toBe("b5454c7c9e39");
    expect(groupId("pi-skills", fingerprint)).toBe("8accfd85eff8");
    expect(
      deriveGroups([
        signal(1, "a", { owner: "unattributed", fingerprint }),
        signal(2, "b", { owner: "pi-skills", fingerprint }),
      ]),
    ).toMatchObject([
      { id: "8accfd85eff8", records: 1 },
      { id: "b5454c7c9e39", records: 1 },
    ]);
  });

  test.each([
    [
      "first alias",
      "peers_send",
      "Not delivered. Busy.\nid m-54dc",
      "peers_send: Not delivered. Busy.",
    ],
    [
      "long alias with sequence",
      "peers_send",
      "Not delivered. Busy.\nid m-abcde/23",
      "peers_send: Not delivered. Busy.",
    ],
    [
      "distinct reason",
      "peers_send",
      "Not delivered. Offline.\nid m-abcd",
      "peers_send: Not delivered. Offline.",
    ],
    [
      "different tool",
      "bash",
      "Not delivered. Busy.\nid m-abcd",
      "bash: Not delivered. Busy. id m-abcd",
    ],
    [
      "not final",
      "peers_send",
      "Not delivered. Busy.\nid m-abcd\nDetails",
      "peers_send: Not delivered. Busy. id m-abcd Details",
    ],
    [
      "not standalone",
      "peers_send",
      "Not delivered. Busy. id m-abcd",
      "peers_send: Not delivered. Busy. id m-abcd",
    ],
    [
      "uppercase alias",
      "peers_send",
      "Not delivered. Busy.\nid m-ABCD",
      "peers_send: Not delivered. Busy. id m-ABCD",
    ],
    [
      "short alias",
      "peers_send",
      "Not delivered. Busy.\nid m-abc",
      "peers_send: Not delivered. Busy. id m-abc",
    ],
  ])("strips only trailing peer aliases: %s", (_, tool, error, expected) => {
    expect(signalFingerprint(tool, error)).toBe(expected);
  });
});
