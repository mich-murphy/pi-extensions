import process from "node:process";
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { fakeAgent } from "../fake-agent.ts";
import type { Scenario } from "../fake-agent.ts";

const scenarios = new Set<string>(["reply", "permission", "unsigned", "hang", "refuse"]);
const requested = process.env.FAKE_AGY_SCENARIO ?? "reply";

if (process.argv[2] !== "acp" || !scenarios.has(requested)) {
  process.stderr.write(`fake agy: unexpected arguments ${process.argv.slice(2).join(" ")}\n`);
  process.exitCode = 2;
} else {
  process.stderr.write(`fake agy started in ${process.cwd()}\n`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked against the scenario set above
  const connection = fakeAgent(requested as Scenario).connect(
    ndJsonStream(
      Writable.toWeb(process.stdout),
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node's web stream yields stdin bytes
      Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
    ),
  );
  await connection.closed;
}
