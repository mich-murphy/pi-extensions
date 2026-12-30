import {
  CHILD_ACTIONS,
  CODEMODE_TOOL,
  REPLY_TOOL,
  SUBAGENTS_NAMESPACE,
  TOOL_NAMES,
} from "./contract.ts";
import type { ResolveAllowlist } from "./contract.ts";

const childTools = CHILD_ACTIONS.map((action) => TOOL_NAMES[action]);
const reserved = new Set<string>([...Object.values(TOOL_NAMES), CODEMODE_TOOL, REPLY_TOOL]);

export const resolveAllowlist: ResolveAllowlist = (inventory, selectors, reply) => {
  const includes = (name: string) => selectors === null || selectors.includes(name);
  const direct = inventory.direct
    .map(({ name }) => name)
    .filter((name) => !reserved.has(name) && includes(name));
  const namespaces = inventory.namespaces.filter(
    ({ name }) => name !== SUBAGENTS_NAMESPACE && includes(name),
  );
  const explicitCodemode = inventory.codemode !== null && includes(CODEMODE_TOOL);
  const messaging = explicitCodemode || direct.length > 0 || namespaces.length > 0;
  const kept = messaging && inventory.codemode !== null ? [CODEMODE_TOOL, ...childTools] : [];
  const replyTools = reply ? [REPLY_TOOL] : [];
  const namespaceTools = namespaces.flatMap(({ callable }) =>
    callable.filter((name) => !reserved.has(name)),
  );
  const unscoped = (selectors === null ? (inventory.unscopedCallable ?? []) : []).filter(
    (name) => !reserved.has(name),
  );
  const allowedCallableTools = [
    ...new Set([...direct, ...namespaceTools, ...unscoped, ...kept.slice(1)]),
  ];
  const selectedTools = [
    ...new Set([...direct, ...kept, ...namespaceTools, ...unscoped, ...replyTools]),
  ];
  const rpcArgs =
    selectedTools.length === 0 ? ["--no-tools"] : ["--tools", selectedTools.join(",")];
  if (!selectedTools.some((name) => name.startsWith("mcp__"))) {
    rpcArgs.push("--exclude-tools", "mcp__*");
  }
  const recognized = new Set([
    ...direct,
    ...namespaces.map(({ name }) => name),
    ...(explicitCodemode ? [CODEMODE_TOOL] : []),
  ]);
  return {
    selectors: selectors === null ? null : selectors.filter((name) => recognized.has(name)),
    reported: [
      ...new Set([
        ...direct,
        ...kept,
        ...namespaces.map(({ name }) => name),
        ...unscoped,
        ...replyTools,
      ]),
    ],
    rpcArgs,
    allowedCallableTools,
  };
};
