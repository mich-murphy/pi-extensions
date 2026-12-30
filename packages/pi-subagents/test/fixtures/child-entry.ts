import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import retry from "../../../pi-retry/index.ts";
import { childExtension } from "../../child-extension.ts";
import { RUN_ENTRY, RUN_RECORD } from "../../contract.ts";

export default function fixture(pi: ExtensionAPI) {
  const append = pi.appendEntry.bind(pi);
  pi.appendEntry = (type, data) => {
    if (
      process.env.SUBAGENTS_B_FAIL_START === "1" &&
      type === RUN_ENTRY &&
      Schema.is(RUN_RECORD)(data) &&
      data.state === "started"
    ) {
      throw new Error("synthetic started append failure");
    }
    append(type, data);
  };
  if (process.env.SUBAGENTS_B_RETRY_ORDER === "before") {
    retry(pi);
  }
  childExtension(pi);
  if (process.env.SUBAGENTS_B_RETRY_ORDER === "after") {
    retry(pi);
  }
}
