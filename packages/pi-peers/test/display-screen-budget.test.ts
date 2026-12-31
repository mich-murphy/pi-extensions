import { readFile } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import manifest from "../../../package.json" with { type: "json" };

const scripts = [
  {
    name: "setup",
    script: "test:bombadil:peers:setup",
    spec: "setup.bombadil.ts",
    helpers: ["setup-keys.ts"],
    limit: "2m",
  },
  {
    name: "success",
    script: "test:bombadil:peers:success",
    spec: "setup-success.bombadil.ts",
    helpers: ["setup-keys.ts", "setup-rename.ts"],
    limit: "4m",
  },
  {
    name: "messages",
    script: "test:bombadil:peers:messages",
    spec: "peers.bombadil.ts",
    helpers: [],
    limit: "150s",
  },
] as const;

function seconds(duration: string): number {
  return Number(duration.slice(0, -1)) * (duration.endsWith("m") ? 60 : 1);
}

describe("Bombadil guard budgets", () => {
  test.each(scripts)(
    "the $name run outlasts its declared Bombadil guards",
    async ({ script, spec, helpers, limit }) => {
      const command = manifest.scripts[script];
      expect(command).toContain(`--specification packages/pi-peers/test/bombadil/${spec} `);
      const declared = /--time-limit "\$\{BOMBADIL_TIME_LIMIT:-(?<duration>\d+[ms])\}"/u.exec(
        command,
      )?.groups?.duration;
      expect(declared).toBe(limit);
      const sources = await Promise.all(
        [spec, ...helpers].map(async (name) => ({
          name,
          text: await readFile(new URL(`./bombadil/${name}`, import.meta.url), "utf8"),
        })),
      );
      const guards = sources.flatMap(({ name, text }) =>
        Array.from(
          text.matchAll(/\.within\(\s*(?<duration>\d+)\s*,\s*"seconds"\s*,?\s*\)/gu),
          ({ groups }) => ({
            name,
            duration: Number(groups?.duration),
          }),
        ),
      );
      expect(guards.length, `No literal seconds guards found for ${script}`).toBeGreaterThan(0);
      for (const { name, duration } of guards) {
        expect(
          duration,
          `${name}: ${duration}s guard must expire before the run ends`,
        ).toBeLessThan(seconds(limit));
      }
    },
  );
});
