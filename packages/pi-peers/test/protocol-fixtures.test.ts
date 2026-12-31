import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, test } from "vitest";
import manifest from "../fixtures/manifest.json" with { type: "json" };
import { decodeJson, MAX_BODY_BYTES, ProtocolError } from "../protocol/json.js";
import { MAX_AUTHORED_BYTES } from "../protocol/schema.js";
import { decodeFrame } from "../protocol/wire.js";

const accepted = manifest.cases.filter(({ expected }) => expected.tag === "accepted");
const rejected = manifest.cases.filter(({ expected }) => expected.tag === "rejected");
const fixtures = new URL("../fixtures/", import.meta.url);

function frameRole(role: string) {
  switch (role) {
    case "local-client":
    case "gateway-forward":
    case "adapter-delivery":
    case "remote-link": {
      return role;
    }
    default: {
      throw new Error(`Unknown fixture role ${role}`);
    }
  }
}

function decodeFixture({ hexFile, boundary, role }: (typeof manifest.cases)[number]) {
  const hex = readFileSync(new URL(hexFile, fixtures), "utf8").replaceAll(/\s/gu, "");
  expect(hex).toMatch(/^(?:[\da-f]{2})*$/iu);
  const bytes = Buffer.from(hex, "hex");
  switch (boundary) {
    case "json": {
      return decodeJson(bytes);
    }
    case "frame":
    case "framing": {
      return decodeFrame(bytes, frameRole(role));
    }
    default: {
      throw new Error(`Unknown boundary ${boundary}`);
    }
  }
}

describe("shared wire corpus", () => {
  test("lists every on-disk wire fixture once and preserves the verdict counts", () => {
    const paths = readdirSync(new URL("wire/", fixtures))
      .map((name) => `wire/${name}`)
      .toSorted();
    expect(manifest.cases.map(({ hexFile }) => hexFile).toSorted()).toStrictEqual(paths);
    expect(new Set(manifest.cases.map(({ name }) => name)).size).toBe(220);
    expect(accepted).toHaveLength(74);
    expect(rejected).toHaveLength(146);
  });

  test.each(accepted)("decodes exact fixture bytes: $name", (row) => {
    expect(decodeFixture(row)).toStrictEqual(row.expected.value);
  });

  test.each(rejected)("rejects exact fixture bytes: $name", (row) => {
    expect(() => decodeFixture(row)).toThrow(ProtocolError);
  });

  test("matches the Rust gateway body and authored byte limits", () => {
    const rust = readFileSync(new URL("../gateway/src/wire.rs", import.meta.url), "utf8");
    const read = (name: string) => {
      const pattern = new RegExp(
        String.raw`\bconst\s+${name}\s*:\s*\w+\s*=\s*(?<value>[\d_]+)\s*;`,
        "u",
      );
      return Number(pattern.exec(rust)?.groups?.value?.replaceAll("_", ""));
    };
    const body = read("MAX_BODY");
    const authored = read("MAX_AUTHORED");
    expect(body).toBe(32_764);
    expect(authored).toBe(24_576);
    expect(MAX_BODY_BYTES).toBe(body);
    expect(MAX_AUTHORED_BYTES).toBe(authored);
  });
});
