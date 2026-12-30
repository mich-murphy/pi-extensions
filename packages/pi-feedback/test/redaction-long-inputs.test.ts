import { describe, expect, test } from "vitest";
import { redact } from "../../shared/redact.ts";

describe("Long redaction inputs", () => {
  test("keeps four long near misses and still masks the credential after each one", () => {
    for (const fragment of ["a.", "A1-", "token", "http://a:"]) {
      const text = fragment.repeat(Math.ceil(200_000 / fragment.length));
      expect(redact(text)).toBe(text);
      expect(redact(`${text}\npassword=hunter2`)).toBe(`${text}\npassword=<secret>`);
    }
  }, 2000);

  test("masks long URL passwords and retains long usernames and assignment names", () => {
    const username = "u".repeat(3000);
    const key = `TOKEN_${"A".repeat(3000)}`;
    expect(redact(`https://user:${"p".repeat(3000)}@host.example`)).toBe(
      "https://user:<secret>@host.example",
    );
    expect(redact(`https://${username}:hunter2@host.example`)).toBe(
      `https://${username}:<secret>@host.example`,
    );
    expect(redact(`${key}=hunter2value`)).toBe(`${key}=<secret>`);
  });
});
