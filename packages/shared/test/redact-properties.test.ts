import { sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.ts";
import { redact } from "../redact.ts";

const a = (length: number) => "a".repeat(length);

const tokenFamilies = [
  ["OpenAI", `sk-${a(18)}_-`, `sk-${a(19)}`, `sk-${a(18)}!a`],
  ...["ghp_", "gho_", "ghu_", "ghs_", "ghr_"].map((prefix) => [
    prefix,
    `${prefix}${a(20)}`,
    `${prefix}${a(19)}`,
    `${prefix}${a(19)}_`,
  ]),
  ["GitHub fine-grained", `github_pat_${a(19)}_`, `github_pat_${a(19)}`, `github_pat_${a(19)}-`],
  ...["xoxa-", "xoxb-", "xoxe-", "xoxp-", "xoxr-", "xoxs-"].map((prefix) => [
    prefix,
    `${prefix}${a(9)}-`,
    `${prefix}${a(9)}`,
    `${prefix}${a(9)}_`,
  ]),
  ...["AKIA", "ASIA"].map((prefix) => [
    prefix,
    `${prefix}0123456789ABCDEF`,
    `${prefix}0123456789ABCDE`,
    `${prefix}0123456789ABCDEf`,
  ]),
  ["Google", `AIza${a(33)}_-`, `AIza${a(34)}`, `AIza${a(34)}!`],
  ["npm", `npm_${a(36)}`, `npm_${a(35)}`, `npm_${a(35)}_`],
  ...["rk_test_", "rk_live_", "rk_prod_", "sk_test_", "sk_live_", "sk_prod_"].map((prefix) => [
    prefix,
    `${prefix}${a(10)}`,
    `${prefix}${a(9)}`,
    `${prefix}${a(9)}_`,
  ]),
  ["GitLab", `glpat-${a(18)}_-`, `glpat-${a(19)}`, `glpat-${a(19)}!`],
  ["Hugging Face", `hf_${a(33)}Z`, `hf_${a(33)}`, `hf_${a(33)}!`],
  [
    "JWT",
    "eyJabcde_-1.abcd_-12.abcd_-12",
    "eyJabcde_-.abcd_-12.abcd_-12",
    "eyJabcde_-1.abcd!/12.abcd_-12",
  ],
] satisfies Array<Array<string>>;

describe("redact", () => {
  test.each(tokenFamilies)(
    "masks %s at its minimum, but not short, broken or embedded lookalikes",
    (_name, token, short, broken) => {
      expect(redact(`${token}, (${token});\t${token}\n${token}\r${token}`)).toBe(
        "<secret>, (<secret>);\t<secret>\n<secret>\r<secret>",
      );
      const nonSecrets = `${short} | ${broken} | X${token}`;
      expect(redact(nonSecrets)).toBe(nonSecrets);
    },
  );

  test("masks a bare provider token after an ordinary space in prose", () => {
    expect(redact("received ghp_a9B8c7D6e5F4g3H2i1J0 from the fixture")).toBe(
      "received <secret> from the fixture",
    );
  });

  test("masks a JWT through the end of a signature longer than eight characters", () => {
    expect(redact("reply (eyJabcde_-1.abcd_-12.sig_ABC-def90123456789), then continued")).toBe(
      "reply (<secret>), then continued",
    );
  });

  test("masks all alphanumerics in a Hugging Face token longer than the minimum", () => {
    expect(redact("fixture (hf_a123456789B123456789c123456789D123456789e123456789); ready")).toBe(
      "fixture (<secret>); ready",
    );
  });

  test("keeps literal line escapes and masks to the end of variable-length token bodies", () => {
    expect(redact(String.raw`echo\nsk-${a(24)}\rghp_${a(29)}\tsk_live_${a(99)}!`)).toBe(
      String.raw`echo\n<secret>\r<secret>\t<secret>!`,
    );
  });

  test("leaves unsupported token families, overlong AWS IDs and JWTs with short segments", () => {
    const input = `ghz_${a(22)} xoxc-${a(16)} pk_test_${a(20)} sk_dev_${a(20)} AKIA0123456789ABCDEFa ASIA0123456789ABCDEF1 eyJabcdefgh.abcdefg.abcdefgh eyJabcdefgh.abcdefgh.abcdefg`;
    expect(redact(input)).toBe(input);
  });

  test("masks private keys through the nearest end marker or EOF while keeping public keys", () => {
    expect(
      redact(
        [
          "before -----BEGIN EC PRIVATE KEY-----",
          "first secret",
          "-----END EC PRIVATE KEY-----",
          "middle -----BEGIN PUBLIC KEY-----",
          "keep this",
          "-----END PUBLIC KEY-----",
          "after -----BEGIN PRIVATE KEY-----",
          "unfinished secret",
        ].join("\n"),
      ),
    ).toBe(
      "before <secret>\nmiddle -----BEGIN PUBLIC KEY-----\nkeep this\n-----END PUBLIC KEY-----\nafter <secret>",
    );
  });

  test("masks all recognized Slack webhook paths without touching ordinary links or short paths", () => {
    expect(
      redact(
        "(https://hooks.slack.com/services/aB0+/_-123), http://hooks.slack.com/workflows/ab_C-01234; hooks.slack.com/triggers/AB01234567! hooks.slack.com/services/123456789 hooks.slack.com/examples/1234567890",
      ),
    ).toBe(
      "(<secret>), <secret>; <secret>! hooks.slack.com/services/123456789 hooks.slack.com/examples/1234567890",
    );
  });

  test("keeps a mixed-case Slack route but masks the lowercase webhook", () => {
    expect(
      redact(
        "routes: (https://hooks.slack.com/Services/1234567890), (https://hooks.slack.com/services/1234567890).",
      ),
    ).toBe("routes: (https://hooks.slack.com/Services/1234567890), (<secret>).");
  });

  test("masks auth while keeping author and auth_type metadata", () => {
    expect(redact("author=Alice auth=q auth_type=basic")).toBe(
      "author=Alice auth=<secret> auth_type=basic",
    );
  });

  test.each([
    ["zero", "api_key=0", "api_key=<secret>"],
    ["passwd alias", "passwd=q next", "passwd=<secret> next"],
    ["sessid assignment", "sessid=session42 next", "sessid=<secret> next"],
    ["shell assignment", "PGPASSWORD=x psql", "PGPASSWORD=<secret> psql"],
    ["decorated name", "a.APIKEY_1=q", "a.APIKEY_1=<secret>"],
    ["dash and colon equals", "service.Api-Key := q", "service.Api-Key := <secret>"],
    ["quoted key", `'PASSWORD' = "two words"`, `'PASSWORD' = "<secret>"`],
    ["colon at end of line", "password: xyz\nPORT: 1", "password: <secret>\nPORT: 1"],
    ["colon with quoted value", "password: 'two words' then", "password: '<secret>' then"],
    ["flag and argument", "--password value --host db", "--password <secret> --host db"],
    ["flag with equals", "--password=value --host db", "--password=<secret> --host db"],
    ["unquoted key and internal semicolon", "api_key=000000;0", "api_key=<secret>"],
    ["unquoted password and internal semicolon", "password=hunter2;more", "password=<secret>"],
    ["unquoted token and internal semicolon", "token=abcdefgh;ijk", "token=<secret>"],
    ["terminal semicolon", " api_key=0000000;\n", " api_key=<secret>;\n"],
    [
      "quoted internal and terminal punctuation",
      "password='ab;c,;'; then",
      "password='<secret>,;'; then",
    ],
    [
      "escaped quote",
      String.raw`password="first \"second\" third" next`,
      'password="<secret>" next',
    ],
    ["literal newline", String.raw`PASSWORD=xyz\nPORT=1`, String.raw`PASSWORD=<secret>\nPORT=1`],
  ])(
    "masks a credential assignment without damaging its envelope: %s",
    (_name, input, expected) => {
      expect(redact(input)).toBe(expected);
    },
  );

  test("redacts a quoted environment value inside JSON without corrupting JSON", () => {
    const redacted = redact(
      JSON.stringify({ path: ".env", content: 'API_KEY="abcdefghijkl1234"\nPORT=1' }),
    );
    const expected = { path: ".env", content: 'API_KEY="<secret>"\nPORT=1' };
    expect(redacted).toBe(JSON.stringify(expected));
    expect(JSON.parse(redacted)).toStrictEqual(expected);
  });

  test.each([
    ["URL userinfo", "postgres://admin:s3cret@db/app", "postgres://admin:<secret>@db/app"],
    [
      "URL with an empty username",
      "open postgres://:fake@db/app now",
      "open postgres://:<secret>@db/app now",
    ],
    [
      "equals-delimited Basic header",
      "before Authorization=Basic Z after",
      "before Authorization=Basic <secret> after",
    ],
    ["short curl flag", "curl -u alpha:s https://host", "curl -u alpha:<secret> https://host"],
    [
      "long curl flag",
      "curl --user 'alpha:s' https://host",
      "curl --user 'alpha:<secret>' https://host",
    ],
    [
      "curl flag with equals",
      'curl --user="alpha:s" https://host',
      'curl --user="alpha:<secret>" https://host',
    ],
    ...["Bearer", "Basic", "Token", "Digest", "Bot", "Negotiate"].map((scheme) => [
      scheme,
      `Authorization: ${scheme} z\nProxy-Authorization: ${scheme}\tz`,
      `Authorization: ${scheme} <secret>\nProxy-Authorization: ${scheme}\t<secret>`,
    ]),
    [
      "cookie headers",
      'Cookie: x=a; y=b\r\nSet-Cookie: z=c; HttpOnly\nnext "Cookie: x=a" tail',
      'Cookie: <secret>\r\nSet-Cookie: <secret>\nnext "Cookie: <secret>" tail',
    ],
    [
      "standalone Bearer",
      "Bearer Z\n  bearer\tZ!\r\nnext",
      "Bearer <secret>\n  bearer\t<secret>!\r\nnext",
    ],
    [
      "inline Bearer boundary",
      "got Bearer a1._~+/=-XYZ! now | got Bearer a1._~+/=-XY! now",
      "got Bearer <secret>! now | got Bearer a1._~+/=-XY! now",
    ],
  ])(
    "redacts authentication without changing the scheme or adjacent evidence: %s",
    (_name, input, expected) => {
      expect(redact(input)).toBe(expected);
    },
  );

  test("redacts independent credentials in one JSON object and keeps safe keys and content", () => {
    const input = {
      path: ".env",
      command: "curl -u admin:x https://example.test:443/",
      content: `Authorization: Bearer Z\n  Cookie: x=1; y=2\nTOKEN=ghp_${a(20)}\nPGPASSWORD=x psql\nPORT=1`,
    };
    const expected = {
      path: ".env",
      command: "curl -u admin:<secret> https://example.test:443/",
      content:
        "Authorization: Bearer <secret>\n  Cookie: <secret>\nTOKEN=<secret>\nPGPASSWORD=<secret> psql\nPORT=1",
    };
    expect(redact(JSON.stringify(input))).toBe(JSON.stringify(expected));
  });

  test("keeps lookalike prose, flags, URLs, header names and metadata byte for byte", () => {
    const safe = [
      "password: expected the",
      "Error: invalid token: expected 40 chars",
      "password == expected",
      "--password --host db",
      "got Bearer abc! now",
      "https://example.test:443/path",
      "X-Authorization: expected words",
      "X-Cookie: keep me",
      "max_tokens=40",
      "token_count=4",
      "author=Alice",
      "auth_type=basic",
      "passwordless=yes",
      "public_key=ssh-rsa",
      "api_key_file=/tmp/id",
      "token_url=https://example.test/",
      "CLIENT_SECRETID=123",
    ].join("\n");
    expect(redact(safe)).toBe(safe);
    expect(redact(`${safe}\npassword=changeme`)).toBe(`${safe}\npassword=<secret>`);
  });

  test.each([
    "${API_KEY}",
    "<your-key>",
    "$GITHUB_TOKEN",
    "%TOKEN%",
    "{{ token }}",
    "***",
    "xxx",
    "...",
    "process.env.API_KEY",
    "null",
    "true",
    "[Filtered]",
    "<secret>",
  ])("keeps the placeholder %j instead of changing its spelling", (placeholder) => {
    const input = `password='${placeholder}'`;
    expect(redact(input)).toBe(input);
  });

  test.each([
    [
      "quoted Python environment lookup",
      `password="os.environ['API_KEY']"`,
      `password="local.value['API_KEY']"`,
      'password="<secret>"',
    ],
    [
      "shell variable beginning with an underscore",
      'password="$_app_password"',
      'password="_app_password"',
      'password="<secret>"',
    ],
    ["six dots", "password='......'", "password='.....x'", "password='<secret>'"],
  ])(
    "keeps a placeholder byte for byte while masking a nearby literal: %s",
    (_name, placeholder, literal, masked) => {
      expect(redact(`${placeholder}; then ${literal}`)).toBe(`${placeholder}; then ${masked}`);
    },
  );

  test.each([
    ["less inside a word", "lesson_token=q", "lesson_token=<secret>"],
    ["name before the credential word", "user_name_password=q", "user_name_password=<secret>"],
    ["key_id before the credential word", "key_id_secret=q", "key_id_secret=<secret>"],
    ["public after another word", "non_public_token=q", "non_public_token=<secret>"],
    ["a value ending in a placeholder word", "password=my-example", "password=<secret>"],
    [
      "a curl password that looks like a safe name",
      "curl -u bob:author x",
      "curl -u bob:<secret> x",
    ],
    [
      "two spaces after an inline Bearer",
      "got Bearer  abcdef123456 now",
      "got Bearer  <secret> now",
    ],
    ["two spaces after a standalone Bearer", "Bearer  Z", "Bearer  <secret>"],
    [
      "a URL with a longer username after a path with a colon",
      "http://host:path/https://user:p@db",
      "http://host:path/https://user:<secret>@db",
    ],
  ])("masks a credential that resembles a safe case: %s", (_name, input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  test.each(["secret=****", "secret=xxxx", "this API accepts Bearer tokens"])(
    "keeps the longer placeholder or prose %j",
    (safe) => {
      expect(redact(safe)).toBe(safe);
    },
  );

  test("does not swallow an independent URL before another URL's credential", () => {
    expect(redact("https://example.test:443/https://u:p@host")).toBe(
      "https://example.test:443/https://u:<secret>@host",
    );
    expect(redact("https://example.test:443/")).toBe("https://example.test:443/");
  });

  test.each([
    ["a.", 100_000],
    ["A1-", 66_667],
    ["token", 40_000],
    ["http://a:", 22_223],
  ])("leaves a 200k run of %j intact before a real password", (fragment, repeats) => {
    const prefix = fragment.repeat(repeats);
    expect(redact(prefix)).toBe(prefix);
    expect(redact(`${prefix} password=actual`)).toBe(`${prefix} password=<secret>`);
  });

  test("keeps the whole long username and credential name while masking a long password", () => {
    const username = "u".repeat(3000);
    const password = "p".repeat(3000);
    const name = `api_key_${a(2992)}`;
    expect(redact(`postgres://${username}:${password}@db/app\n${name}=${password}`)).toBe(
      `postgres://${username}:<secret>@db/app\n${name}=<secret>`,
    );
  });
});

const secretCharacters = text({ alphabet: "abcdef0123456789", minSize: 1, maxSize: 30 });
const credential = sampledFrom([
  "password",
  "API_KEY",
  "Access-Key",
  "session_id",
  "TOKEN",
  "Credentials",
]);
const styles = sampledFrom([
  ["", "=", ""],
  ["", " := '", "'"],
  ['"', '": "', '"'],
  ["run --", ' "', '"'],
] as const);
const surroundings = sampledFrom([
  ["", ""],
  ["changed configuration\n", "\nPORT=1"],
] as const);

function jsonMessage(content: string): string {
  return JSON.stringify({ message: content });
}

function identity(content: string): string {
  return content;
}

const encoders = sampledFrom([jsonMessage, identity]);

describe("redact properties", () => {
  test("decorated assignments mask only the secret across punctuation, syntax and JSON escaping", () => {
    assertHegel(propertySettings(80), (tc) => {
      const key = `${tc.draw(sampledFrom(["", "build.", "DB-", "_app_"]))}${tc.draw(credential)}${tc.draw(sampledFrom(["", "_1", "-2"]))}`;
      const secret = `${tc.draw(secretCharacters)}${tc.draw(sampledFrom(["", ",", ";"]))}q`;
      const suffix = tc.draw(sampledFrom(["", ",", ";", ",;"]));
      const [start, separator, close] = tc.draw(styles, "syntax");
      const [head, tail] = tc.draw(surroundings, "surroundings");
      const encode = tc.draw(encoders);
      const before = `${head}${start}${key}${separator}`;
      const after = `${suffix}${close}${tail}`;
      expect(redact(encode(`${before}${secret}${after}`))).toBe(
        encode(`${before}<secret>${after}`),
      );
    });
  });

  test("mixed credentials are independently masked without damaging surrounding evidence", () => {
    assertHegel(propertySettings(60), (tc) => {
      const user = tc.draw(text({ alphabet: "abcXYZ012", minSize: 1, maxSize: 16 }));
      const secret = `${tc.draw(secretCharacters)}q`;
      const curl = tc.draw(sampledFrom(["-u ", "--user ", "--user="]));
      const auth = tc.draw(
        sampledFrom(["Authorization: Bearer", "Proxy-Authorization: Basic", "Authorization: Bot"]),
      );
      const cookie = tc.draw(sampledFrom(["Cookie", "Set-Cookie"]));
      const token = tc.draw(sampledFrom(["ghp_", "sk-", "glpat-"]));
      const body = tc.draw(text({ alphabet: "aZ09", minSize: 20, maxSize: 40 }));
      const safe = tc.draw(sampledFrom(["PORT=1", "token_count=72", "password == expected"]));
      const lead = tc.draw(sampledFrom(["", "received credential "]));
      const input = `${lead}${token}${body}\ncurl ${curl}${user}:${secret} https://host:443/\n${auth} ${secret}\n${cookie}: token=${secret}; flag=2\n${safe}`;
      const expected = `${lead}<secret>\ncurl ${curl}${user}:<secret> https://host:443/\n${auth} <secret>\n${cookie}: <secret>\n${safe}`;
      expect(redact(input)).toBe(expected);
    });
  });
});
