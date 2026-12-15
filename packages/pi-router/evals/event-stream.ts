import type { Usage } from "./result.ts";

export type Tokens = typeof Usage.Type;

export type AgentReport = {
  usage: Tokens;
  models: ReadonlyArray<string>;
  retries: number;
  webCalls: number;
  error: string | undefined;
  infra: boolean;
  usageLimit: boolean;
  networkDown: boolean;
};

export function addUsage(a: Tokens, b: Tokens): Tokens {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cost: { total: a.cost.total + b.cost.total },
  };
}

export const zeroUsage: Tokens = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: { total: 0 },
};

export function eventStream(line: (text: string) => void) {
  let buffer = "";
  let invalid = false;
  return {
    consume: (chunk: string): void => {
      const lines = (buffer + chunk).split("\n");
      buffer = lines.pop() ?? "";
      for (const text of lines) {
        try {
          line(text);
        } catch {
          invalid = true;
        }
      }
    },
    issue: () => {
      if (invalid) {
        return "invalid JSON event stream";
      }
      return buffer.length > 0 ? "incomplete JSON event stream" : undefined;
    },
  };
}

export function isWebTool(name: string): boolean {
  const normalized = name
    .replaceAll(/(?<lower>[a-z\d])(?<upper>[A-Z])/gu, "$<lower>_$<upper>")
    .toLowerCase();
  return (
    /^(?:mcp__|mcp_)?(?:exa|parallel)[_.:/-]/u.test(normalized) ||
    /(?:^|[_.:/-])(?:web|browser|fetch|webfetch|websearch)(?:$|[_.:/-])/u.test(normalized) ||
    /^(?:search|read_url)(?:$|[_.:/-])/u.test(normalized)
  );
}
