import { afterEach, describe, expect, test, vi } from "vitest";
import { SUBAGENT_BOOTSTRAP_ENV } from "../../shared/subagent-process.js";
import registerCommunication from "../index.js";
import { extensionFixture } from "./extension-fixture.js";

describe("peers registration in a subagent process", () => {
  afterEach(() => vi.unstubAllEnvs());

  test("only registers events, tools and the command in ordinary Pi", () => {
    const on = vi.fn<(event: string, handler: unknown) => void>();
    const fixture = extensionFixture({ on });
    vi.stubEnv(SUBAGENT_BOOTSTRAP_ENV, "{}");
    registerCommunication(fixture.api);
    expect(on).not.toHaveBeenCalled();
    expect(fixture.tools.tools).toStrictEqual([]);
    expect([...fixture.commands]).toStrictEqual([]);

    vi.stubEnv(SUBAGENT_BOOTSTRAP_ENV, undefined);
    registerCommunication(fixture.api);
    expect(on).toHaveBeenCalledWith("session_start", expect.any(Function));
    expect(fixture.tools.tools.map(({ name }) => name).toSorted()).toStrictEqual([
      "peers_list",
      "peers_send",
      "peers_take",
    ]);
    expect([...fixture.commands.keys()]).toStrictEqual(["peers"]);
  });
});
