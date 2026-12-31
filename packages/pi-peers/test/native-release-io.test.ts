import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  open,
  readFile,
  readlink,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  createRecord,
  describeFailure,
  readOwnedJson,
  readRegular,
  verifyGatewayVersion,
} from "../../../scripts/verify-gateway-nix-io.js";
import { sandbox } from "./support/sandbox.js";

const version = {
  name: "pi-gateway",
  version: "0.4.9",
  wireVersions: [3, 2],
  capabilities: [
    "extra",
    "gateway-control-v1",
    "setup-lock-v1",
    "tailscale-identity-v1",
    "managed-on-demand-v1",
    "config-generation-v1",
  ],
};
const abi = "Candidate gateway ABI/capability mismatch";
const wire =
  'Candidate gateway 0.4.9 (pinned) speaks wire ["2",3]; this adapter needs wire 2. Tag a gateway release that speaks it and re-pin the catalog.';

async function openRecord() {
  const box = await sandbox();
  const file = join(box.root, "record.json");
  const writer = await createRecord(file);
  box.cleanup(writer.close);
  return { box, file, writer };
}

function isStatOwner(
  candidate: object | null,
  handle: FileHandle,
): candidate is Pick<FileHandle, "stat"> {
  return candidate !== null && "stat" in candidate && candidate.stat === handle.stat;
}

describe("Release records and binary reads", () => {
  test("exclusively creates a record then writes, shrinks and grows pretty JSON from offset zero", async () => {
    const { file, writer } = await openRecord();
    const original = await lstat(file, { bigint: true });
    for (const [value, exact] of [
      [
        { status: "preparing", pad: "x".repeat(5000) },
        `{\n  "status": "preparing",\n  "pad": "${"x".repeat(5000)}"\n}\n`,
      ],
      [{ status: "p" }, '{\n  "status": "p"\n}\n'],
      [
        { status: "preparing", pad: "y".repeat(9000) },
        `{\n  "status": "preparing",\n  "pad": "${"y".repeat(9000)}"\n}\n`,
      ],
    ] as const) {
      await writer.write(value);
      await expect(readFile(file, "utf8")).resolves.toBe(exact);
      await expect(lstat(file, { bigint: true })).resolves.toMatchObject({ ino: original.ino });
    }
    await expect(createRecord(file)).rejects.toMatchObject({ code: "EEXIST" });
    await writer.close();
    await expect(writer.write({ status: "acquired" })).rejects.toMatchObject({ code: "EBADF" });
  });

  test.each([
    {
      name: "regular file",
      plant: async (file: string, _foreign: string) => writeFile(file, "foreign\n"),
      link: false,
    },
    {
      name: "symbolic link",
      plant: async (file: string, foreign: string) => symlink(foreign, file),
      link: true,
    },
  ])(
    "updates only its own renamed inode and rejects a replacement $name",
    async ({ plant, link }) => {
      const { box, file, writer } = await openRecord();
      const renamed = join(box.root, "own.json");
      const foreign = join(box.root, "foreign");
      await writeFile(foreign, "foreign\n");
      await rename(file, renamed);
      await plant(file, foreign);
      const before = await lstat(file, { bigint: true });
      expect(before.isSymbolicLink()).toBe(link);
      await expect(writer.write({ status: "acquired" })).rejects.toThrow(
        `Record path ${file} was replaced; this run's record is not visible there`,
      );
      await expect(readFile(renamed, "utf8")).resolves.toBe('{\n  "status": "acquired"\n}\n');
      await expect(readFile(file, "utf8")).resolves.toBe("foreign\n");
      await expect(readFile(foreign, "utf8")).resolves.toBe("foreign\n");
      const after = await lstat(file, { bigint: true });
      expect(after).toMatchObject({
        ino: before.ino,
        mode: before.mode,
        size: before.size,
        mtimeNs: before.mtimeNs,
      });
    },
  );

  test("accepts an owned JSON object at the exact cap but rejects excess bytes and final symlinks", async () => {
    const box = await sandbox();
    const file = join(box.root, "object.json");
    const alias = join(box.root, "alias");
    const value = "x".repeat(65_528);
    await writeFile(file, `{"x":"${value}"}`);
    await symlink(file, alias);
    await expect(readOwnedJson(file)).resolves.toStrictEqual({ x: value });
    await expect(readOwnedJson(alias)).rejects.toMatchObject({ code: "ELOOP" });
    await expect(readlink(alias)).resolves.toBe(file);
    await writeFile(file, `{"x":"${value}"} `);
    await expect(readOwnedJson(file)).rejects.toThrow(
      `Refusing owned read of untrusted, non-regular or large file ${file}`,
    );
    await writeFile(file, "[]");
    await expect(readOwnedJson(file)).rejects.toThrow("Invalid JSON object");
    await expect(readOwnedJson(box.root)).rejects.toThrow("Refusing owned read");
  });

  test("stops reading when the open file grows beyond its initial accepted size", async () => {
    const box = await sandbox();
    const file = join(box.root, "growing.json");
    await writeFile(file, `{"x":"${"x".repeat(65_528)}"}`);
    const handle = await open(file, "r+");
    box.cleanup(async () => handle.close());
    const reader = Reflect.getPrototypeOf(handle);
    assert(isStatOwner(reader, handle));
    const stat = reader.stat;
    const growAfterStat = vi.spyOn(reader, "stat").mockImplementationOnce(async function (
      this: FileHandle,
      options,
    ) {
      const result = await stat.call(this, options);
      await handle.write(" ", 65_536);
      return result;
    });
    try {
      await expect(readOwnedJson(file)).rejects.toThrow(
        `File ${file} grew beyond 65536 bytes while being read`,
      );
      expect(growAfterStat).toHaveBeenCalledTimes(1);
    } finally {
      growAfterStat.mockRestore();
    }
  });

  test("trusted-store reads accept private executables but refuse group or other writers", async () => {
    const box = await sandbox();
    const path = join(box.root, "binary");
    await writeFile(path, "fixture", { mode: 0o500 });
    const { bytes } = await readRegular(path, 7, "trusted-store");
    expect(bytes.toString()).toBe("fixture");
    await chmod(path, 0o520);
    await expect(readRegular(path, 7, "trusted-store")).rejects.toThrow(
      "Refusing trusted-store read",
    );
    await chmod(path, 0o502);
    await expect(readRegular(path, 7, "trusted-store")).rejects.toThrow(
      "Refusing trusted-store read",
    );
  });
});

describe("Release diagnostics and ABI", () => {
  test("redacts token shapes before truncation and includes at most eight breadth-first messages", () => {
    const cause = new AggregateError(
      [
        new Error("member one", { cause: new Error("sixth") }),
        new AggregateError(["eighth", "never printed"], "member two", {
          cause: new Error("seventh"),
        }),
      ],
      "failed at /private/run ghp_fake gho_fake ghs_fake ghu_fake ghr_fake github_pat_fake",
      { cause: new Error("primary cause", { cause: new Error("fifth") }) },
    );
    expect(describeFailure(cause, true)).toBe(
      [
        "failed at /private/run [redacted] [redacted] [redacted] [redacted] [redacted] [redacted]",
        "primary cause",
        "member one",
        "member two",
        "fifth",
        "sixth",
        "seventh",
        "eighth",
      ].join("\n  caused by: "),
    );
    expect(
      describeFailure(
        new Error(`${"x".repeat(7980)} github_pat_${"v".repeat(100)} ${"y".repeat(50)}`),
        true,
      ),
    ).toBe(`${"x".repeat(7980)} [redacted] ${"y".repeat(8)}`);
  });

  test("accepts all required release capabilities in any order with extras and numeric wire two", () => {
    expect(verifyGatewayVersion(version, "0.4.9", "Candidate")).toStrictEqual({
      name: "pi-gateway",
      version: "0.4.9",
      wireVersions: [3, 2],
      capabilities: [
        "extra",
        "gateway-control-v1",
        "setup-lock-v1",
        "tailscale-identity-v1",
        "managed-on-demand-v1",
        "config-generation-v1",
      ],
    });
  });

  test.each(version.capabilities.slice(1))("rejects a release without %s", (missing) => {
    expect(() =>
      verifyGatewayVersion(
        {
          ...version,
          capabilities: version.capabilities.filter((capability) => capability !== missing),
        },
        "0.4.9",
        "Candidate",
      ),
    ).toThrow(abi);
  });

  test.each([
    { name: "wrong executable name", patch: { name: "gateway" }, diagnostic: abi },
    { name: "wrong pinned version", patch: { version: "0.4.8" }, diagnostic: abi },
    { name: "wire two only as text", patch: { wireVersions: ["2", 3] }, diagnostic: wire },
  ])("rejects $name", ({ patch, diagnostic }) => {
    expect(() => verifyGatewayVersion({ ...version, ...patch }, "0.4.9", "Candidate")).toThrow(
      diagnostic,
    );
  });
});
