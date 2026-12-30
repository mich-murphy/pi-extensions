import assert from "node:assert/strict";
import { attest, prerequisites } from "./launcher.native";

const { executable, reason } = prerequisites();
assert(executable !== undefined && reason === undefined, reason);
const selected = await attest(executable, true);
process.stdout.write(
  `Agent SDK: ${selected.sdkVersion}\nClaude Code: ${selected.version}\nClaude Code path: ${selected.executable}\n`,
);
