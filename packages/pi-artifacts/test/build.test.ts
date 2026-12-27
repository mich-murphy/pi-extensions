import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ASSETS } from "../render.ts";

const TIMEOUT = 60_000;
const BUILD = fileURLToPath(new URL("../build.ts", import.meta.url));
const run = promisify(execFile);
const SETTINGS = {
  appOrigin: "https://artifacts.acme.example",
  contentUrl: "https://abc.execute-api.example/live",
  table: "unused",
  bucket: "unused",
  storageLimit: 1,
  clientId: "unused",
  clientSecretId: "unused",
  directory: { kind: "entra", tenant: "unused" },
};
const CALL_FUNCTIONS = `
import { Writable } from "node:stream";
globalThis.awslambda = {
  streamifyResponse: (handler) => handler,
  HttpResponseStream: { from: (output, head) => Object.assign(output, { head }) },
};
const event = (host, path) => ({
  version: "1.0", resource: "/{proxy+}", httpMethod: "GET", path,
  headers: { Host: host }, multiValueHeaders: { Host: [host] },
  multiValueQueryStringParameters: null, body: null, isBase64Encoded: false,
  requestContext: { domainName: host, httpMethod: "GET", path, stage: "live", identity: {} },
});
const [app, content, cleanup] = await Promise.all(
  ["app", "content", "cleanup"].map((name) => import("./" + name + ".mjs")),
);
const me = await app.handler(event("artifacts.acme.example", "/api/me"), {});
let bytes = 0;
const output = new Writable({ write: (chunk, _encoding, done) => { bytes += chunk.length; done(); } });
await content.handler(event("abc.execute-api.example", "/assets/" + process.argv[1]), output, {});
process.stdout.write(JSON.stringify({
  app: me.statusCode, content: output.head.statusCode, bytes, cleanup: typeof cleanup.handler,
}));
`;
const decodeResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      app: Schema.Int,
      content: Schema.Int,
      bytes: Schema.Int,
      cleanup: Schema.String,
    }),
  ),
);

let root = "";

function digests(folder: string): ReadonlyArray<string> {
  return readdirSync(folder)
    .toSorted((left, right) => left.localeCompare(right))
    .map((name) => {
      const digest = createHash("sha256")
        .update(readFileSync(join(folder, name)))
        .digest("hex");

      return `${name} ${digest}`;
    });
}

describe("building the Lambda functions", () => {
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-artifacts-build-")));
    await Promise.all(
      ["one", "two"].map(async (name) => run(process.execPath, [BUILD, join(root, name)])),
    );
  }, TIMEOUT);

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("gives the same files each time", () => {
    const files = digests(join(root, "one"));

    expect(files).toStrictEqual(digests(join(root, "two")));
    expect(files.map((file) => file.split(" ", 1).join(""))).toStrictEqual(
      expect.arrayContaining(["app.mjs", "content.mjs", "cleanup.mjs", ...Object.values(ASSETS)]),
    );
  });

  test(
    "runs without any installed packages",
    async () => {
      const folder = join(root, "one");
      writeFileSync(join(folder, "settings.json"), JSON.stringify(SETTINGS));
      const { stdout } = await run(
        process.execPath,
        ["--input-type=module", "--eval", CALL_FUNCTIONS, ASSETS.mermaid],
        { cwd: folder, env: { AWS_REGION: "us-east-1", LAMBDA_TASK_ROOT: folder } },
      );

      expect(decodeResult(stdout)).toStrictEqual({
        app: 401,
        content: 200,
        bytes: readFileSync(join(folder, ASSETS.mermaid)).length,
        cleanup: "function",
      });
    },
    TIMEOUT,
  );

  test("refuses to write into a folder that already exists", async () => {
    await expect(run(process.execPath, [BUILD, root])).rejects.toThrow("EEXIST");
  });
});
