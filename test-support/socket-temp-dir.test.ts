import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { mkdtempSocket, mkdtempSocketSync, socketTempRoot } from "./socket-temp-dir.ts";

void describe("socket-temp-dir", () => {
  void test("uses TMPDIR when the worst-case socket path fits the byte budget", () => {
    const previous = process.env.TMPDIR;
    const shortDir = "/tmp/pi-st-ok";
    mkdirSync(shortDir, { recursive: true });

    try {
      process.env.TMPDIR = shortDir;
      assert.equal(socketTempRoot("pc-"), realpathSync(shortDir));
    } finally {
      if (previous === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = previous;
      }

      rmSync(shortDir, { recursive: true, force: true });
    }
  });

  void test("falls back to /tmp with private 0700 permissions when TMPDIR exceeds the socket budget", async () => {
    const previous = process.env.TMPDIR;
    const longDir = `/tmp/pi-socket-budget-${"a".repeat(70)}`;
    mkdirSync(longDir, { recursive: true });
    const created: Array<string> = [];

    try {
      process.env.TMPDIR = longDir;
      const root = socketTempRoot("pc-");
      assert.equal(root, realpathSync("/tmp"));

      const syncDir = mkdtempSocketSync("ps-");
      created.push(syncDir);
      assert.ok(syncDir.startsWith(`${realpathSync("/tmp")}/ps-`));
      assert.ok(Buffer.byteLength(join(syncDir, "tmux.sock")) <= 100);
      assert.equal(statSync(syncDir).mode & 0o777, 0o700);

      const asyncDir = await mkdtempSocket("pa-");
      created.push(asyncDir);
      assert.ok(asyncDir.startsWith(`${realpathSync("/tmp")}/pa-`));
      assert.ok(Buffer.byteLength(join(asyncDir, ".pi/peers/run/0123456789abcdef/s")) <= 100);
      assert.equal(statSync(asyncDir).mode & 0o777, 0o700);
    } finally {
      if (previous === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = previous;
      }

      for (const dir of created) {
        if (existsSync(dir)) {
          rmSync(dir, { recursive: true, force: true });
        }
      }

      rmSync(longDir, { recursive: true, force: true });
    }
  });

  void test("enforces exact UTF-8 byte boundaries at budget-1, budget, and budget+1", () => {
    const previous = process.env.TMPDIR;
    const baseDir = "/tmp/pi-st-utf8";
    mkdirSync(baseDir, { recursive: true });

    try {
      process.env.TMPDIR = baseDir;
      const realBase = realpathSync(baseDir);
      const fallback = realpathSync("/tmp");
      const prefix = "é-";
      const suffixBytes = 10;
      const exactBytes = Buffer.byteLength(join(realBase, `${prefix}xxxxxx`)) + 1 + suffixBytes;

      assert.equal(
        socketTempRoot(prefix, { suffixBytes, maxSocketBytes: exactBytes + 1 }),
        realBase,
      );
      assert.equal(socketTempRoot(prefix, { suffixBytes, maxSocketBytes: exactBytes }), realBase);
      assert.equal(
        socketTempRoot(prefix, { suffixBytes, maxSocketBytes: exactBytes - 1 }),
        fallback,
      );
    } finally {
      if (previous === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = previous;
      }

      rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
