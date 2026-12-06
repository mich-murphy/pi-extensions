import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { findTailscale } from "../onboarding/tailscale.js";

const variants = [
  "missing first path",
  "direct path",
  "eight relative links",
  "nine relative links",
  "trusted wrapper",
  "wrapper at limit",
  "nested wrapper",
  "wrapper target mode",
  "wrapper interpreter mode",
] as const;
type Variant = (typeof variants)[number];

function writeProgram(path: string, mode: number, bytes = "Fixture program\n") {
  writeFileSync(path, bytes, { mode: 0o600 });
  chmodSync(path, mode);
  return path;
}

function relativeChain(path: string, count: number) {
  let previous = path;
  for (let index = 0; index < count; index += 1) {
    const link = `${path}-${String(index)}`;
    symlinkSync(basename(previous), link);
    previous = link;
  }
  return previous;
}

function programCandidate(root: string, variant: Variant, tc: TestCase) {
  const program = writeProgram(join(root, "program"), tc.draw(sampledFrom([0o500, 0o700, 0o755])));
  const lengths = { "eight relative links": 8, "nine relative links": 9 };
  if (variant === "missing first path") {
    return { first: join(root, "missing"), selected: undefined };
  }
  if (variant === "direct path") {
    return { first: program, selected: program };
  }
  if (variant === "eight relative links" || variant === "nine relative links") {
    return {
      first: relativeChain(program, lengths[variant]),
      selected: variant === "eight relative links" ? program : null,
    };
  }
  return wrapperCandidate(root, variant, tc);
}

function wrapperCandidate(root: string, variant: Variant, tc: TestCase) {
  const depth = tc.draw(sampledFrom([0, 1, 8]));
  const nested = variant === "nested wrapper";
  const inInterpreter = tc.draw(booleans());
  const unsafeMode = tc.draw(sampledFrom([0o644, 0o775, 0o757]));
  const interpreter = writeProgram(
    join(root, "interpreter"),
    variant === "wrapper interpreter mode" ? unsafeMode : 0o700,
    nested && inInterpreter ? "#!/does-not-run\n" : undefined,
  );
  const target = writeProgram(
    join(root, "private-target"),
    variant === "wrapper target mode" ? unsafeMode : 0o755,
    nested && !inInterpreter ? "#!/does-not-run\n" : undefined,
  );
  const header = `#!${relativeChain(interpreter, depth)}\n${relativeChain(target, depth)}\n#`;
  const size = variant === "wrapper at limit" ? 4096 : tc.draw(sampledFrom([512, 4095]));
  const wrapper = writeProgram(join(root, "wrapper"), 0o755, header.padEnd(size, " "));
  const first = relativeChain(wrapper, tc.draw(sampledFrom([0, 1, 8])));
  return { first, selected: variant === "trusted wrapper" ? wrapper : null };
}

async function assertExecutablePath(root: string, tc: TestCase, hit: (label: Variant) => void) {
  const variant = tc.draw(sampledFrom(variants));
  tc.note(variant);
  const { first, selected } = programCandidate(root, variant, tc);
  const fallback = writeProgram(join(root, "later-candidate"), 0o700);
  const result = findTailscale([join(root, "absent"), first, fallback]);
  if (selected === null) {
    await expect(result).rejects.toThrow("Tailscale failed or gave an unexpected answer");
  } else {
    await expect(result).resolves.toBe(selected ?? fallback);
  }
  hit(variant);
}

async function assertPathCase(parent: string, tc: TestCase, hit: (label: Variant) => void) {
  const root = mkdtempSync(join(parent, "candidate-"));
  try {
    await assertExecutablePath(root, tc, hit);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Tailscale executable paths", () => {
  test(
    "only the first present candidate is considered, including wrapper programs",
    async () => {
      const root = mkdtempSync(join(realpathSync(tmpdir()), "peers-program-"));
      try {
        await reachRun(propertySettings(100), variants, async (tc, hit) =>
          assertPathCase(root, tc, hit),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    propertyTimeout(5000, 100),
  );
});
