import { Context, Effect, Layer } from "effect";
import { describe, expect, test } from "vitest";
import { createCommandRunner } from "../command-runtime";
import type { CommandNotice } from "../command-runtime";

class Greeting extends Context.Service<Greeting, { readonly text: string }>()(
  "test/command-runtime/Greeting",
) {}

function countingLayer() {
  const builds = { count: 0 };

  const layer = Layer.effect(
    Greeting,
    Effect.sync(() => {
      builds.count += 1;

      return Greeting.of({ text: `hello ${builds.count}` });
    }),
  );

  return { builds, layer };
}

const greet = Effect.gen(function* () {
  return (yield* Greeting).text;
});

const asInfo = (text: string): CommandNotice => ({ text, level: "info" });

describe("command runtime", () => {
  test("rejects with a defect unchanged", async () => {
    const runner = createCommandRunner(countingLayer().layer);
    const defect = new Error("broken invariant");

    await expect(runner.report(Effect.die(defect), asInfo)).rejects.toBe(defect);
  });

  test("rebuilds the runtime for a command after shutdown and disposes repeatedly", async () => {
    const { builds, layer } = countingLayer();
    const runner = createCommandRunner(layer);

    await runner.report(greet, asInfo);
    await runner.dispose();
    await runner.dispose();

    await expect(runner.report(greet, asInfo)).resolves.toStrictEqual(asInfo("hello 2"));
    expect(builds.count).toBe(2);
  });
});
