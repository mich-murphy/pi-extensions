import { describe, expect, test } from "vitest";
import { redact } from "../../shared/redact.ts";

describe("Credential values", () => {
  test.each([
    ["api_key=0", "api_key=<secret>"],
    ["PGPASSWORD=x psql", "PGPASSWORD=<secret> psql"],
    ["password=hunter2", "password=<secret>"],
    ["export DB_PASSWORD=hunter2", "export DB_PASSWORD=<secret>"],
    ["MYSQL_PWD=pw mysql", "MYSQL_PWD=<secret> mysql"],
    ["client_secret=abc123", "client_secret=<secret>"],
    ["aws_secret_access_key = wJalr", "aws_secret_access_key = <secret>"],
    ["SESSION_ID=a1b2", "SESSION_ID=<secret>"],
    ["credentials=u:p", "credentials=<secret>"],
    ["private_key: abc", "private_key: <secret>"],
    ["token := abc", "token := <secret>"],
    ["password: hunter2", "password: <secret>"],
    ["  db_password: 'hunter2'\n  host: db", "  db_password: '<secret>'\n  host: db"],
    ['{"password":"hunter2","user":"bob"}', '{"password":"<secret>","user":"bob"}'],
    ["mysql -u root --password=hunter2 db", "mysql -u root --password=<secret> db"],
    ["mysql --password hunter2 db", "mysql --password <secret> db"],
    ['password="FAKE Z"', 'password="<secret>"'],
    ["--password 'FAKE\tZ' next", "--password '<secret>' next"],
    ['mysql -u root --password="hunter2secret" db', 'mysql -u root --password="<secret>" db'],
    ["a passwd: x,; \t\r\nnext", "a passwd: <secret>,; \t\r\nnext"],
    [String.raw`a passwd: x;\nnext`, String.raw`a passwd: <secret>;\nnext`],
    [String.raw`a passwd: x,\rnext`, String.raw`a passwd: <secret>,\rnext`],
    ['"password" = ab next', '"password" = <secret> next'],
    ['"password": 7\nnext', '"password": <secret>\nnext'],
    ['password: "FAKE next', 'password: "<secret> next'],
    ['--password "FAKE next', '--password "<secret> next'],
  ])("replaces only the assignment value in %j", (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  test("recognizes case-insensitive credential words inside decorated assignment names", () => {
    expect(
      redact(
        "a.APIKEY_1=q X-access-key2=q a.privateKey=q myCredential=q Cookie=q a.AuthValue=q someSessID=q session-id=q",
      ),
    ).toBe(
      "a.APIKEY_1=<secret> X-access-key2=<secret> a.privateKey=<secret> myCredential=<secret> Cookie=<secret> a.AuthValue=<secret> someSessID=<secret> session-id=<secret>",
    );
  });

  test.each([
    [String.raw`password="FAKE \"Z\" end" next`, 'password="<secret>" next'],
    ["DB_PASSWORD=hunter2\nPORT=5432", "DB_PASSWORD=<secret>\nPORT=5432"],
  ])("keeps the JSON string valid while masking the full value in %j", (input, expected) => {
    const result = redact(JSON.stringify(input));
    expect(result).toBe(JSON.stringify(expected));
    expect(JSON.parse(result)).toBe(expected);
  });

  test("keeps escaped quotes and a second line inside a stringified file write", () => {
    const result = redact(
      JSON.stringify({ path: ".env", content: 'API_KEY="abcdefghijkl1234"\nPORT=1' }),
    );
    expect(result).toBe(String.raw`{"path":".env","content":"API_KEY=\"<secret>\"\nPORT=1"}`);
    expect(JSON.parse(result)).toStrictEqual({
      path: ".env",
      content: 'API_KEY="<secret>"\nPORT=1',
    });
  });

  test.each([
    ["api_key=000000;0", "api_key=<secret>"],
    ["password=hunter2;more", "password=<secret>"],
    ["token=abcdefgh;ijk", "token=<secret>"],
    [" api_key=0000000;\n", " api_key=<secret>;\n"],
    ['secret: "ab,cdefghij"', 'secret: "<secret>"'],
    ["token=abcdefghij, next; then", "token=<secret>, next; then"],
    ["pwd=abc;Server=x", "pwd=<secret>"],
    ["password='ab;c,;'; then", "password='<secret>,;'; then"],
    [String.raw`{"password":"ab;c;,"}`, String.raw`{"password":"<secret>;,"}`],
  ])("masks internal delimiters but leaves trailing punctuation in %j", (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  test.each([
    ["Authorization: Basic dXNlcjpwYXNz", "Authorization: Basic <secret>"],
    ["Authorization: Bearer abc", "Authorization: Bearer <secret>"],
    ["Proxy-Authorization: xyz", "Proxy-Authorization: <secret>"],
    ['curl -H "Authorization: token abc" x', 'curl -H "Authorization: token <secret>" x'],
    ["Authorization=Digest xyz", "Authorization=Digest <secret>"],
    ["Authorization: Bot z", "Authorization: Bot <secret>"],
    ["Authorization: Negotiate z", "Authorization: Negotiate <secret>"],
    ["Cookie: sid=abc; theme=dark", "Cookie: <secret>"],
    ["Cookie: 000,0000;", "Cookie: <secret>"],
    ["Set-Cookie: sid=abc; Path=/\nnext", "Set-Cookie: <secret>\nnext"],
    [String.raw`ok\n--password hunter2`, String.raw`ok\n--password <secret>`],
    [String.raw`x\nCookie: sid=abc; theme=dark`, String.raw`x\nCookie: <secret>`],
    [String.raw`x\r\nSet-Cookie: sid=abc; Path=/`, String.raw`x\r\nSet-Cookie: <secret>`],
    [
      String.raw`x\tProxy-Authorization: Basic abc`,
      String.raw`x\tProxy-Authorization: Basic <secret>`,
    ],
    [String.raw`x\nBearer abcdef123456`, String.raw`x\nBearer <secret>`],
    [String.raw`curl x \n-u bob:hunter2`, String.raw`curl x \n-u bob:<secret>`],
    [String.raw`curl x \t--user bob:hunter2`, String.raw`curl x \t--user bob:<secret>`],
    [
      "psql postgres://admin:s3cret@db.example.com/app",
      "psql postgres://admin:<secret>@db.example.com/app",
    ],
    [
      "git clone https://x-access-token:abc@github.com/o/r",
      "git clone https://x-access-token:<secret>@github.com/o/r",
    ],
    ["https://bob:12345@example.com/x", "https://bob:<secret>@example.com/x"],
    ["https://bob:123456/x@example.com", "https://bob:<secret>@example.com"],
    ["curl -u admin:hunter2 https://x", "curl -u admin:<secret> https://x"],
    ["curl -u 'admin:hunter2' https://x", "curl -u 'admin:<secret>' https://x"],
    ['curl -u "admin:hunter2" https://x', 'curl -u "admin:<secret>" https://x'],
    ["curl --user admin:hunter2 https://x", "curl --user admin:<secret> https://x"],
    ["curl --user 'admin:hunter2' https://x", "curl --user 'admin:<secret>' https://x"],
    ['curl --user "admin:hunter2" https://x', 'curl --user "admin:<secret>" https://x'],
    [
      String.raw`curl -u 'bob:FAKE\' --user 'alice:OTHER' https://x`,
      "curl -u 'bob:<secret>' --user 'alice:<secret>' https://x",
    ],
    ["curl \\\n  -u 'admin:FAKE value' https://x", "curl \\\n  -u 'admin:<secret>' https://x"],
    [
      String.raw`curl -u "bob:FAKE\" --user "alice:OTHER" https://x`,
      'curl -u "bob:<secret>"alice:<secret>" https://x',
    ],
    [
      String.raw`curl -u "bob:FAKE\" --password "OTHER" https://x`,
      'curl -u "bob:<secret>"<secret>" https://x',
    ],
    ["curl -u 'my name:FAKE' https://x", "curl -u 'my name:<secret>' https://x"],
    [
      String.raw`curl -u 'CORP\bob:FAKE value' https://x`,
      String.raw`curl -u 'CORP\bob:<secret>' https://x`,
    ],
    ["curl --user 'admin:FAKE value' https://x", "curl --user 'admin:<secret>' https://x"],
    ['curl -u "admin:FAKE two words" https://x', 'curl -u "admin:<secret>" https://x'],
    [`curl --user="admin:FAKE it's one" https://x`, 'curl --user="admin:<secret>" https://x'],
    [
      String.raw`{"command":"curl -u \"admin:FAKE value\" https://x"}`,
      String.raw`{"command":"curl -u \"admin:<secret>\" https://x"}`,
    ],
    ["curl --user=admin:hunter2 https://x", "curl --user=admin:<secret> https://x"],
  ])("masks the credential but keeps the surrounding syntax in %j", (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  test("preserves all keys while masking independent credentials in one JSON object", () => {
    const result = redact(
      JSON.stringify({ headers: { Authorization: "Bearer x", "X-Api-Key": "k1" }, password: "pw" }),
    );
    expect(result).toBe(
      '{"headers":{"Authorization":"Bearer <secret>","X-Api-Key":"<secret>"},"password":"<secret>"}',
    );
  });

  test.each([
    ["Bearer Z", "Bearer <secret>"],
    ["  bearer\tZ!\r\nnext", "  bearer\t<secret>!\r\nnext"],
    [
      "\tBearer Z? \t\nBearer x;\nBearer p,",
      "\tBearer <secret>? \t\nBearer <secret>;\nBearer <secret>,",
    ],
    ["got Bearer a1._~+/=-XYZ! now", "got Bearer <secret>! now"],
  ])(
    "masks Bearer values at the appropriate standalone or inline boundary in %j",
    (input, expected) => {
      expect(redact(input)).toBe(expected);
    },
  );

  test.each([
    "password: expected the",
    "Error: invalid token: expected 40 chars",
    "token: see docs",
    "the password: is wrong",
    "the password is hunter2",
    "password: hunter2 and more",
    "ENOENT: no such file or directory, access '/tmp/x/token.txt'",
    "password == expected",
    "mysql --password --host db",
    "run my--password hunter2",
    "Bearer tokens are required",
    "Choose Bearer or Basic",
    "Bearer\nready",
    "got Bearer a1._~+/=-XY! now",
    "got Bearer a1._~+/=-!XYZ! now",
    "see https://example.com/a:b@c",
    "see https://example.com:5432/app",
    "see http://localhost:3000/docs/@scope/pkg now",
    "http://localhost:8080?to=a@example.com",
    "http://localhost:8080#a@b",
    "curl --user admin https://x; curl -u root https://x",
    "sed -u 's/status: active/status: inactive/' file",
    "Not-Authorization: Basic xyz\nMy-Cookie: a=b sample",
    'Authorization:\nCookie:\npassword=""',
  ])("leaves noncredential text unchanged in %j", (safe) => {
    expect(redact(safe)).toBe(safe);
  });

  test.each([
    "passwordless=true max_tokens=4096 token_count=12 author=jane auth_type=basic secret_name=prod-db api_key_file=/run/key public_key=abc",
    "_maxToken=91 .public-token=abc -csrfToken=za token.author=me --auth_type basic",
    "token_url=a token.uri=b token-path=c token_file=d token_dir=e token_name=f token.length=99 token-size=99 token_count=99 token_limit=99 token_type=a token.endpoint=b token-version=c token_format=d",
    "private_key_id=a CLIENT_SECRETID=b secret-id=c accessKey.id=d",
    'api_key=${API_KEY} API_KEY="<your-key>" API_KEY=your-api-key secret=*** secret=xxx password=... token=$GITHUB_TOKEN token=%TOKEN% token={{ token }}',
    "api_key=process.env.API_KEY secret=os.environ['X'] password=null password=[Filtered] password=<secret>",
    "password=nil password=none password=undefined password=true password=false password=example password=placeholder password=dummy password=redacted password=…",
    "token=getenv(X) api_key=os.getenv(KEY) accesskey=your_key SESSION_ID=${SESSION_ID",
  ])("leaves safe names and placeholders byte for byte in %j", (safe) => {
    expect(redact(`${safe}\npassword=changeme`)).toBe(`${safe}\npassword=<secret>`);
  });
});
