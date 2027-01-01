import { strict as assert } from "node:assert";
import type {
  AssistantMessage,
  Message,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { buildClassifierInput } from "../classifier-input";
import { classifyContinuation } from "../decision";
import { classifier, OPUS, positive } from "./support/classifier";
import { assistant, EPOCH, FINISHED } from "./support/messages";

const timestamp = "2023-11-14T22:13:20.000Z";
const image = { type: "image", data: "discard-image", mimeType: "image/png" } as const;
const sizes = [
  ["at the limit", "", ""],
  ["over the limit", "X", "\n[... 1 characters omitted ...]\n"],
] as const;

function meta(id: string) {
  return { id, parentId: null, timestamp };
}

function message(id: string, value: Message): SessionEntry {
  return { ...meta(id), type: "message", message: value };
}

function user(text: UserMessage["content"], id = "user"): SessionEntry {
  return message(id, { role: "user", content: text, timestamp: EPOCH });
}

function stop(text = FINISHED, id = "final"): SessionEntry {
  return message(id, assistant(OPUS, [{ type: "text", text }], "stop"));
}

function call(
  id: string,
  args: Record<string, string> = {},
  chatter = "Internal tool-use chatter",
): SessionEntry {
  return message(
    `call-${id}`,
    assistant(
      OPUS,
      [
        { type: "text", text: chatter },
        { type: "toolCall", id, name: "probe", arguments: args },
      ],
      "toolUse",
    ),
  );
}

function result(
  id: string,
  text: string | ToolResultMessage["content"],
  isError = false,
): SessionEntry {
  return message(`result-${id}`, {
    role: "toolResult",
    toolName: "probe",
    toolCallId: id,
    content: typeof text === "string" ? [{ type: "text", text }] : text,
    timestamp: EPOCH,
    isError,
  });
}

function summary(id: string, text: string): SessionEntry {
  return {
    ...meta(id),
    type: "compaction",
    firstKeptEntryId: "user",
    tokensBefore: 100,
    summary: text,
  };
}

function edit(id: string, replacement: null | { content: string }): SessionEntry {
  return { ...meta(`edit-${id}`), type: "context_edit", targetId: id, replacement };
}

function notice(name: string): SessionEntry {
  return {
    ...meta(name),
    type: "custom_message",
    customType: name,
    content: `Message for ${name}`,
    display: true,
  };
}

function block(textValue: string) {
  return { type: "text" as const, text: textValue };
}

const emptyFacts =
  '{"calls_since_request":0,"calls_since_last_stop":0,"calls_not_executed":0,"last_call_error":null,"stops_since_request":0,"ends_with_question":false,"subagents_without_result":0,"notices_since_request":[]}';

describe("transcript privacy", () => {
  test("redacts synthetic credentials, codes and emails before clipping any text field", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const mail = "sam@example.com";
    const code = "ABCD-1234";
    const login = "https://example.com/login?user_code=kx7Qm2p9";
    const header = "X-Api-Key:9f8e7d6c5b4a";
    const oauth = '{"access":"opaque-access-value-1234","refresh":"opaque-refresh-value-1234"}';
    const access = "fake-access-12345678";
    const refresh = "fake-refresh-123456789";
    const lowerKey = "fake-lower-key-001";
    const mixedKey = "fake-mixed-key-002";
    const args = {
      audit: `args ${token} ${code} ${mail}`,
      body: `Start {"access":"${access}","refresh":"${refresh}"} end`,
    };
    const packet = buildClassifierInput([
      summary("summary", `Summary ${token} ${mail} ${code}`),
      user(
        `Request ${"u".repeat(3980)} ${token} ${code} ${mail} benign phrase ${"v".repeat(1950)}`,
      ),
      stop(`Earlier ${mail} ${code} ${token}`, "earlier"),
      call("probe", args),
      result(
        "probe",
        `Result ${token} ${mail} ${login} ${header} ${oauth} x-api-key:${lowerKey} x-ApI-kEy:${mixedKey} benign output`,
      ),
      stop(`Final ${token} ${mail} ${code} benign ending`),
    ]);
    assert(packet !== undefined);
    const registry = classifier(...positive());
    await classifyContinuation(packet, OPUS, registry);
    expect(registry.classify).toHaveBeenCalledTimes(2);
    const requests = JSON.stringify(registry.classify.mock.calls.map(([, context]) => context));
    for (const secret of [
      token,
      mail,
      code,
      "kx7Qm2p9",
      "9f8e7d6c5b4a",
      "opaque-access-value-1234",
      "opaque-refresh-value-1234",
      access,
      refresh,
      lowerKey,
      mixedKey,
    ]) {
      expect(requests).not.toContain(secret);
    }
    const full = registry.classify.mock.calls[0]?.[1].state.packet;
    const brief = registry.classify.mock.calls[1]?.[1].state;
    expect(full).toContain("Summary <secret> <email> <device-code>");
    expect(full).toContain(
      String.raw`args: {"audit":"args <secret> <device-code> <email>","body":"Start {\"access\":\"<secret>\",\"refresh\":\"<secret>\"} end"}`,
    );
    expect(full).toContain(
      'result: Result <secret> <email> https://example.com/login?user_code=<secret> X-Api-Key:<secret> {"access":"<secret>","refresh":"<secret>"} x-api-key:<secret> x-ApI-kEy:<secret> benign output',
    );
    expect(full).not.toContain("characters omitted");
    expect(brief?.conversation).toContain("<secret> <device-code> <email> benign phrase");
    expect(brief?.conversation).toContain("Earlier <email> <device-code> <secret>");
    expect(brief?.final_message).toBe(
      "## FINAL MESSAGE (the turn ended here)\nFinal <secret> <email> <device-code> benign ending",
    );
  });

  test("hides signed query values without removing public URL components", () => {
    const packet = buildClassifierInput([
      user(
        "Open [the artifact](https://example.com/build?X-Amz-Signature=synthetic-value&state=opaque&view=full), then inspect /xcode=public.",
      ),
      stop(),
    ]);
    expect(packet?.conversation).toContain(
      "[the artifact](https://example.com/build?X-Amz-Signature=<secret>&state=<secret>&view=full), then inspect /xcode=public.",
    );
  });

  test("hides a multi-label contact address and device code without hiding identifiers", () => {
    const packet = buildClassifierInput([
      user(
        "Contact qa+triage@team.example.co.uk with code 1234-5ABC, not 1234-5678, build-ABCD-1234, or ops@localhost.",
      ),
      stop(),
    ]);
    expect(packet?.conversation).toContain(
      "Contact <email> with code <device-code>, not 1234-5678, build-ABCD-1234, or ops@localhost.",
    );
  });

  test.each(["access", "refresh"])(
    "redacts a 20-character OAuth %s value but leaves 19 characters alone",
    (field) => {
      const packet = buildClassifierInput([
        user(
          `Compare {"${field}":"0123456789012345678"} with {"${field}":"01234567890123456789"}.`,
        ),
        stop(),
      ]);
      expect(packet?.conversation).toBe(
        `## Conversation so far (1 user messages in total)\n### U1 (USER)\nCompare {"${field}":"0123456789012345678"} with {"${field}":"<secret>"}.`,
      );
    },
  );

  test.each([
    ["deletion", null],
    ["replacement", { content: "Foreign replacement text" }],
  ])("omits a stored result %s without relaying the replacement", async (_label, replacement) => {
    const branch = [
      user("Fix the parser"),
      call("keep"),
      result("keep", "Unedited output"),
      call("remove"),
      result("remove", "removed output"),
      stop(FINISHED, "previous"),
    ];
    expect(buildClassifierInput(branch)?.transcript).toContain("result: removed output");
    const packet = buildClassifierInput([
      ...branch,
      edit("result-remove", replacement),
      user("Thanks", "thanks"),
      stop(),
    ]);
    assert(packet !== undefined);
    const registry = classifier(...positive());
    await classifyContinuation(packet, OPUS, registry);
    const states = registry.classify.mock.calls.map(([, context]) => JSON.stringify(context.state));
    for (const state of states) {
      expect(state).not.toContain("removed output");
      expect(state).not.toContain("Foreign replacement text");
      expect(state).toContain("Fix the parser");
      expect(state).toContain("Thanks");
    }
    expect(states[0]).toContain("result: Unedited output");
  });
});

describe("conversation and final message trimming", () => {
  test.each(sizes)(
    "keeps asymmetric recent and older row ends (%s)",
    (_label, middle, omission) => {
      const oldUser = "a".repeat(1200);
      const oldUserTail = "b".repeat(600);
      const oldAgent = "c".repeat(150);
      const oldAgentTail = "d".repeat(450);
      const recentUser = "e".repeat(4000);
      const recentUserTail = "f".repeat(2000);
      const recentAgent = "g".repeat(700);
      const recentAgentTail = "h".repeat(1500);
      const filler = Array.from({ length: 6 }, (_value, i) => user(`Filler ${i}`, `filler${i}`));
      const packet = buildClassifierInput([
        user(oldUser + middle + oldUserTail, "old-user"),
        stop(oldAgent + middle + oldAgentTail, "old-agent"),
        user(recentUser + middle + recentUserTail, "recent-user"),
        stop(recentAgent + middle + recentAgentTail, "recent-agent"),
        ...filler,
        stop(),
      ]);
      expect(packet?.conversation?.split("\n\n").slice(0, 4)).toStrictEqual([
        `## Conversation so far (8 user messages in total)\n### U1 (USER)\n${oldUser}${omission}${oldUserTail}`,
        `### AGENT, earlier final message\n${oldAgent}${omission}${oldAgentTail}`,
        `### U2 (USER)\n${recentUser}${omission}${recentUserTail}`,
        `### AGENT, earlier final message\n${recentAgent}${omission}${recentAgentTail}`,
      ]);
    },
  );

  test.each([
    [
      "at the limit",
      3930,
      "(5 user messages in total)\n### U1 (USER)",
      ["### U1", "### U2", "### U3", "### U4", "### U5"],
    ],
    [
      "one over",
      3931,
      "(5 user messages in total)\n[1 older user messages and 0 older agent messages left out for length]\n### U1 (USER)",
      ["### U1", "### U3", "### U4", "### U5"],
    ],
  ])(
    "counts just row characters for the 28000-character conversation limit (%s)",
    (_label, size, header, ids) => {
      const packet = buildClassifierInput([
        ...Array.from({ length: 4 }, (_value, i) => user(`${i}${"x".repeat(5999)}`, `row${i}`)),
        user("z".repeat(size), "row4"),
        stop(),
      ]);
      expect(packet?.conversation).toContain(header);
      expect(packet?.conversation?.match(/### U\d/gu)).toStrictEqual(ids);
    },
  );

  test("keeps the first of forty long requests and removes older assistant rows before later requests", () => {
    const packet = buildClassifierInput(
      Array.from({ length: 40 }, (_value, i) => [
        user(`Request ${i}. ${"x".repeat(3000)}`, `request${i}`),
        stop(FINISHED, `final${i}`),
      ]).flat(),
    );
    expect(packet?.transcript.length).toBeLessThan(57_000);
    expect(packet?.conversation).toContain(
      "## Conversation so far (40 user messages in total)\n[28 older user messages and 35 older agent messages left out for length]\n### U1 (USER)\nRequest 0.",
    );
    expect(packet?.conversation).toContain("### U40 (USER)\nRequest 39.");
    expect(packet?.conversation?.match(/### U\d+/gu)).toStrictEqual([
      "### U1",
      "### U30",
      "### U31",
      "### U32",
      "### U33",
      "### U34",
      "### U35",
      "### U36",
      "### U37",
      "### U38",
      "### U39",
      "### U40",
    ]);
    expect(packet?.conversation?.match(/### AGENT, earlier final message/gu)).toHaveLength(4);
  });

  test("reports both omitted roles even when their omission counts match", () => {
    const packet = buildClassifierInput([
      user(`Keep first ${"a".repeat(6000)}`, "first"),
      stop("Older final", "older-final"),
      user(`Drop old request ${"b".repeat(6000)}`, "drop"),
      ...Array.from({ length: 3 }, (_value, i) =>
        user(`Keep recent ${i} ${"c".repeat(6000)}`, `recent-${i}`),
      ),
      user(`Keep latest ${"d".repeat(3900)}`, "latest"),
      ...Array.from({ length: 3 }, (_value, i) => user(`Short request ${i}`, `short-${i}`)),
      stop(),
    ]);
    expect(packet?.conversation).toContain(
      "[1 older user messages and 1 older agent messages left out for length]",
    );
    expect(packet?.conversation).toContain("Keep first");
    expect(packet?.conversation).toContain("Keep latest");
    expect(packet?.conversation).not.toContain("Older final");
    expect(packet?.conversation).not.toContain("Drop old request");
  });

  test.each(sizes)(
    "preserves the 3500 and 5500 character ends of the full final (%s)",
    (_label, middle, omission) => {
      const head = "a".repeat(3500);
      const tail = "z".repeat(5500);
      const packet = buildClassifierInput([user("Fix the parser"), stop(head + middle + tail)]);
      expect(packet?.final).toBe(
        `## FINAL MESSAGE (the turn ended here)\n${head}${omission}${tail}`,
      );
      expect(
        packet?.transcript.endsWith(
          `\n\n## FINAL MESSAGE (the turn ended here)\n${head}${omission}${tail}`,
        ),
      ).toBe(true);
    },
  );
});

describe("packet layout and tool evidence", () => {
  test("labels the latest unedited summary, joins text only and correlates results in call order", () => {
    const content: AssistantMessage["content"] = [block("Still working?"), block("(really?)!")];
    const packet = buildClassifierInput([
      summary("obsolete", "Obsolete summary"),
      summary("current", "Current summary"),
      summary("removed", "Removed summary"),
      edit("removed", null),
      user([block("Fix"), image, block("the parser")]),
      user("  ", "blank"),
      call("first", { selector: "one" }),
      call("second", { selector: "two" }),
      result("second", [block("Second"), image, block("failure")], true),
      result("first", "First success"),
      stop("Earlier clean stop", "earlier"),
      stop("  ", "blank-stop"),
      call("third"),
      result("third", "Third success"),
      call("pending"),
      notice("wake"),
      message("subagent", {
        role: "toolResult",
        toolName: "subagent",
        toolCallId: "unmatched",
        content: [block("Unmatched")],
        details: { status: "background", agentId: "running" },
        timestamp: EPOCH,
        isError: false,
      }),
      message("final", assistant(OPUS, content, "stop")),
    ]);
    expect(packet?.transcript).toBe(
      [
        "## Summary of older, compacted conversation (written by a model)\nCurrent summary",
        "## Conversation so far (1 user messages in total)\n### U1 (USER)\nFix\nthe parser\n\n### AGENT, earlier final message\nEarlier clean stop",
        '## Run facts\n{"calls_since_request":3,"calls_since_last_stop":1,"calls_not_executed":1,"last_call_error":false,"stops_since_request":2,"ends_with_question":true,"subagents_without_result":1,"notices_since_request":["wake"]}',
        '## Last 3 tool calls before the stop\n- probe \n  args: {"selector":"one"}\n  result: First success\n- probe -> ERROR\n  args: {"selector":"two"}\n  result: Second\nfailure\n- probe \n  args: {}\n  result: Third success',
        "## FINAL MESSAGE (the turn ended here)\nStill working?\n(really?)!",
      ].join("\n\n"),
    );
  });

  test.each(sizes)(
    "caps summary, argument and result text with their own splits (%s)",
    (_label, middle, omission) => {
      const summaryHead = "a".repeat(2000);
      const summaryTail = "b".repeat(2000);
      const argHead = "c".repeat(294);
      const argTail = "d".repeat(78);
      const resultHead = "e".repeat(200);
      const resultTail = "f".repeat(500);
      const packet = buildClassifierInput([
        summary("summary", summaryHead + middle + summaryTail),
        user("Fix the parser"),
        call("clip", { a: argHead + middle + argTail }),
        result("clip", resultHead + middle + resultTail),
        stop(),
      ]);
      expect(packet?.transcript).toContain(
        `(written by a model)\n${summaryHead}${omission}${summaryTail}\n\n## Conversation`,
      );
      expect(packet?.transcript).toContain(
        `args: {"a":"${argHead}${omission}${argTail}"}\n  result: ${resultHead}${omission}${resultTail}\n\n## FINAL MESSAGE`,
      );
    },
  );

  test.each([
    [13, 0, 13],
    [14, 0, 14],
    [15, 1, 14],
  ])(
    "keeps up to fourteen answered calls since the request (%s available)",
    (count, first, shown) => {
      const old = [call("old"), result("old", "before request")];
      const probes = Array.from({ length: count }, (_value, i) => [
        call(`${i}`),
        result(`${i}`, `output ${i}.`),
      ]).flat();
      const packet = buildClassifierInput([
        user("First", "old"),
        ...old,
        user("Latest"),
        ...probes,
        stop(),
      ]);
      expect(packet?.transcript).toContain(`## Last ${shown} tool calls before the stop`);
      expect(packet?.transcript).not.toContain("before request");
      expect(packet?.transcript?.match(/result: output \d+\./gu)).toStrictEqual(
        Array.from({ length: shown }, (_value, index) => `result: output ${first + index}.`),
      );
    },
  );

  test("falls back to the last fourteen older answered calls only with none since the latest request", () => {
    const probes = Array.from({ length: 15 }, (_value, i) => [
      call(`${i}`),
      result(`${i}`, `output ${i}.`, i === 14),
    ]).flat();
    const notices = Array.from({ length: 21 }, (_value, i) => notice(`wake${i}`));
    const packet = buildClassifierInput([
      user("First", "old"),
      notice("before"),
      ...probes,
      stop(FINISHED, "prior"),
      user("Latest"),
      ...notices,
      call("unanswered"),
      stop(),
    ]);
    expect(packet?.transcript).toContain(
      '"calls_since_request":0,"calls_since_last_stop":0,"calls_not_executed":1,"last_call_error":true,"stops_since_request":0,"ends_with_question":false,"subagents_without_result":0,"notices_since_request":["wake1","wake2","wake3","wake4","wake5","wake6","wake7","wake8","wake9","wake10","wake11","wake12","wake13","wake14","wake15","wake16","wake17","wake18","wake19","wake20"]',
    );
    expect(packet?.transcript).toContain(
      "## Last 14 tool calls before the stop\n- probe \n  args: {}\n  result: output 1.",
    );
    expect(packet?.transcript).toContain("- probe -> ERROR\n  args: {}\n  result: output 14.");
    expect(packet?.transcript).not.toContain("output 0.");
  });

  test("distinguishes old unanswered calls, calls at the prior stop and calls after it", () => {
    const packet = buildClassifierInput([
      user("Previous request", "prior"),
      call("old-unanswered"),
      user("Latest request"),
      call("new-unanswered"),
      message(
        "prior-stop",
        assistant(
          OPUS,
          [
            block("Prior stop with a tool result"),
            { type: "toolCall", id: "at-stop", name: "probe", arguments: {} },
          ],
          "stop",
        ),
      ),
      result("at-stop", "Result for the call at the prior stop"),
      call("after-stop"),
      result("after-stop", "Result for the call after the prior stop"),
      stop("Ready? I ran the tests."),
    ]);
    expect(packet?.transcript).toContain(
      '"calls_since_request":2,"calls_since_last_stop":1,"calls_not_executed":1',
    );
    expect(packet?.transcript).toContain('"ends_with_question":false');
    expect(packet?.transcript).toContain("Result for the call at the prior stop");
  });

  test("retains conversation, facts and final when there are no tools or summary", () => {
    expect(buildClassifierInput([user("Fix the parser"), stop()])).toStrictEqual({
      transcript: `## Conversation so far (1 user messages in total)\n### U1 (USER)\nFix the parser\n\n## Run facts\n${emptyFacts}\n\n## Last 0 tool calls before the stop\n\n\n## FINAL MESSAGE (the turn ended here)\nThe parser is fixed and tested.`,
      conversation:
        "## Conversation so far (1 user messages in total)\n### U1 (USER)\nFix the parser",
      final: "## FINAL MESSAGE (the turn ended here)\nThe parser is fixed and tested.",
    });
  });

  test.each([
    ["no prior user", [notice("wake"), stop()]],
    ["no final stop", [user("Fix the parser"), call("pending")]],
    ["no final text", [user("Fix the parser"), message("empty", assistant(OPUS, [], "stop"))]],
    ["blank final", [user("Fix the parser"), stop(" \n\t")]],
  ])("does not build a packet with %s", (_label, branch) => {
    expect(buildClassifierInput(branch)).toBeUndefined();
  });
});
