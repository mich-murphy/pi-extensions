import { argv, env, stdout } from "node:process";
import { runTriage } from "../../triage-run.ts";

const [ledger, agentDir, repo, piCli, model] = argv.slice(2);

if (
  ledger === undefined ||
  agentDir === undefined ||
  repo === undefined ||
  piCli === undefined ||
  model === undefined
) {
  throw new Error("usage: run-triage.ts <ledger> <agentDir> <repo> <piCli> <model>");
}

await runTriage({
  ledger,
  agentDir,
  repo,
  piCli,
  group: undefined,
  model,
  dryRun: true,
  env,
  out: (text) => void stdout.write(text),
});
