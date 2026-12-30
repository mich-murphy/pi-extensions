import { childSessions } from "../../child-session.ts";
import type { ChildSessions, RunInput, SavedAgent } from "../../contract.ts";

type Legacy = { append?: (agent: SavedAgent, entry: RunInput) => "appended" | "missing" };

export function observeSessions(
  overrides: Partial<ChildSessions>,
  appended: (agent: SavedAgent, entry: RunInput) => void,
): ChildSessions {
  const frozen: ChildSessions & Legacy = childSessions;
  const append = frozen.append;
  return {
    ...frozen,
    ...overrides,
    ...(append === undefined
      ? null
      : {
          append(agent: SavedAgent, entry: RunInput) {
            const result = append(agent, entry);
            if (result === "appended") {
              appended(agent, entry);
            }
            return result;
          },
        }),
  };
}
