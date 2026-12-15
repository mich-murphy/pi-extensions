import { stripVTControlCharacters } from "node:util";
import type { AgentReport } from "./event-stream.ts";
import type { Phase, Verdict } from "./result.ts";
import type { invoke } from "./subprocess.ts";

const networkFault =
  /\b(?:EAI_AGAIN|ENOTFOUND|ECONN(?:RESET|REFUSED|ABORTED)|E(?:NET|HOST)UNREACH|ENETDOWN|ETIMEDOUT|UND_ERR_(?:CONNECT_TIMEOUT|SOCKET)|fetch failed|failed to fetch|network (?:error|failure|is unreachable|connection|request failed)|socket hang up|connection (?:error|reset|refused|timed out|closed)|could not resolve host|no such host|temporary failure in name resolution|tls handshake timeout)\b/iu;
const providerFault =
  /\b(?:rate[-_ ]limit|too many requests|overloaded|service unavailable|bad gateway|gateway timeout|authentication (?:failed|required)|please sign in|unauthenticated|unauthorized|resource[_ ]exhausted|invalid api key|(?:no|missing) api key|(?:http|status(?: code)?|code)["':= ]+(?:401|403|404|429|5\d\d))\b/iu;
const missingModel =
  /(?:^[ \t]*404\b|\b(?:not_found|unknown[-_ ]model|model\b.*?\b(?:not recognized|not found|does not exist))\b)/imu;
const usageLimit =
  /\b(?:usage[-_ ]limit(?![a-z\d])|insufficient[-_ ]quota|(?:reached|exceeded|exhausted) (?:your )?(?:(?:current|monthly|daily|weekly) )?(?:quota|allowance)\b|reached (?:your monthly|today's) .*?\b(?:allowance|limit)\b|(?:quota|allowance) (?:has been |is )?(?:reached|exceeded|exhausted|used up)\b)/iu;

export function isNetworkFault(text: string): boolean {
  return networkFault.test(text);
}

export function isUsageLimit(text: string): boolean {
  return usageLimit.test(text);
}

export function isInfraFault(text: string): boolean {
  return (
    isNetworkFault(text) ||
    providerFault.test(text) ||
    missingModel.test(text) ||
    isUsageLimit(text)
  );
}

function shortReason(message: string): string {
  return (
    stripVTControlCharacters(message).trim().replaceAll(/\s+/gu, " ").slice(0, 500) ||
    "Unknown cause"
  );
}

function lines(output: string): ReadonlyArray<string> {
  return stripVTControlCharacters(output)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function ungraded(
  outcome: "error" | "timeout",
  phase: Phase,
  reason: string,
  infra = isInfraFault(reason),
): Extract<Verdict, { outcome: "error" | "timeout" }> {
  const verdict = { outcome, phase, reason: shortReason(reason) };
  return infra ? { ...verdict, infra: true } : verdict;
}

function exitDetail(stderr: string, report: AgentReport): string {
  const output = lines(stderr);
  return (
    output.findLast((line) => isUsageLimit(line)) ??
    (report.usageLimit ? report.error : undefined) ??
    output.findLast((line) => isInfraFault(line)) ??
    output.at(-1) ??
    report.error ??
    "no diagnostics"
  );
}

function agentFailure(
  outcome: "error" | "timeout",
  reason: string,
  infra: boolean,
  limited: boolean,
) {
  const verdict = ungraded(outcome, "agent", reason, infra || limited);
  return limited ? { ...verdict, usageLimit: true as const } : verdict;
}

export function modelFailure(
  { code, stderr }: { code: number | null; stderr: string },
  report: AgentReport,
  agent = "Pi",
) {
  if (code === 0 && report.error === undefined) {
    return undefined;
  }
  const detail = code === 0 && agent === "Pi" ? report.error : exitDetail(stderr, report);
  const exit = code === null ? "was stopped by a signal" : `exited with code ${code}`;
  return agentFailure(
    "error",
    `${agent} ${exit}: ${detail}`,
    report.infra || isInfraFault(stderr),
    report.usageLimit || isUsageLimit(stderr),
  );
}

export async function agentTimeout(
  reason: string,
  report: AgentReport,
  probeFailed: boolean,
  online: () => Promise<boolean>,
) {
  if (report.usageLimit) {
    return agentFailure("timeout", `${reason}; ${report.error}`, true, true);
  }
  if (report.networkDown || probeFailed || !(await online())) {
    return ungraded("timeout", "agent", `${reason}; network outage observed`, true);
  }
  const detail = report.infra ? `${reason}; ${report.error}` : reason;
  return ungraded("timeout", "agent", detail, report.infra);
}

export function gradeVerdict({
  code,
  stdout,
  stderr,
}: Awaited<ReturnType<typeof invoke>>): Verdict {
  if (code === 0) {
    return { outcome: "pass" };
  }
  const out = lines(stdout);
  const err = lines(stderr);
  const failure = [...err, ...out].find((line) => /^(?:FAIL|[×✗])\s/u.test(line));
  const detail = failure ?? err[0] ?? out.at(-1);
  const exit = code === null ? "Grader was stopped by a signal" : `Grader exited with code ${code}`;
  const reason = detail === undefined ? exit : `${exit}: ${detail}`;
  return code === null
    ? ungraded("error", "grade", reason)
    : { outcome: "fail", reason: shortReason(reason) };
}
