import { describeOfflineClaude } from "./offline-sdk-launcher";
import { readInstalledSdk } from "./release-contract";

const sdk = await readInstalledSdk();
const claude = await describeOfflineClaude();
process.stdout.write(
  `Claude Agent SDK ${sdk.version}; Claude Code ${claude.version} at ${claude.path}\n`,
);
process.stdout.write(
  `HEGEL_SEED=${process.env.HEGEL_SEED ?? "12345"}; real CLI plans per property capped at 3\n`,
);
