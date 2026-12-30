import { createServer, request } from "node:http";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { hello, post } from "./assertions.native";
import { bodyLimit, dummyKey, ledger, listen } from "./transport.native";

const valid = JSON.stringify({
  model: "offline",
  max_tokens: 1,
  messages: [{ role: "user", content: "fixture" }],
});
const dummy = { "x-api-key": dummyKey };

async function fixture(number: number, warmup: boolean, exercise: (url: string) => Promise<void>) {
  const log = ledger();
  const served: Array<string> = [];
  const server = await listen(log, number, warmup, (body, _, res) => {
    served.push(body.model);
    res.writeHead(200).end();
  });
  try {
    await exercise(server.url);
    return { rows: log.rows, count: log.attempts, served };
  } finally {
    await server.close();
  }
}

async function send(
  url: string,
  path = "/v1/messages",
  body = valid,
  method = "POST",
  headers: Record<string, string> = dummy,
) {
  return new Promise<number | "closed">((resolve) => {
    const req = request(
      `${url}${path}`,
      { method, headers: { ...headers, "content-length": String(Buffer.byteLength(body)) } },
      (res) => {
        res.resume();
        res.once("end", () => {
          resolve(res.statusCode ?? 0);
        });
      },
    );
    req.once("error", () => {
      resolve("closed");
    });
    req.setTimeout(5000, () => req.destroy());
    req.end(body);
  });
}

describe("Messages attempt ledger", () => {
  test("counts malformed and surplus attempts without offering another response", async () => {
    const report = await fixture(1, false, async (url) => {
      await expect(send(url, "/v1/messages", "{}")).resolves.toBe(400);
      await expect(send(url, "/v1/messages?beta=true")).resolves.toBe(400);
    });
    expect(report).toStrictEqual({
      rows: [
        { ...post(1), outcome: "malformed" },
        { ...post(1), outcome: "surplus" },
      ],
      count: 2,
      served: [],
    });
  });

  test.for([
    {
      label: "no admitted query",
      number: 0,
      route: "/v1/messages",
      method: "POST",
      auth: dummy,
      row: { ...post(0), outcome: "unexpected" },
    },
    {
      number: 1,
      route: "/v1/messages",
      label: "the wrong method",
      method: "GET",
      auth: dummy,
      row: { ...post(1), method: "other", outcome: "unexpected" },
    },
    {
      number: 1,
      route: "/v1/messages",
      method: "POST",
      auth: { ...dummy, authorization: "" },
      label: "an empty Authorization header",
      row: { ...post(1), auth: "unexpected", outcome: "unexpected" },
    },
    {
      number: 1,
      route: "/v1/messages",
      method: "POST",
      auth: { "x-api-key": "not-dummy" },
      label: "the wrong key",
      row: { ...post(1), auth: "unexpected", outcome: "unexpected" },
    },
    {
      number: 1,
      route: "/v1/messages",
      method: "POST",
      label: "no key",
      auth: {},
      row: { ...post(1), auth: "absent", outcome: "unexpected" },
    },
    {
      number: 1,
      label: "an unexpected route",
      route: "/v1/not-messages",
      method: "POST",
      auth: dummy,
      row: { ...post(1), route: "other", outcome: "unexpected" },
    },
  ] as const)(
    "rejects $method $route with $label",
    async ({ number, route, method, auth, row }) => {
      const report = await fixture(number, false, async (url) => {
        await expect(send(url, route, valid, method, auth)).resolves.toBe(400);
      });
      expect(report).toStrictEqual({ count: 1, rows: [row], served: [] });
    },
  );

  test("accepts exactly one MiB and destroys a request one byte over", async () => {
    const accepted = await fixture(1, false, async (url) => {
      await expect(send(url, "/v1/messages?beta=true", valid.padEnd(bodyLimit, " "))).resolves.toBe(
        200,
      );
    });
    const rejected = await fixture(1, false, async (url) => {
      await expect(send(url, "/v1/messages", valid.padEnd(bodyLimit + 1, " "))).resolves.toBe(
        "closed",
      );
    });
    expect(accepted).toStrictEqual({ count: 1, rows: [post(1)], served: ["offline"] });
    expect(rejected).toStrictEqual({
      count: 1,
      rows: [{ ...post(1), size: "oversized", outcome: "oversized" }],
      served: [],
    });
  });

  test("retains only 32 rows but counts and rejects an otherwise eligible overflow request", async () => {
    const report = await fixture(1, false, async (url) => {
      for (let index = 0; index < 32; index++) {
        await expect(send(url, "/unexpected")).resolves.toBe(400);
      }
      await expect(send(url)).resolves.toBe(400);
    });
    expect(report.count).toBe(33);
    expect(report.rows).toStrictEqual(
      Array.from({ length: 32 }, () => ({ ...post(1), route: "other", outcome: "unexpected" })),
    );
    expect(report.served).toStrictEqual([]);
  });

  test("allows only one empty unauthenticated warmup, separately from Messages", async () => {
    const report = await fixture(1, true, async (url) => {
      await expect(send(url, "/api/hello?other=1", "", "HEAD", {})).resolves.toBe(400);
      await expect(send(url, "/api/hello", "", "HEAD", dummy)).resolves.toBe(400);
      await expect(send(url, "/api/hello", "", "HEAD", {})).resolves.toBe(204);
      await expect(send(url)).resolves.toBe(200);
      await expect(send(url, "/api/hello", "", "HEAD", {})).resolves.toBe(400);
    });
    expect(report).toStrictEqual({
      count: 5,
      rows: [
        { ...hello(1), route: "other", outcome: "unexpected" },
        { ...hello(1), auth: "dummy", outcome: "unexpected" },
        hello(1),
        post(1),
        { ...hello(1), outcome: "surplus" },
      ],
      served: ["offline"],
    });
  });

  test("rejects a nonempty warmup and an empty Messages request", async () => {
    const report = await fixture(1, true, async (url) => {
      await expect(send(url, "/api/hello", "x", "HEAD", {})).resolves.toBe(400);
      await expect(send(url, "/v1/messages", "")).resolves.toBe(400);
    });
    expect(report).toStrictEqual({
      count: 2,
      rows: [
        { ...hello(1), outcome: "malformed" },
        { ...post(1), outcome: "malformed" },
      ],
      served: [],
    });
  });

  test("forbids warmup by default and does not serve it as a Messages request", async () => {
    const report = await fixture(1, false, async (url) => {
      await expect(send(url, "/api/hello", "", "HEAD", {})).resolves.toBe(400);
    });
    expect(report).toStrictEqual({
      count: 1,
      rows: [{ ...hello(1), outcome: "unexpected" }],
      served: [],
    });
  });
  test("keeps an interrupted below-limit attempt in the pending ledger", async () => {
    const log = ledger();
    const arrived = Promise.withResolvers<undefined>();
    const disconnected = Promise.withResolvers<undefined>();
    const ready = Promise.withResolvers<undefined>();
    const server = createServer((req, res) => {
      log.accept(1, false, req, res, () => {
        throw new Error("interrupted body was served");
      });
      req.once("close", () => {
        disconnected.resolve(undefined);
      });
      arrived.resolve(undefined);
    });
    server.listen(0, "127.0.0.1", () => {
      ready.resolve(undefined);
    });
    await ready.promise;
    const address = server.address();
    try {
      expect(address).toMatchObject({ address: "127.0.0.1" });
      const { port } = z.object({ port: z.number() }).parse(address);
      const conn = request({
        host: "127.0.0.1",
        port,
        path: "/v1/messages",
        method: "POST",
        headers: { ...dummy, "content-length": "10" },
      });
      conn.on("error", () => undefined);
      conn.write("{");
      await arrived.promise;
      conn.destroy();
      await disconnected.promise;
      expect(log.attempts).toBe(1);
      expect(log.rows).toStrictEqual([{ ...post(1), size: "pending", outcome: "pending" }]);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    }
  });
});
