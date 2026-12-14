import process from "node:process";
import { errnoCode } from "../shared/errno.ts";
import { agentDir } from "./agent-dir.ts";
import { runCli } from "./commands.ts";
import { ledgerPath } from "./ledger.ts";

process.stdout.once("error", (error: Error) => {
  if (errnoCode(error) !== "EPIPE") {
    throw error;
  }
});

process.exitCode = await runCli(process.argv.slice(2), {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
  ledger: ledgerPath(agentDir(process.env)),
});
