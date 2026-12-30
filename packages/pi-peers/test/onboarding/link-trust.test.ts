import { chmod, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { describe, expect, test } from "vitest";
import { findTailscale, TAILSCALE_PATHS } from "../../onboarding/tailscale.js";
import { sandbox, tailscaleStub } from "./support.js";

const unsafe = "Tailscale failed or gave an unexpected answer";
const missing = "Tailscale is not installed on this computer";

type Box = Awaited<ReturnType<typeof sandbox>>;

async function file(box: Box, name: string, mode: number, contents: string | Buffer = "stand-in") {
  const path = join(box.root, name);
  await writeFile(path, contents);
  await chmod(path, mode);

  return path;
}

async function chain(target: string, depth: number, relative: boolean): Promise<string> {
  if (depth === 0) {
    return target;
  }

  const link = `${target}-${String(depth)}`;
  await symlink(relative ? basename(target) : target, link);

  return chain(link, depth - 1, relative);
}

async function selection(candidates: ReadonlyArray<string>) {
  return findTailscale(candidates).then(
    (canonical) => ({ canonical }),
    (error: unknown) => ({ refusal: error instanceof Error ? error.message : error }),
  );
}

function expectedSelection(canonical: string, accepted: boolean) {
  return accepted ? { canonical } : { refusal: unsafe };
}

describe("Tailscale executable trust", () => {
  test("discovery uses the fixed order, ignores PATH and respects a sole requested path", async () => {
    const box = await sandbox();
    expect(TAILSCALE_PATHS).toStrictEqual([
      "/usr/local/bin/tailscale",
      "/opt/homebrew/bin/tailscale",
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "/usr/bin/tailscale",
      "/run/current-system/sw/bin/tailscale",
      "/nix/var/nix/profiles/default/bin/tailscale",
    ]);
    const stub = await tailscaleStub(box, {}, join(box.root, "tailscale"));
    box.setEnv("PATH", box.root);
    const absent = join(box.root, "absent");
    const earlier = await file(box, "earlier", 0o700);
    await expect(findTailscale([absent, earlier, stub.executable])).resolves.toBe(
      await realpath(earlier),
    );
    await expect(findTailscale([stub.executable, earlier])).resolves.toBe(
      await realpath(stub.executable),
    );
    await expect(findTailscale([absent])).rejects.toThrow(missing);
    await expect(findTailscale(["tailscale", stub.executable])).rejects.toThrow(unsafe);
    expect(stub.calls()).toStrictEqual([]);
  });

  test.each([
    ["owner execute", 0o500, true],
    ["owner write and execute", 0o700, true],
    ["public execute", 0o755, true],
    ["group execute alone", 0o410, true],
    ["no execute", 0o644, false],
    ["group and world write", 0o722, false],
    ["group write", 0o775, false],
    ["world write", 0o757, false],
  ] as const)(
    "the first present file with %s is selected or refused on its own mode",
    async (_name, mode, accepted) => {
      const box = await sandbox();
      const first = await file(box, "first", mode);
      const fallback = await file(box, "later", 0o755);
      await expect(selection([join(box.root, "absent"), first, fallback])).resolves.toStrictEqual(
        expectedSelection(first, accepted),
      );
    },
  );

  test.each([
    ["dangling link", async (path: string) => symlink("missing-target", path)],
    ["directory", async (path: string) => mkdir(path, { mode: 0o700 })],
  ] as const)("a present %s blocks a later valid candidate", async (_kind, create) => {
    const box = await sandbox();
    const first = join(box.root, "first");
    await create(first);
    await expect(findTailscale([first, await file(box, "fallback", 0o700)])).rejects.toThrow(
      unsafe,
    );
  });

  test.each([
    ["one relative", 1, true, true],
    ["eight relative", 8, true, true],
    ["eight absolute", 8, false, true],
    ["nine relative", 9, true, false],
    ["nine absolute", 9, false, false],
  ] as const)(
    "discovery checks %s symlinks against the eight-link limit",
    async (_name, depth, relative, accepted) => {
      const box = await sandbox();
      const target = await file(box, "target", 0o755);
      const candidate = await chain(target, depth, relative);
      const fallback = await file(box, "fallback", 0o700);
      await expect(selection([candidate, fallback])).resolves.toStrictEqual(
        expectedSelection(target, accepted),
      );
    },
  );

  test.each([
    [512, true],
    [4095, true],
    [4096, false],
  ])("a %i-byte wrapper is checked without running it", async (size, accepted) => {
    const box = await sandbox();
    const binary = await file(box, "binary", 0o755);
    const bad = await file(box, "unsafe", 0o777);
    const marker = join(box.root, "executed");
    const absentLog = join(box.root, "nonexistent", "log");
    const line = `#!/bin/sh\n  # ${bad}\nprintf executed >${marker}\nexec ${binary} "$@" 2>${absentLog}\n#`;
    const wrapper = await file(box, "wrapper", 0o700, line.padEnd(size, "x"));
    await expect(selection([wrapper, binary])).resolves.toStrictEqual(
      expectedSelection(wrapper, accepted),
    );
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([
    ["empty interpreter", "#!\n"],
    ["non-UTF-8 bytes", Buffer.concat([Buffer.from("#!/bin/sh\n"), Buffer.from([0xff, 0xfe])])],
  ] as const)("a wrapper with %s is refused", async (_name, bytes) => {
    const box = await sandbox();
    const wrapper = await file(box, "wrapper", 0o700, bytes);
    await expect(findTailscale([wrapper, await file(box, "fallback", 0o700)])).rejects.toThrow(
      unsafe,
    );
  });

  test.each([
    ["unexecutable", 0o644, "stand-in", 0, false],
    ["group-writable", 0o775, "stand-in", 1, false],
    ["world-writable", 0o757, "stand-in", 8, false],
    ["nested script", 0o755, "#!/bin/sh\n", 8, false],
    ["safe through one link", 0o755, "stand-in", 1, true],
    ["safe through eight links", 0o755, "stand-in", 8, true],
    ["safe through nine links", 0o755, "stand-in", 9, false],
  ] as const)(
    "a wrapper checks both interpreter and target when the component is %s",
    async (_name, mode, bytes, depth, accepted) => {
      const box = await sandbox();
      const component = await chain(await file(box, "component", mode, bytes), depth, true);
      const fallback = await file(box, "fallback", 0o700);
      const interpreterWrapper = await file(
        box,
        "interpreter-wrapper",
        0o700,
        `#!${component} -e\n`,
      );
      const targetWrapper = await file(
        box,
        "target-wrapper",
        0o700,
        `#!/bin/sh\nexec "${component}" "$@"\n`,
      );
      await expect(selection([interpreterWrapper, fallback])).resolves.toStrictEqual(
        expectedSelection(interpreterWrapper, accepted),
      );
      await expect(selection([targetWrapper, fallback])).resolves.toStrictEqual(
        expectedSelection(targetWrapper, accepted),
      );
    },
  );
});
