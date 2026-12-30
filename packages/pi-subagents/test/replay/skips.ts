import type { ToolAction } from "../../contract.ts";
import type { Plan } from "./convert.ts";
import type { History } from "./history.ts";

export type Skip = { id: number; action: ToolAction; reason: "noTarget" | "noSender" };

export function expectedSkips({ steps }: Plan): Array<Skip> {
  const targets = new Set(
    steps.flatMap(({ call }) => (call.action === "spawn" ? [call.args.name] : [])),
  );
  return steps.flatMap(({ id, call }) => {
    if ("name" in call.args && !targets.has(call.args.name)) {
      return [{ id, action: call.action, reason: "noTarget" }];
    }
    const target = "to" in call.args ? call.args.to : "main";
    return target === "main" || targets.has(target)
      ? []
      : [{ id, action: call.action, reason: "noTarget" }];
  });
}

export function skipDefects(actual: ReadonlyArray<Skip>, expected: ReadonlyArray<Skip>) {
  const label = ({ id, action, reason }: Skip) => `[replay:${id}] ${action} ${reason}`;
  const remaining = expected.map((skip) => label(skip));
  const defects = [];
  for (const skipped of actual.map((skip) => label(skip))) {
    const index = remaining.indexOf(skipped);
    if (index === -1) {
      defects.push(`unexpected skip ${skipped}`);
    } else {
      remaining.splice(index, 1);
    }
  }
  return [...defects, ...remaining.map((skipped) => `missing skip ${skipped}`)];
}

export function selectSessions(sessions: ReadonlyArray<History>, only: string) {
  if (only === "all") {
    return { selected: sessions, defects: sessions.length === 0 ? ["no sessions"] : [] };
  }
  if (!/^\d+(?:,\d+)*$/u.test(only)) {
    return { selected: [], defects: ["invalid session selection"] };
  }
  const ids = new Set(only.split(",").map(Number));
  const selected = sessions.filter(({ session }) => ids.has(session));
  for (const { session } of selected) {
    ids.delete(session);
  }
  return { selected, defects: [...ids].map((id) => `session ${id}: not found`) };
}
