import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import { arrays, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { propertySettings } from "../../../../test-support/hegel-settings";
import type { GeneratedPlan } from "./cases.native";

export function seededPlan(): GeneratedPlan {
  let selected: GeneratedPlan | undefined;
  const budget = 6;
  new Hegel((tc) => {
    const suffix = tc.draw(integers({ minValue: 0, maxValue: 1_000_000 })).toString(36);
    selected = {
      text: { suffix, split: tc.draw(integers({ minValue: 1, maxValue: 16 })) },
      escape: tc
        .draw(arrays(sampledFrom(["'", '"', "\\", "\n", "(x)", "λ"]), { minSize: 1, maxSize: 8 }))
        .join(""),
      recovery: { suffix, split: tc.draw(integers({ minValue: 1, maxValue: 32 })) },
      cache: {
        suffix,
        padding: tc.draw(integers({ minValue: 120, maxValue: 260 })),
        extra: tc.draw(integers({ minValue: 0, maxValue: 3 })),
        base: tc.draw(integers({ minValue: 20, maxValue: 50 })),
      },
    };
  })
    .settings({ ...propertySettings(budget), testCases: budget })
    .runSync();
  assert(selected !== undefined);
  return selected;
}
