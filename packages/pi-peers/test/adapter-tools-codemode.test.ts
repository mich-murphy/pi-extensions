import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, test } from "vitest";
import { registerTools } from "../adapter/tools.js";
import type { PeerTool, PeerToolLoadout, ToolSession } from "../adapter/tools.js";
import { toolSession } from "./tool-session-fixture.js";

type Definition = Pick<
  PeerTool,
  | "name"
  | "description"
  | "exposure"
  | "namespace"
  | "outputSchema"
  | "promptGuidelines"
  | "prepareLoadout"
  | "execute"
>;

function definitions(getSession: () => ToolSession | undefined = () => undefined) {
  const tools = new Map<string, Definition>();
  registerTools(
    {
      registerTool: (tool) => {
        tools.set(tool.name, tool);
      },
    },
    getSession,
  );

  return tools;
}

function loadoutOf(...names: Array<string>): PeerToolLoadout {
  return { declared: names.map((name) => ({ name })) };
}

function requireTool(tools: Map<string, Definition>, name: string): Definition {
  const tool = tools.get(name);

  if (tool === undefined) {
    throw new Error(`Expected ${name} to be registered`);
  }

  return tool;
}

function requireOutputSchema(tool: Definition): TSchema {
  if (tool.outputSchema === undefined) {
    throw new Error(`Expected ${tool.name} to declare outputSchema`);
  }

  return tool.outputSchema;
}

function descriptionOf(tools: Map<string, Definition>, name: string): string {
  return requireTool(tools, name).description;
}

const note = "Not callable from codemode scripts; call it directly.";

describe("peers namespace", () => {
  test.each(["peers_list", "peers_send", "peers_take"])(
    "%s belongs to the peers namespace",
    (name) => {
      expect(definitions().get(name)?.namespace).toStrictEqual({
        name: "peers",
        description: "Discover and message other live Pi sessions.",
      });
    },
  );
});

describe("peers_list codemode contract", () => {
  test("uses default direct exposure so only mode hides it behind codemode", () => {
    expect(definitions().get("peers_list")?.exposure).toBeUndefined();
  });

  test("declares an outputSchema matched by success and error structuredContent", async () => {
    const listTool = requireTool(
      definitions(() => toolSession()),
      "peers_list",
    );
    const disconnectedTool = requireTool(definitions(), "peers_list");
    const schema = requireOutputSchema(listTool);

    const ok = await listTool.execute("1", {}, undefined);
    const failed = await disconnectedTool.execute("2", {}, undefined);

    expect(ok.structuredContent).toStrictEqual({ ok: true, peers: [] });
    expect(Value.Check(schema, ok.structuredContent)).toBe(true);
    expect(failed.structuredContent).toMatchObject({ ok: false, code: "unavailable" });
    expect(Value.Check(schema, failed.structuredContent)).toBe(true);
  });
});

describe("peers_take guidelines", () => {
  test("keeps waitSeconds guidance on the tool definition", () => {
    expect(definitions().get("peers_take")?.promptGuidelines).toStrictEqual(
      expect.arrayContaining([
        "To wait for a peer's reply, call peers_take with waitSeconds (30-120 is typical) instead of polling or sleeping.",
      ]),
    );
  });
});

describe.each(["peers_send", "peers_take"])("%s codemode note", (name) => {
  test("is model-only", () => {
    expect(definitions().get(name)?.exposure).toBe("model-only");
  });

  test("leaves the description unchanged when codemode is not declared", () => {
    const tools = definitions();

    const changes = tools
      .get(name)
      ?.prepareLoadout?.(loadoutOf("peers_list", "peers_send", "peers_take"));

    expect(changes).toBeUndefined();
  });

  test("tells the model to call it directly when codemode is declared in on mode", () => {
    const tools = definitions();
    const original = descriptionOf(tools, name);

    const changes = tools
      .get(name)
      ?.prepareLoadout?.(loadoutOf("peers_list", "peers_send", "peers_take", "codemode"));

    expect(changes).toStrictEqual({ descriptions: { [name]: `${original} ${note}` } });
  });

  test("tells the model to call it directly when codemode is declared in only mode", () => {
    const tools = definitions();
    const original = descriptionOf(tools, name);

    const changes = tools
      .get(name)
      ?.prepareLoadout?.(loadoutOf("peers_send", "peers_take", "codemode"));

    expect(changes).toStrictEqual({ descriptions: { [name]: `${original} ${note}` } });
  });
});

describe("peer tool prompt guidelines", () => {
  test.each(["peers_list", "peers_send", "peers_take"])(
    "%s instructs the model to name peers by worktree or label rather than bare handles",
    (name) => {
      expect(definitions().get(name)?.promptGuidelines).toStrictEqual(
        expect.arrayContaining([expect.stringMatching(/worktree or label.*handle/u)]),
      );
    },
  );
});
