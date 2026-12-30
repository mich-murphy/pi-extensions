import { sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.ts";
import { redact } from "../../shared/redact.ts";

const keywords = sampledFrom([
  "APIKEY",
  "api_key",
  "access-key",
  "privateKey",
  "Secret",
  "pAsSwOrD",
  "passwd",
  "PWD",
  "ToKeN",
  "Credential",
  "credentials",
  "Auth",
  "SESSION_ID",
  "session-id",
  "SessID",
  "Cookie",
]);
const heads = sampledFrom(["", "error: ", "env\n", "(", "$ "]);
const tails = ["", "\n", " next", "\tend; more", "\nPORT=1"];
const lineTails = ["", "\n", "\r\nPORT=1", String.raw`\nPORT=1`];
const identity = (value: string) => value;

describe("Composed credential redaction", () => {
  test("masks generated secrets in shell assignments, config, JSON and command flags", () => {
    assertHegel(propertySettings(160), (tc) => {
      const prefix = tc.draw(sampledFrom(["", "DB_", "my", "X-", "aws_", "PG"]));
      const suffix = tc.draw(sampledFrom(["", "_1", "S", "_value", "2"]));
      const name = `${prefix}${tc.draw(keywords)}${suffix}`;
      const head = tc.draw(heads);
      const secret = tc.draw(text({ minSize: 1, maxSize: 30, alphabet: "ABgjk056!@#^&+/~_" }));
      const style = tc.draw(
        sampledFrom([
          [`${name}=`, "", tails, identity],
          [`${name} = `, "", tails, identity],
          [`${name} := `, "", tails, identity],
          [`export ${name}=`, "", tails, identity],
          [`${name}: `, "", lineTails, identity],
          [`${name}="`, '"', tails, identity],
          [`${name}='`, "'", tails, identity],
          [`{"${name}":"`, '"}', tails, identity],
          [`--${name}=`, "", tails, identity],
          [`--${name} `, "", tails, identity],
          [`${name}="`, '"', tails, JSON.stringify],
        ] as const),
      );
      const [left, right, endings, encode] = style;
      const tail = tc.draw(sampledFrom(endings));
      expect(redact(encode(`${head}${left}${secret}${right}${tail}`))).toBe(
        encode(`${head}${left}<secret>${right}${tail}`),
      );
    });
  });

  test("distinguishes generated internal separators from punctuation after a value", () => {
    assertHegel(propertySettings(160), (tc) => {
      const decoration = text({ maxSize: 4, alphabet: "_b4f7q" });
      const name = `test_${tc.draw(decoration)}${tc.draw(keywords)}${tc.draw(decoration)}`;
      const head = tc.draw(heads);
      const leftHalf = tc.draw(text({ minSize: 3, maxSize: 11, alphabet: "abz012,;." }));
      const inside = tc.draw(sampledFrom([",", ";", ",;"]));
      const rightHalf = tc.draw(text({ minSize: 3, maxSize: 10, alphabet: "abz012,;." }));
      const punctuation = tc.draw(text({ maxSize: 2, alphabet: ",;" }));
      const style = tc.draw(
        sampledFrom([
          [`${name}=`, "", tails, identity],
          [`${name}: `, "", lineTails, identity],
          [`${name}='`, "'", tails, identity],
          [`${name}="`, '"', tails, identity],
          [`{"${name}":"`, '"}', tails, identity],
          [`${name}="`, '"', tails, JSON.stringify],
        ] as const),
      );
      const [left, right, endings, encode] = style;
      const tail = tc.draw(sampledFrom(endings));
      const value = `${leftHalf}${inside}${rightHalf}0`;
      expect(redact(encode(`${head}${left}${value}${punctuation}${right}${tail}`))).toBe(
        encode(`${head}${left}<secret>${punctuation}${right}${tail}`),
      );
    });
  });

  test("masks mixed generated credentials while preserving embedded tokens and placeholders", () => {
    assertHegel(propertySettings(120), (tc) => {
      const token = tc.draw(
        sampledFrom([
          `sk-${"A".repeat(20)}`,
          `ghp_${"B".repeat(20)}`,
          `github_pat_${"C".repeat(20)}`,
          `xoxb-${"D".repeat(10)}`,
          `AKIA${"E".repeat(16)}`,
          `AIza${"F".repeat(35)}`,
          `npm_${"G".repeat(36)}`,
          `rk_test_${"H".repeat(10)}`,
          `glpat-${"I".repeat(20)}`,
          `hf_${"J".repeat(34)}`,
        ]),
      );
      const name = tc.draw(sampledFrom(["synthetic", "other-user"]));
      const curlFlag = tc.draw(sampledFrom(["-u", "--user"]));
      const header = tc.draw(sampledFrom(["Authorization: Basic", "Proxy-Authorization: Token"]));
      const cookie = tc.draw(sampledFrom(["Cookie", "Set-Cookie"]));
      const safeName = tc.draw(sampledFrom(["token_count", "secret-file", "auth.type"]));
      const placeholder = tc.draw(sampledFrom(["${PASSWORD}", "<your-key>", "{{ password }}"]));
      const secret = tc.draw(text({ minSize: 2, maxSize: 20, alphabet: "abZ01234_" }));
      const safe = `word${token}\n${safeName}=alpha password="${placeholder}"`;
      const input = [
        `(${token})`,
        `postgres://${name}:${secret}@test.invalid/db`,
        `curl ${curlFlag} "${name}:${secret}" -H "${header} ${secret}"`,
        `${cookie}: sid=${secret}; theme=dark`,
        `  Bearer ${secret}!`,
        safe,
      ];
      expect(redact(input.join("\n"))).toBe(
        [
          "(<secret>)",
          `postgres://${name}:<secret>@test.invalid/db`,
          `curl ${curlFlag} "${name}:<secret>" -H "${header} <secret>"`,
          `${cookie}: <secret>`,
          "  Bearer <secret>!",
          safe,
        ].join("\n"),
      );
    });
  });
});
