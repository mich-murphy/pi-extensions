import { describe, expect, test } from "vitest";
import { redact } from "../../shared/redact.ts";

const tokens = [
  { family: "OpenAI", prefix: "sk-", body: "a_0123456789-AbcdefG", invalid: "+" },
  ...["p", "o", "u", "s", "r"].map((kind) => ({
    family: `GitHub ${kind}`,
    prefix: `gh${kind}_`,
    body: "Ab0123456789cdefghij",
    invalid: "_",
  })),
  {
    family: "GitHub fine-grained",
    prefix: "github_pat_",
    body: "Ab0123456789cdefghi_",
    invalid: "-",
  },
  ...["a", "b", "e", "p", "r", "s"].map((kind) => ({
    family: `Slack ${kind}`,
    prefix: `xox${kind}-`,
    body: "1-Abcdefg2",
    invalid: "_",
  })),
  { family: "AWS access", prefix: "AKIA", body: "ABCDEFGHIJKLMNOP", invalid: "p" },
  { family: "AWS temporary", prefix: "ASIA", body: "ABCDEFGHIJKLMNOP", invalid: "p" },
  { family: "Google", prefix: "AIza", body: `_-09${"a".repeat(31)}`, invalid: "+" },
  { family: "npm", prefix: "npm_", body: "abcdefghijklmnopqrstuvwxyz0123456789", invalid: "_" },
  ...["sk", "rk"].flatMap((kind) =>
    ["test", "live", "prod"].map((mode) => ({
      family: `Stripe ${kind} ${mode}`,
      prefix: `${kind}_${mode}_`,
      body: "aB01234567",
      invalid: "_",
    })),
  ),
  { family: "GitLab", prefix: "glpat-", body: "a_0123456789-AbcdefG", invalid: "+" },
  { family: "Hugging Face", prefix: "hf_", body: `a0${"B".repeat(32)}`, invalid: "_" },
];

describe("Recognized credential tokens", () => {
  test.each(tokens)(
    "masks $family at its minimum but not short, malformed or embedded lookalikes",
    ({ prefix, body, invalid }) => {
      const credential = `${prefix}${body}`;
      const short = `${prefix}${body.slice(0, -1)}`;
      const malformed = `${short}${invalid}`;
      const safe = `${short}, ${malformed}, a${credential}, 1${credential}`;
      expect(redact(`${credential} / (${credential}) ${safe}`)).toBe(
        `<secret> / (<secret>) ${safe}`,
      );
    },
  );

  test("masks complete variable-length provider credentials without cutting a suffix loose", () => {
    const openAi = ["ant-", "svcacct-", "admin-", "ant-admin01-"].map(
      (prefix) => `sk-${prefix}${"a".repeat(24)}`,
    );
    const credentials = [
      ...openAi,
      `ghp_${"A".repeat(36)}`,
      `github_pat_${"A_".repeat(14)}`,
      `glpat-${"A_".repeat(14)}`,
      `hf_${"A".repeat(40)}`,
      "xoxb-1234567890-abcdef",
      "xoxe-1-abcdefghijkl",
      "sk_live_abcdefghij1234",
      "rk_test_abcdefghij1234",
      `rk_prod_${"A".repeat(99)}`,
    ];
    expect(redact(credentials.join(" | "))).toBe(
      Array.from({ length: 13 }, () => "<secret>").join(" | "),
    );
  });

  test("keeps AWS IDs with an extra alphanumeric byte and tokens with unrecognized prefixes", () => {
    const safe = `AKIAABCDEFGHIJKLMNOPQ ASIAABCDEFGHIJKLMNOPz ghx_${"a".repeat(20)} xoxz-${"a".repeat(10)} sk_dev_${"b".repeat(10)}`;
    expect(redact(safe)).toBe(safe);
  });

  test("requires each of the three JWT segments to meet its own minimum", () => {
    const safe =
      "eyJa_2-567.abC_1234.ABC-1234 eyJa_2-5678.abC_123.ABC-1234 eyJa_2-5678.abC_1234.ABC-123 eyJa_2-5678.abC+1234.ABC-1234 xeyJa_2-5678.abC_1234.ABC-1234";
    expect(
      redact(
        `(eyJa_2-5678.abC_1234.ABC-1234) eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4 ${safe}`,
      ),
    ).toBe(`(<secret>) <secret> ${safe}`);
  });

  test("masks each private-key block through its nearest end or through end of input", () => {
    const openSsh =
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\ndef\n-----END OPENSSH PRIVATE KEY-----";
    const rsa = "-----BEGIN RSA PRIVATE KEY-----\r\nFAKE\r\n-----END RSA PRIVATE KEY-----";
    const safe = "-----BEGIN PUBLIC KEY-----\nkeep\n-----END PUBLIC KEY-----";
    expect(
      redact(`before ${openSsh} after ${rsa} ${safe} -----BEGIN PRIVATE KEY-----\nunfinished\nEOF`),
    ).toBe(`before <secret> after <secret> ${safe} <secret>`);
  });

  test.each([
    ["https://hooks.slack.com/services/", "T0000/B0000/abcdefghij"],
    ["hooks.slack.com/services/", "A1+/_-bcde"],
    ["http://hooks.slack.com/workflows/", "A1+/_-bcde"],
    ["hooks.slack.com/triggers/", "A1+/_-bcde"],
  ])("masks the whole webhook at %s but not a short body or unrecognized path", (url, body) => {
    const short = `${url}123456789`;
    const malformed = `${url}123456789%`;
    const unrelated = "https://hooks.slack.com/examples/abcdefghij";
    expect(redact(`post ${url}${body} failed; ${short} ${malformed} ${unrelated}`)).toBe(
      `post <secret> failed; ${short} ${malformed} ${unrelated}`,
    );
  });

  test.each([String.raw`\n`, String.raw`\r`, String.raw`\t`, "\n", "\t"])(
    "keeps the separator %j while masking the credentials immediately after it",
    (separator) => {
      const safe = `${separator}sk-short ${separator}hf_word ${separator}npm_install ${separator}sk-${"a".repeat(19)} ${separator}ghp_${"b".repeat(19)} x${separator}AKIAABCDEFGHIJKLMNO`;
      expect(
        redact(
          `echo${separator}sk-${"a".repeat(24)} done ${separator}ghp_${"b".repeat(36)} x${separator}AKIAABCDEFGHIJKLMNOP ${safe}`,
        ),
      ).toBe(`echo${separator}<secret> done ${separator}<secret> x${separator}<secret> ${safe}`);
    },
  );

  test("keeps ordinary escaped text and Windows paths", () => {
    const safe = String.raw`a\nb\tc C:\new\task-runner-config-file`;
    expect(redact(safe)).toBe(safe);
  });
});
