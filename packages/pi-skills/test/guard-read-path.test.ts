import { rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createReadTool } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { workspace, writeFile } from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import { skill } from "./support/inputs.ts";
import { MemoryStore, overrides } from "./support/store.ts";

const suffix =
  ". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.";

async function expectPiReads(cwd: string, path: string, text: string) {
  await expect(createReadTool(cwd).execute("native-read", { path })).resolves.toMatchObject({
    content: [{ type: "text", text }],
  });
}

describe("Path selection in Pi's read tool", () => {
  test.each([
    { disk: "a\u3000b", typed: "a\u3000b" },
    { disk: "a\u00a0b", typed: "a\u00a0b" },
    { disk: "a b", typed: "a\u00a0b" },
    { disk: "it\u2019s", typed: "it's" },
    { disk: "9\u202fAM.d", typed: "9 AM.d" },
    { disk: "cafe\u0301", typed: "caf\u00e9" },
    { disk: "it’s-cafe\u0301-#-%20-@z", typed: "it's-café-#-%20-@z" },
  ])("protects the file Pi opens when $typed names $disk", async ({ disk, typed }) => {
    using w = workspace();
    using hosts = fakeHosts();
    const item = skill(writeFile(join(w.cwd, disk, "SKILL.md"), "Odd skill bytes"), {
      name: "odd",
    });
    const host = hosts.create(w.cwd, {
      store: new MemoryStore(overrides([[item.filePath, "disabled"]])),
    });
    host.start();
    host.options.skills = [item];
    host.prompt();

    for (const path of [
      `${typed}/SKILL.md`,
      join(w.cwd, typed, "SKILL.md"),
      pathToFileURL(join(w.cwd, typed, "SKILL.md")).href,
    ]) {
      await expectPiReads(w.cwd, path, "Odd skill bytes");
      await expect(host.read(path)).resolves.toStrictEqual({
        block: true,
        reason: `/skills blocked access to skill "odd"${suffix}`,
      });
    }
  });

  test("prefers the file Pi opens over a saved choice for a different spelling", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const request = "it's/AGENTS.md";
    const straight = join(w.cwd, request);
    const curly = writeFile(join(w.cwd, "it’s/AGENTS.md"), "Curly instructions");
    const store = new MemoryStore(
      overrides([
        [straight, "disabled"],
        [curly, "enabled"],
      ]),
    );
    const host = hosts.create(w.cwd, { store });
    host.start();

    await expectPiReads(w.cwd, request, "Curly instructions");
    await expect(host.read(request)).resolves.toBeUndefined();
    writeFile(straight, "Straight instructions");
    await expectPiReads(w.cwd, request, "Straight instructions");
    await expect(host.read(request)).resolves.toStrictEqual({
      block: true,
      reason: `/skills blocked access to ${straight}${suffix}`,
    });
    store.state = overrides([
      [straight, "enabled"],
      [curly, "disabled"],
    ]);
    await expectPiReads(w.cwd, request, "Straight instructions");
    await expect(host.read(request)).resolves.toBeUndefined();
    rmSync(straight);
    await expectPiReads(w.cwd, request, "Curly instructions");
    await expect(host.read(request)).resolves.toStrictEqual({
      block: true,
      reason: `/skills blocked access to ${curly}${suffix}`,
    });
    rmSync(curly);
    await expect(
      createReadTool(w.cwd).execute("native-read", { path: request }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(host.read(request)).resolves.toBeUndefined();
    store.state = overrides([[straight, "disabled"]]);
    await expect(host.read(request)).resolves.toStrictEqual({
      block: true,
      reason: `/skills blocked access to ${straight}${suffix}`,
    });
  });

  test("agrees with Pi on encoded spaces and where a tilde expands", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const cases = [
      {
        path: pathToFileURL(join(w.cwd, "a b/AGENTS.md")).href,
        disk: join(w.cwd, "a b/AGENTS.md"),
        text: "URL rules",
      },
      { path: "~/./proj/AGENTS.md", disk: join(w.home, "proj/AGENTS.md"), text: "Home rules" },
      {
        path: "~user/proj/AGENTS.md",
        disk: join(w.cwd, "~user/proj/AGENTS.md"),
        text: "Literal user rules",
      },
      {
        path: "proj/~/AGENTS.md",
        disk: join(w.cwd, "proj/~/AGENTS.md"),
        text: "Middle tilde rules",
      },
    ];
    const store = new MemoryStore(
      overrides(cases.map(({ disk, text }) => [writeFile(disk, text), "disabled"])),
    );
    const host = hosts.create(w.cwd, { store });
    host.start();

    for (const { path, disk, text } of cases) {
      await expectPiReads(w.cwd, path, text);
      await expect(host.read(path)).resolves.toStrictEqual({
        block: true,
        reason: `/skills blocked access to ${disk}${suffix}`,
      });
    }
  });
});
