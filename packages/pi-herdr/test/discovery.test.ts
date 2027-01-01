import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { registered } from "./support/registration.ts";

const fake = registered({ request: () => Effect.succeed({}) });

describe("Herdr tool discovery", () => {
  test("Herdr discovery teaches placement, tool families, and the ownership rule", () => {
    const { namespace } = fake.definition("snapshot");
    expect(namespace.description).toMatch(/workspaces.*tabs.*panes.*agents/iu);
    const instructions = namespace.instructions;
    expect(instructions).toMatch(/sibling.*tools\.herdr\.pane_split/u);
    expect(instructions).toMatch(/caller pane.*cwd.*focus=false/u);
    expect(instructions).toMatch(/pane_layout first.*wide.*right.*tall.*down/u);
    expect(instructions).toMatch(/pane_\* for shells.*agent_\* for coding agents/u);
    expect(instructions).toMatch(/only close.*you created unless asked/iu);
  });

  const labels = [
    ["snapshot", /snapshot/iu],
    ["workspace_create", /create.*workspace/iu],
    ["workspace_close", /close.*workspace/iu],
    ["tab_create", /create.*tab/iu],
    ["tab_close", /close.*tab/iu],
    ["pane_list", /list.*panes/iu],
    ["pane_layout", /pane layout/iu],
    ["pane_split", /split.*pane/iu],
    ["pane_run", /run command.*pane/iu],
    ["pane_send_text", /send text.*pane/iu],
    ["pane_send_keys", /send keys.*pane/iu],
    ["pane_read", /read.*pane/iu],
    ["pane_wait_output", /wait.*pane output/iu],
    ["pane_focus", /focus.*pane/iu],
    ["pane_rename", /rename.*pane/iu],
    ["pane_close", /close.*pane/iu],
    ["agent_list", /list.*agents/iu],
    ["agent_get", /get.*agent/iu],
    ["agent_start", /start.*agent/iu],
    ["agent_prompt", /prompt.*agent/iu],
    ["agent_wait", /wait.*agent/iu],
    ["agent_read", /read.*agent/iu],
    ["agent_send_keys", /send keys.*agent/iu],
    ["agent_focus", /focus.*agent/iu],
  ] as const;

  test.each(labels)("%s identifies its action and target in the UI label", (name, meaning) => {
    expect(fake.definition(name).label).toMatch(meaning);
  });

  test.each(labels)("%s gives the model a description", (name) => {
    expect(fake.definition(name).description.trim()).not.toBe("");
  });

  const guidance = [
    ["snapshot", /caller IDs.*layouts/iu],
    ["workspace_create", /initial tab.*root pane/iu],
    ["workspace_close", /and its panes/iu],
    ["tab_create", /root pane.*in a workspace/iu],
    ["tab_close", /and its panes/iu],
    ["pane_list", /filtered by workspace/iu],
    ["pane_layout", /rectangles.*splits/iu],
    ["pane_split", /right or down.*caller pane.*focus=false/iu],
    ["pane_run", /plus Enter/iu],
    ["pane_send_text", /without Enter/iu],
    ["pane_send_keys", /logical keys/iu],
    ["pane_read", /recent_unwrapped text/iu],
    ["pane_wait_output", /substring or Rust regex/iu],
    ["pane_rename", /or clear/iu],
    ["agent_list", /across panes/iu],
    ["agent_get", /name or pane ID/iu],
    ["agent_start", /idle shell pane/iu],
    ["agent_prompt", /optionally wait/iu],
    ["agent_wait", /idle\/done\/blocked.*explicit states/iu],
    ["agent_read", /terminal output/iu],
    ["agent_send_keys", /logical keys/iu],
    ["agent_focus", /agent's pane/iu],
  ] as const;

  test.each(guidance)("%s documents behavior not conveyed by its name", (name, meaning) => {
    expect(fake.definition(name).description).toMatch(meaning);
  });

  test.each([
    ["snapshot", ["workspaces", "items"], "WorkspaceInfo"],
    ["snapshot", ["tabs", "items"], "TabInfo"],
    ["pane_split", ["pane"], "PaneInfo"],
    ["agent_get", ["agent"], "AgentInfo"],
    ["pane_layout", ["layout"], "PaneLayout"],
    ["pane_layout", ["layout", "properties", "area"], "LayoutRect"],
    ["pane_read", ["read"], "PaneReadResult"],
  ] as const)(
    "%s exposes a reusable type at %j for Pi's generated docs",
    (name, path, typeName) => {
      expect(fake.output(name)).toHaveProperty(["properties", ...path, "title"], typeName);
    },
  );

  const parameterHelp = [
    ["workspace_create", "focus", /\bfalse\b/u],
    ["workspace_close", "close_group", /linked worktrees/iu],
    ["tab_create", "focus", /\bfalse\b/u],
    ["pane_layout", "pane_id", /caller pane/iu],
    ["pane_split", "pane_id", /caller pane/iu],
    ["pane_split", "focus", /\bfalse\b/u],
    ["pane_send_keys", "keys", /ctrl\+c.*enter/iu],
    ["pane_wait_output", "match", /substring/iu],
    ["pane_wait_output", "regex", /Rust/u],
    ["agent_get", "target", /name.*pane_id/iu],
    ["agent_start", "kind", /\bpi\b.*claude.*codex/iu],
    ["agent_prompt", "wait", /settled state/iu],
  ] as const;

  test.each(parameterHelp)("%s documents how to supply %s", (name, field, meaning) => {
    expect(fake.definition(name).parameters).toHaveProperty(
      ["properties", field, "description"],
      expect.stringMatching(meaning),
    );
  });

  test.each(["workspace_create", "tab_create", "pane_split"])(
    "%s requires write permission but is local and non-destructive",
    (name) => {
      expect(fake.definition(name).annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    },
  );
});
