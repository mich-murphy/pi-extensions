export const FAIL_TOOL = "feedback_bombadil_fail";
export const FAIL_ERROR = "Synthetic Bombadil fixture failure";
export const PROVIDER = "feedback-bombadil";
export const MODEL = "scripted";
export const LEDGER_COMMAND = "ledger";
export const ORACLE = "feedback-oracle";

export const SEEDS = ["none", "ready", "single", "suppressed", "resolved", "unattributed"] as const;

export type Seed = (typeof SEEDS)[number];

export const REPORT = {
  kind: "tool_error",
  area: "pi-feedback",
  component: FAIL_TOOL,
  summary: "The fixture tool failed",
  expected: "The fixture tool succeeds",
  actual: FAIL_ERROR,
  impact: "slowed",
} as const;

export type Plan = "fail" | "report";

export const PROMPT_PLANS = {
  fail: ["fail"],
  report: ["report"],
  both: ["fail", "report"],
} as const satisfies Record<string, ReadonlyArray<Plan>>;

export function planFor(prompt: string): ReadonlyArray<Plan> {
  return Object.entries(PROMPT_PLANS).find(([name]) => name === prompt)?.[1] ?? [];
}
