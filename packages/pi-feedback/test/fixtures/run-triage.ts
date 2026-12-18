import { argv, env, stdout } from "node:process";
import { runTriage } from "../../triage-run.ts";

const [ledger, agentDir, repo, model] = argv.slice(2);

if (ledger === undefined || agentDir === undefined || repo === undefined || model === undefined) {
  throw new Error("usage: run-triage.ts <ledger> <agentDir> <repo> <model>");
}

await runTriage({
  ledger,
  agentDir,
  repo,
  group: undefined,
  model,
  dryRun: true,
  env,
  out: (text) => void stdout.write(text),
});
