import assert from "node:assert/strict";
import { constants, watch } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { withSetupLock } from "../../onboarding/files.js";
import { gatewayStub, sandbox } from "./support.js";

const ready = '{"version":1,"state":"locked"}\n';
const exactLimit = ready.padStart(4096);
const busy = "another Pi is changing the setup";

type ReplyCase = { readonly name: string; readonly reply?: string };

const holdForEof = String.raw`if IFS= read -r input; then exit 65; fi
printf 'eof\n' >> "$0.events"`;

function replyScript(reply: string | undefined): string {
  return reply === undefined
    ? String.raw`printf 'exited\n' >> "$0.events"`
    : `printf '%s' '${reply.replaceAll("'", `'"'"'`)}' > "$0.reply"
cat "$0.reply"
${holdForEof}`;
}

async function lockHelper(root: string, body: string) {
  const executable = join(root, "lock-helper");
  await writeFile(
    executable,
    `#!/bin/sh
set -eu
umask 077
printf '%s\\n' "$$" > "$0.events"
${body}
`,
    { mode: 0o700 },
  );
  return executable;
}

async function expectExited(executable: string, event: string) {
  const events = await readFile(`${executable}.events`, "utf8");
  const [pidText, ...rest] = events.trimEnd().split("\n");
  const pid = Number(pidText);
  assert(Number.isSafeInteger(pid) && pid > 1);
  expect(rest).toStrictEqual([event]);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

async function withNewlineGate(
  executable: string,
  lock: string,
  run: () => Promise<string>,
  release: () => void,
) {
  const prefix = Promise.withResolvers<undefined>();
  const marker = `${executable}.prefix`;
  await writeFile(marker, "", { mode: 0o600 });
  const watcher = watch(marker, () => {
    readFile(marker, "utf8")
      .then((content) => {
        if (content === "sent") {
          prefix.resolve(undefined);
        }
        return undefined;
      })
      .catch(prefix.reject);
  });
  watcher.once("error", prefix.reject);
  const outcome = withSetupLock(lock, executable, run);
  try {
    await Promise.race([prefix.promise, outcome]);
    const gate = await open(`${executable}.gate`, constants.O_RDWR | constants.O_NONBLOCK);
    try {
      release();
      await gate.writeFile("continue\n");
      return await outcome;
    } finally {
      await gate.close();
    }
  } finally {
    watcher.close();
    await outcome.catch(() => undefined);
  }
}

const accepts: ReadonlyArray<Required<ReplyCase>> = [
  { name: "the locked version-one reply", reply: ready },
  { name: "a reply of exactly 4096 characters including the newline", reply: exactLimit },
];

const refuses: ReadonlyArray<ReplyCase> = [
  { name: "the wrong version", reply: '{"version":2,"state":"locked"}\n' },
  { name: "the wrong state", reply: '{"version":1,"state":"busy"}\n' },
  { name: "a missing version", reply: '{"state":"locked"}\n' },
  { name: "a missing state", reply: '{"version":1}\n' },
  { name: "both fields wrong", reply: '{"version":2,"state":"busy"}\n' },
  { name: "a string version", reply: '{"version":"1","state":"locked"}\n' },
  { name: "a numeric state", reply: '{"version":1,"state":1}\n' },
  { name: "a JSON array", reply: '[{"version":1,"state":"locked"}]\n' },
  { name: "malformed JSON", reply: '{"version":1,"state":"locked"\n' },
  { name: "two replies in one write", reply: `${ready}${ready}` },
  { name: "a reply of 4097 characters", reply: ` ${exactLimit}` },
  { name: "exit before any reply" },
];

function terminalEvent(reply: string | undefined): string {
  return reply === undefined ? "exited" : "eof";
}

describe("Setup lock helper replies", () => {
  test.each(accepts)("Holds the setup lock for $name and releases on EOF", async ({ reply }) => {
    const box = await sandbox();
    const executable = await lockHelper(box.root, replyScript(reply));
    const run = vi.fn<(lock: AbortSignal) => Promise<string>>(async (lock) => {
      expect(lock.aborted).toBe(false);
      return "saved";
    });
    await expect(withSetupLock(join(box.root, "apply.lock"), executable, run)).resolves.toBe(
      "saved",
    );
    expect(run).toHaveBeenCalledTimes(1);
    await expectExited(executable, "eof");
  });

  test.each(refuses)("Refuses $name without starting protected work", async ({ reply }) => {
    const box = await sandbox();
    const executable = await lockHelper(box.root, replyScript(reply));
    const run = vi.fn<() => Promise<string>>(async () => "saved");
    await expect(
      withSetupLock(join(box.root, "apply.lock"), executable, run),
    ).rejects.toMatchObject({
      message: busy,
      fix: expect.stringMatching(/wait for it to finish, then try again/iu) as unknown,
    });
    expect(run).not.toHaveBeenCalled();
    await expectExited(executable, terminalEvent(reply));
  });

  test("Waits for the newline after the helper sends the JSON separately", async () => {
    const box = await sandbox();
    const executable = await lockHelper(
      box.root,
      String.raw`mkfifo "$0.gate"
printf '%s' '${ready.trimEnd()}'
printf sent > "$0.prefix"
IFS= read -r release < "$0.gate"
printf '\n'
${holdForEof}`,
    );
    let released = false;
    const run = vi.fn<() => Promise<string>>(async () => {
      expect(released).toBe(true);
      return "saved";
    });
    await expect(
      withNewlineGate(executable, join(box.root, "apply.lock"), run, () => {
        released = true;
      }),
    ).resolves.toBe("saved");
    expect(run).toHaveBeenCalledTimes(1);
    await expectExited(executable, "eof");
  });

  test("Refuses an unterminated locked reply at the readiness deadline", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box, { lock: { ready: ready.trimEnd() } });
    const lock = join(box.root, "apply.lock");
    const run = vi.fn<() => Promise<string>>(async () => "saved");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const outcome = withSetupLock(lock, stub.executable, run);
      void outcome.catch(() => undefined);
      await expect(stub.called(0)).resolves.toStrictEqual(["--setup-lock", lock]);
      await vi.advanceTimersByTimeAsync(4999);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(outcome).rejects.toThrow(busy);
      expect(run).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
