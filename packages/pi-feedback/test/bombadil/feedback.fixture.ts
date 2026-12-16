import type { BombadilFixture } from "../../../../test-support/bombadil.ts";
import { ledgerPath } from "../../ledger.ts";
import { writeSeed } from "./feedback-ledger.ts";
import { MODEL, PROVIDER, SEEDS } from "./feedback-prompts.ts";

const START = SEEDS.find((seed) => seed === process.env.FEEDBACK_BOMBADIL_SEED) ?? "suppressed";

const fixture: BombadilFixture = (root) => {
  writeSeed(ledgerPath(root.agent), START);

  return {
    args: ["--model", `${PROVIDER}/${MODEL}`],
    omitDefaults: ["--no-tools"],
  };
};

export default fixture;
