import { describe, expect, test } from "vitest";
import { failureHint, sendHint } from "../adapter/hints.js";
import type { SendTarget } from "../adapter/hints.js";
import type { SendOutcome } from "../adapter/send.js";

type Refused = Extract<SendOutcome, { tag: "not_admitted" }>;

const refusedCodes = Object.keys({
  forbidden: true,
  unavailable: true,
  no_route: true,
  link_down: true,
  id_conflict: true,
  invalid_correlation: true,
  delivery_too_large: true,
  expired: true,
  protocol_error: true,
  cancelled: true,
  overloaded: true,
} satisfies Record<Refused["code"], true>);

const remote: SendTarget = {
  machine: "laptop",
  scopeId: "team",
  local: false,
  joined: true,
  answer: false,
};

const targets: ReadonlyArray<SendTarget> = [
  remote,
  { ...remote, answer: true },
  { ...remote, machine: "dev-01", local: true },
  { ...remote, joined: false },
];

const forbidden = { tag: "not_admitted", code: "forbidden" };

describe("send hints say what happened to the message", () => {
  test.each(["overloaded"])(
    "a %s refusal says not delivered, never that it may have arrived",
    (code) => {
      const hint = sendHint({ tag: "not_admitted", code }, remote);
      expect(hint).toMatch(/^Not delivered\./u);
      expect(hint).not.toMatch(/may have arrived/u);
    },
  );
  test.each(["unavailable"])(
    "an unknown (%s) outcome says it may have arrived and not to resend",
    (code) => {
      const hint = sendHint({ tag: "unknown", code }, remote);
      expect(hint).toMatch(/^It may have arrived\./u);
      expect(hint).toMatch(/Do not send it/u);
      expect(hint).toMatch(/retryOf/u);
    },
  );
  test("only a missing route, a down link or a spent budget say sending again cannot duplicate the message", () => {
    for (const target of targets) {
      const safe = refusedCodes.filter((code) =>
        /cannot duplicate/u.test(sendHint({ tag: "not_admitted", code }, target)),
      );

      expect(safe).toStrictEqual(["no_route", "link_down", "expired"]);
    }
  });
  test("a link_down refusal names the machine and says the session may still exist", () => {
    const hint = sendHint(
      { tag: "not_admitted", code: "link_down" },
      { ...remote, machine: "dev-01" },
    );

    expect(hint).toMatch(/^Not delivered\. The link to dev-01 is down/u);
    expect(hint).toMatch(/may still exist/u);
    expect(hint).toMatch(/waitSeconds/u);
    expect(hint).not.toMatch(/discarded|no longer exists/u);
  });
  test("a missing route no longer claims unread messages were discarded", () => {
    const hint = sendHint({ tag: "not_admitted", code: "no_route" }, remote);
    expect(hint).not.toMatch(/discarded|no longer exists/u);
    expect(hint).toMatch(/peers_list/u);
  });
});

describe("a forbidden send says which rule refused it", () => {
  test("a new message to another machine names that machine, push and the scope", () => {
    expect(sendHint(forbidden, remote)).toBe(
      "Not delivered. laptop refused it: the tailnet policy does not grant this machine `push` on laptop in scope team, so at most a reply to a message that session sent you can go through. Do not retry; tell the user, who can add `push` to the grant or pass the message on.",
    );
  });
  test("an answer to another machine names push, reply and the reply window", () => {
    expect(sendHint(forbidden, { ...remote, answer: true })).toBe(
      "Not delivered. laptop refused it: the tailnet policy does not grant this machine `push` on laptop in scope team, and either does not grant `reply` or the message it answers has no open reply window (one reply and at most 8 updates, within 600 seconds of being sent). Do not retry; tell the user.",
    );
  });
  test.each([false, true])(
    "a message to this machine names its own configuration (answer: %s)",
    (answer) => {
      expect(sendHint(forbidden, { ...remote, machine: "dev-01", local: true, answer })).toBe(
        "Not delivered. This machine's peers configuration does not grant `push` in scope team. Do not retry; tell the user, who can turn it on under Permissions in `/peers setup`.",
      );
    },
  );
  test.each([false, true])(
    "a refusal names the scope this session has not joined (local: %s)",
    (local) => {
      expect(sendHint(forbidden, { ...remote, local, joined: false })).toBe(
        "Not delivered. This session has not joined scope team. Do not retry; tell the user, who can use `/peers status` to choose a joined scope.",
      );
    },
  );
  test("no send gets the generic text kept for listing and the extension channel", () => {
    const generic = failureHint("forbidden");
    expect(generic).toBe("The peers configuration does not allow this. Do not retry.");

    for (const target of targets) {
      const hint = sendHint(forbidden, target);
      expect(hint).toMatch(/^Not delivered\./u);
      expect(hint).not.toContain(generic);
      expect(hint).not.toMatch(/may have arrived/u);
    }
  });
});
