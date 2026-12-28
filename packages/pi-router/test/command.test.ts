import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { visibleWidth } from "@earendil-works/pi-tui";
import { Result } from "effect";
import { assert, describe, expect, test, vi } from "vitest";
import { REWRITE_PROVIDER } from "../contract.ts";
import routerExtension from "../index.ts";
import {
  MISSING_KEY,
  choosing,
  customModel,
  decisionModel,
  draft,
  failedMessage,
  user,
  staticModel,
} from "./router-fixture.ts";
import { back, commandSession, confirm, find, pick, press, write } from "./router-ui.ts";

const SMALL = choosing("small/one");
const LARGE = choosing("large/one");
const DOWN = "\u001B[B";
const PAGE_DOWN = "\u001B[6~";

const ALL_KINDS = [
  { key: "main", label: "Main model", kind: "model", description: "Used first" },
  { key: "others", label: "Other models", kind: "models" },
  { key: "judge", label: "Judge", kind: "classifier" },
  { key: "limit", label: "Limit", kind: "number", placeholder: "20" },
  { key: "note", label: "Note", kind: "text" },
  {
    key: "speed",
    label: "Speed",
    kind: "select",
    options: [
      { value: "s", label: "Slow" },
      { value: "f", label: "Fast" },
    ],
  },
  {
    key: "steps",
    label: "Steps",
    kind: "list",
    minItems: 1,
    maxItems: 2,
    fields: [{ key: "size", label: "Size", kind: "number" }],
  },
];

const ALL_VALUES = {
  main: "small/one",
  others: ["small/one", "large/one"],
  judge: "judge/jev",
  limit: 5,
  note: "5",
  speed: "f",
  steps: [{ size: 1 }, { size: 2 }],
};

const fullModel = { ...customModel, routing_rule_config: ALL_VALUES };

const CREATE_STATIC = [
  pick("New virtual model"),
  pick("ID"),
  write("quick"),
  pick("Routing rule"),
  pick("Static"),
  pick("Model"),
  find("small/one"),
  pick("Maximum thinking level"),
  pick("high"),
];

type Session = Awaited<ReturnType<typeof commandSession>>;

function savedModels({ store }: Session) {
  const models = store.listModels();
  assert(Result.isSuccess(models));

  return models.success;
}

function savedRules({ store }: Session) {
  const rules = store.listRules();
  assert(Result.isSuccess(rules));

  return rules.success.map(({ rule_id: id }) => id);
}

function beforeNextSave({ store }: Session, change: () => Promise<void>): void {
  const { upsertModel } = store;
  vi.spyOn(store, "upsertModel").mockImplementationOnce(async (...call) => {
    await change();

    return upsertModel(...call);
  });
}

function catalogSize(screen = ""): number {
  return Number(/\(\d+\/(?<total>\d+)\)/u.exec(screen)?.groups?.total);
}

describe("the /router menu", () => {
  test("lists each virtual model with its rule, state and availability", async () => {
    const session = await commandSession();
    await session.save({ ...decisionModel, enabled: false });
    await session.removeProvider("small");
    await session.removeProvider("large");
    await session.play();

    expect(session.screens[0]).toMatch(/auto +Decision · Disabled · Not available/u);
    expect(session.screens[0]).toContain("New virtual model");
    expect(session.screens[0]).toContain("Routing rules");
  });

  test("creates a Static virtual model", async () => {
    const session = await commandSession();
    await session.play(...CREATE_STATIC, pick("Save"));

    expect(savedModels(session)).toStrictEqual([
      { ...staticModel, id: "quick", max_thinking_level: "high" },
    ]);
    expect(session.modelsChanged).toHaveBeenCalledTimes(1);
    expect(session.notices).toStrictEqual(["Saved quick."]);
    expect(session.screens.at(-1)).toMatch(/→ quick +Static · Enabled · Available/u);
  });

  test("changes nothing when cancelled after any step", async () => {
    const session = await commandSession();

    for (let steps = 0; steps <= CREATE_STATIC.length; steps += 1) {
      await session.play(...CREATE_STATIC.slice(0, steps));
    }

    expect(existsSync(session.path)).toBe(false);
    expect(session.modelsChanged).not.toHaveBeenCalled();
  });

  test("can return to a form with unsaved changes", async () => {
    const session = await commandSession();
    await session.play(...CREATE_STATIC, back, pick("Keep editing"), pick("Save"));

    expect(savedModels(session)).toMatchObject([{ id: "quick" }]);
  });

  test("keeps editing when Esc is pressed at the discard question", async () => {
    const session = await commandSession();
    await session.play(...CREATE_STATIC, back, back, pick("Save"));

    expect(savedModels(session)).toMatchObject([{ id: "quick" }]);
  });

  test("leaves the form when an RPC client closes the discard question", async () => {
    const session = await commandSession({ mode: "rpc" });
    await session.play(pick("New virtual model"), pick("ID"), write("quick"), back, back);

    expect(session.screens.filter((screen) => screen.startsWith("Discard"))).toHaveLength(1);
    expect(session.screens.at(-1)).toMatch(/^Router/u);
    expect(savedModels(session)).toStrictEqual([]);
  });

  test("explains a damaged data file instead of opening", async () => {
    const session = await commandSession();
    await session.save(staticModel);
    writeFileSync(session.path, "{");
    await session.play();

    expect(session.screens).toStrictEqual([]);
    expect(session.notices.join("\n")).toContain("is damaged");
  });

  test("rejects arguments", async () => {
    const session = await commandSession();
    await session.session.prompt("/router list");

    expect(session.notices).toStrictEqual(["Usage: /router"]);
    expect(session.screens).toStrictEqual([]);
  });
});

describe("a virtual model's page", () => {
  test("shows the last choice in this session and its reason", async () => {
    const session = await commandSession();
    const virtual = session.registry.find("router", "auto");
    assert(virtual !== undefined);
    await session.save(decisionModel);
    await session.play(pick("auto"));

    expect(session.screens[1]).toContain("Rule: Decision");
    expect(session.screens[1]).not.toContain("Last choice");

    await session.session.setModel(virtual);
    await session.session.prompt("one");
    session.classify.mockRejectedValue(new Error("judge is down"));
    await session.session.prompt("two");
    await session.play(pick("auto"));

    expect(session.screens[1]).toContain("Last choice in this session: small/one");
    expect(session.screens[1]).toContain("Reason: The decision model failed: judge is down");
  });

  test("doesn't show another virtual model's choice", async () => {
    const session = await commandSession();
    const virtual = session.registry.find("router", "auto");
    assert(virtual !== undefined);
    await session.save(decisionModel);
    assert(Result.isSuccess(await session.store.createModel({ ...staticModel, id: "unused" })));
    await session.session.setModel(virtual);
    await session.session.prompt("one");
    await session.play(pick("unused"));

    expect(session.screens[1]).toContain("Rule: Static");
    expect(session.screens[1]).not.toContain("Last choice");
  });

  test("disables and enables", async () => {
    const session = await commandSession();
    await session.save({ ...decisionModel, max_thinking_level: "low" });
    const [before] = savedModels(session);
    await session.play(pick("auto"), pick("Disable"));

    expect(savedModels(session)).toStrictEqual([{ ...before, enabled: false }]);

    await session.play(pick("auto"), pick("Enable"));

    expect(savedModels(session)).toStrictEqual([before]);
    expect(session.modelsChanged).toHaveBeenCalledTimes(2);
  });

  test("renames, and asks again when the ID is taken or invalid", async () => {
    const session = await commandSession();
    await session.save(decisionModel);
    assert(Result.isSuccess(await session.store.createModel({ ...staticModel, id: "taken" })));
    await session.play(
      pick("auto"),
      pick("Rename"),
      write("taken"),
      write("Not Valid"),
      write("fresh"),
    );

    expect(session.editors.map(({ text }) => text)).toStrictEqual(["auto", "taken", "Not Valid"]);
    expect(session.editors[1]?.title).toContain("The ID taken is already in use.");
    expect(session.editors[2]?.title).toContain("lowercase letters");
    expect(savedModels(session)).toMatchObject([
      { ...decisionModel, id: "fresh" },
      { id: "taken" },
    ]);
    expect(session.modelsChanged).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["Disable", [pick("Disable")]],
    ["Rename", [pick("Rename"), write("fresh")]],
    ["Edit", [pick("Edit"), pick("Maximum thinking level"), pick("low"), pick("Save")]],
  ])("%s keeps a change made in another session, and says so", async (_name, steps) => {
    const session = await commandSession();
    const { store } = session;
    const theirs = { ...staticModel, routing_rule_config: { modelId: "large/one" } };
    await session.save(staticModel);
    const upsertModel = store.upsertModel;
    beforeNextSave(session, async () => {
      await upsertModel("auto", theirs);
    });
    await session.play(pick("auto"), ...steps);

    expect(savedModels(session)).toStrictEqual([{ ...theirs, max_thinking_level: null }]);
    expect([...session.screens, ...session.editors.map(({ title }) => title)].join("\n")).toContain(
      "changed or deleted in another Pi session",
    );
  });

  test("doesn't bring back a model that another session deleted", async () => {
    const session = await commandSession();
    await session.save(staticModel);
    beforeNextSave(session, async () => {
      await session.store.deleteModel("auto");
    });
    await session.play(pick("auto"), pick("Disable"));

    expect(savedModels(session)).toStrictEqual([]);
    expect(session.notices.join("\n")).toContain("changed or deleted in another Pi session");
  });

  test("disables a model whose decision model is no longer available", async () => {
    const session = await commandSession();
    await session.save(decisionModel);
    session.runtime.registerProvider("judge", { apiKey: MISSING_KEY });
    await session.play(pick("auto"), pick("Disable"));

    expect(savedModels(session)).toMatchObject([{ id: "auto", enabled: false }]);
  });

  test("deletes only after confirmation", async () => {
    const session = await commandSession();
    await session.save(staticModel);
    await session.play(pick("auto"), pick("Delete"), confirm(false));

    expect(savedModels(session)).toHaveLength(1);

    await session.play(pick("auto"), pick("Delete"), confirm(true));

    expect(savedModels(session)).toStrictEqual([]);
    expect(session.modelsChanged).toHaveBeenCalledTimes(1);
  });

  test("lets the user replace a rule that was deleted", async () => {
    const session = await commandSession();
    await session.publish(SMALL);
    await session.save({ ...customModel, enabled: false });
    assert(Result.isSuccess(await session.store.revokeRule("my-rule")));
    await session.play(pick("auto"), pick("Enable"));

    expect(session.screens.at(-2)).toContain("The routing rule my-rule no longer exists.");
    expect(savedModels(session)).toMatchObject([{ enabled: false }]);

    await session.play(
      pick("auto"),
      pick("Edit"),
      pick("Save"),
      pick("Routing rule"),
      pick("Static"),
      pick("Model"),
      find("large/one"),
      pick("Save"),
    );

    expect(savedModels(session)).toMatchObject([
      { routing_rule_id: "select_fixed_model", routing_rule_config: { modelId: "large/one" } },
    ]);
  });
});

describe("the settings form", () => {
  test("covers all seven field kinds and saves typed values", async () => {
    const session = await commandSession();
    await session.publish(SMALL, ALL_KINDS);
    await session.play(
      pick("New virtual model"),
      pick("ID"),
      write("auto"),
      pick("Routing rule"),
      pick("My rule"),
      pick("Main model"),
      find("small/one"),
      pick("Other models"),
      pick("Add a model"),
      find("small/one"),
      pick("Add a model"),
      find("large/one"),
      pick("Done"),
      pick("Judge"),
      find("judge/jev"),
      pick("Limit"),
      write(" 5 "),
      pick("Note"),
      write("5"),
      pick("Speed"),
      pick("Fast"),
      pick("Steps"),
      pick("Add an item"),
      pick("Size"),
      write("1"),
      pick("Done"),
      pick("Add an item"),
      pick("Size"),
      write("2"),
      pick("Done"),
      pick("Done"),
      pick("Save"),
    );

    expect(savedModels(session)).toStrictEqual([{ ...fullModel, max_thinking_level: null }]);
  });

  test("shows saved values, descriptions and placeholders when editing", async () => {
    const session = await commandSession();
    await session.publish(SMALL, ALL_KINDS);
    await session.save(fullModel);
    await session.play(pick("auto"), pick("Edit"), pick("Main model"), back, pick("Limit"));
    const form = session.screens[2];

    for (const row of [
      /Main model +small\/one/u,
      /Other models +small\/one, large\/one/u,
      /Judge +judge\/jev/u,
      /Limit +5/u,
      /Note +5/u,
      /Speed +Fast/u,
      /Steps +2 items/u,
    ]) {
      expect(form).toMatch(row);
    }

    expect(session.screens[3]).toContain("Used first");
    expect(session.editors).toStrictEqual([{ title: "Limit\nExample: 20", text: "5" }]);
    expect(savedModels(session)).toMatchObject([fullModel]);
  });

  test("edits and removes list items and listed models", async () => {
    const session = await commandSession();
    await session.publish(SMALL, ALL_KINDS);
    await session.save(fullModel);
    await session.play(
      pick("auto"),
      pick("Edit"),
      pick("Other models"),
      pick("small/one"),
      pick("Done"),
      pick("Steps"),
      pick("Steps 2"),
      pick("Edit"),
      pick("Size"),
      write("7"),
      pick("Done"),
      pick("Steps 1"),
      pick("Remove"),
      pick("Done"),
      pick("Save"),
    );

    expect(savedModels(session)).toMatchObject([
      { routing_rule_config: { ...ALL_VALUES, others: ["large/one"], steps: [{ size: 7 }] } },
    ]);
  });

  test("states the list limits and stops adding at the maximum", async () => {
    const session = await commandSession();
    await session.publish(SMALL, ALL_KINDS);
    await session.save(fullModel);
    await session.play(pick("auto"), pick("Edit"), pick("Steps"), pick("Steps 1"), pick("Remove"));
    const lists = session.screens.filter((screen) => screen.includes("Needs 1 to 2 items."));

    expect(lists).toHaveLength(2);
    expect(lists[0]).not.toContain("Add an item");
    expect(lists[1]).toContain("Add an item");
  });

  test("asks again for a number and keeps what was typed", async () => {
    const session = await commandSession();
    await session.publish(SMALL, ALL_KINDS);
    await session.save(fullModel);
    await session.play(
      pick("auto"),
      pick("Edit"),
      pick("Limit"),
      write("five"),
      write(""),
      write("0.5"),
      pick("Save"),
    );

    expect(session.editors.map(({ text }) => text)).toStrictEqual(["5", "five", ""]);
    expect(session.editors[1]?.title).toContain("Enter a number");
    expect(savedModels(session)).toMatchObject([{ routing_rule_config: { limit: 0.5 } }]);
  });

  test("shows each refused field with its message and keeps the entries", async () => {
    const session = await commandSession();
    await session.publish(SMALL, ALL_KINDS);
    await session.play(
      pick("New virtual model"),
      pick("Save"),
      pick("ID"),
      write("auto"),
      pick("Routing rule"),
      pick("My rule"),
      pick("Note"),
      write("kept"),
      pick("Steps"),
      pick("Add an item"),
      pick("Done"),
      pick("Done"),
      pick("Save"),
    );
    const refused = session.screens.find((screen) => screen.includes("save again:\n Main"));

    expect(session.screens[2]).toContain("ID: Enter an ID.");
    expect(session.screens[2]).toContain("Routing rule: Choose a rule.");
    expect(refused).toContain("Main model: A value is required.");
    expect(refused).toContain("Limit: A value is required.");
    expect(refused).toContain("Steps 1, Size: A value is required.");
    expect(refused).toMatch(/Note +kept/u);
    expect(refused).toMatch(/ID +auto/u);
    expect(savedModels(session)).toStrictEqual([]);
    expect(session.modelsChanged).not.toHaveBeenCalled();
  });

  test("keeps the settings of a rule while another one is tried", async () => {
    const session = await commandSession();
    await session.save(decisionModel);
    await session.play(
      pick("auto"),
      pick("Edit"),
      pick("Routing rule"),
      pick("Static"),
      pick("Routing rule"),
      pick("Decision"),
      pick("Save"),
    );

    expect(session.notices).toStrictEqual(["Saved auto."]);
    expect(savedModels(session)).toMatchObject([decisionModel]);
  });

  test("removes the chosen list item, not another one", async () => {
    const session = await commandSession();
    await session.publish(SMALL, ALL_KINDS);
    await session.save(fullModel);
    await session.play(
      pick("auto"),
      pick("Edit"),
      pick("Steps"),
      pick("Steps 2"),
      pick("Remove"),
      pick("Done"),
      pick("Save"),
    );

    expect(savedModels(session)).toMatchObject([
      { routing_rule_config: { ...ALL_VALUES, steps: [{ size: 1 }] } },
    ]);
  });

  test("leaves a disabled virtual model disabled when it is edited", async () => {
    const session = await commandSession();
    await session.save({ ...staticModel, enabled: false });
    await session.play(pick("auto"), pick("Edit"), pick("Model"), find("large/one"), pick("Save"));

    expect(savedModels(session)).toMatchObject([
      { enabled: false, routing_rule_config: { modelId: "large/one" } },
    ]);
  });

  test("starts Decision with Jev when it is available", async () => {
    const session = await commandSession();
    const script = [pick("New virtual model"), pick("Routing rule"), pick("Decision")];
    await session.play(...script);

    expect(session.screens.join("\n")).toMatch(/Decision model +Not set/u);

    await session.runtime.setRuntimeApiKey("typesafe", "offline");
    await session.play(...script);

    expect(session.screens.join("\n")).toMatch(/Decision model +typesafe\/jev-latest/u);
  });
});

describe("the model picker", () => {
  test("filters a catalog of hundreds and never offers a virtual model", async () => {
    const session = await commandSession();
    await session.save(staticModel);
    await session.play(
      pick("auto"),
      pick("Edit"),
      pick("Model"),
      press(..."large/one".split("")),
      pick("Model"),
      press(..."router/auto".split("")),
    );
    const total = catalogSize(session.screens[3]);

    expect(total).toBeGreaterThan(500);
    expect(session.screens[3]).toContain("Type to search");
    expect(session.screens[12]).toMatch(/→ large\/one +Available/u);
    expect(session.screens.join("\n")).not.toMatch(/^(?:→| ) router\/auto/mu);
  });

  test("offers only available decision models", async () => {
    const session = await commandSession();
    await session.save(decisionModel);
    await session.play(pick("auto"), pick("Edit"), pick("Decision model"));

    expect(session.screens[3]).toContain("judge/jev");
    expect(session.screens[3]).not.toContain("typesafe/jev-latest");
  });

  test("says so when there is no model to choose", async () => {
    const session = await commandSession();
    await session.save(decisionModel);
    await session.removeProvider("judge");
    await vi.waitFor(() => {
      expect(session.registry.getProviderAuthStatus("judge").configured).toBe(false);
    });
    await session.play(pick("auto"), pick("Edit"), pick("Decision model"));

    expect(session.screens[3]).toContain("No model is available to choose.");
  });
});

describe("routing rules", () => {
  test("shows the source, settings and users of the built-in rules", async () => {
    const session = await commandSession();
    await session.save(decisionModel);
    await session.play(
      pick("Routing rules"),
      pick("Static"),
      pick("View source"),
      back,
      back,
      pick("Decision"),
      pick("View source"),
    );
    const shown = session.screens.join("\n");

    expect(session.screens[1]).toMatch(/Static +Not used/u);
    expect(session.screens[1]).toMatch(/Decision +Used by auto/u);
    expect(shown).toContain("export function chooseStatic(");
    expect(shown).toContain('from "@earendil-works/pi-ai";');
    expect(shown).toContain("Routes (routes): list");
    expect(shown).toContain("When to use (criteria): text");
    expect(shown).not.toMatch(/^(?:→| ) Delete/mu);
  });

  test("shows a custom rule's users, settings, and earlier versions with their source", async () => {
    const session = await commandSession();
    await session.publish(SMALL, ALL_KINDS);
    await session.publish(LARGE, ALL_KINDS);
    await session.save({ ...fullModel, enabled: false });
    await session.play(
      pick("Routing rules"),
      pick("My rule"),
      pick("View source"),
      back,
      pick("Earlier versions"),
      pick("Version 1"),
      back,
    );
    const page = session.screens[2];
    const source = session.screens[3];
    const versions = session.screens[5];
    const earlier = session.screens[6];

    expect(page).toContain("Version 2");
    expect(page).toContain("Used by auto (disabled)");
    expect(page).toContain("Speed (speed): select, one of Slow, Fast");
    expect(source).toContain('"large/one"');
    expect(versions).not.toContain("Version 2");
    expect(earlier).toContain('"small/one"');
  });

  test("explains why a rule in use can't be deleted", async () => {
    const session = await commandSession();
    await session.publish(SMALL);
    await session.save(customModel);
    await session.play(pick("Routing rules"), pick("My rule"), pick("Delete"), confirm(true));

    expect(session.screens.join("\n")).toContain(
      "This rule can't be deleted yet. Enabled virtual models use it: auto.",
    );
    expect(savedRules(session)).toStrictEqual(["my-rule"]);
    expect(session.modelsChanged).not.toHaveBeenCalled();
  });

  test("deletes an unused custom rule only after confirmation", async () => {
    const session = await commandSession();
    await session.publish(SMALL);
    const open = [pick("Routing rules"), pick("My rule"), pick("Delete")];
    await session.play(...open, confirm(false));

    expect(savedRules(session)).toStrictEqual(["my-rule"]);

    await session.play(...open, confirm(true));

    expect(savedRules(session)).toStrictEqual([]);
    expect(session.notices).toStrictEqual(["Deleted My rule."]);
  });
});

describe("drawing", () => {
  test("scrolls long source to its last line", async () => {
    const session = await commandSession({ rows: 20 });
    const lines = Array.from({ length: 40 }, (_, index) => `const line${index} = ${index};`);
    await session.publish([SMALL, ...lines].join("\n"));
    await session.play(
      pick("Routing rules"),
      pick("My rule"),
      pick("View source"),
      press(DOWN, ...Array.from({ length: 10 }, () => PAGE_DOWN)),
    );
    const views = session.screens.filter((screen) => screen.includes("Arrow keys to scroll"));

    expect(views[0]).toContain("Lines 1–10 of 42");
    expect(views[1]).toContain("Lines 2–11 of 42");
    expect(views.at(-1)).toContain("const line39 = 39;");
    expect(views.at(-1)).toContain("Lines 33–42 of 42");
  });

  test("fits a narrow terminal and strips control characters from rule text", async () => {
    const session = await commandSession({ width: 40, rows: 24 });
    const hostile = "\u001B]0;title\u0007\u001B[2J";
    const rule = draft(`${SMALL}// ${hostile}${"long ".repeat(40)}`, ALL_KINDS);
    const published = await session.store.publishRule({
      ...rule,
      name: `Bad${hostile}`,
      description: hostile + "words ".repeat(30),
    });
    assert(Result.isSuccess(published));
    await session.play(pick("Routing rules"), pick("Bad"), pick("View source"));
    const lines = session.rawScreens.flat();

    expect(Math.max(...lines.map((line) => visibleWidth(line)))).toBeLessThanOrEqual(40);
    expect(lines.join("\n")).not.toContain("\u001B]0;");
    expect(lines.join("\n")).not.toContain("\u001B[2J");
  });
});

describe("other modes", () => {
  test("works through plain dialogs in RPC mode", async () => {
    const session = await commandSession({ mode: "rpc" });
    await session.publish(SMALL);
    await session.play(
      pick("New virtual model"),
      pick("ID"),
      write("quick"),
      pick("Routing rule"),
      pick("Static"),
      pick("Model"),
      pick("small/one"),
      pick("Save"),
      pick("Routing rules"),
      pick("My rule"),
      pick("View source"),
    );

    expect(savedModels(session)).toMatchObject([{ ...staticModel, id: "quick" }]);
    expect(session.notices.at(-1)).toContain(SMALL);
  });

  test.each(["print", "json"] as const)("prints a summary in %s mode", async (mode) => {
    const session = await commandSession({ mode });
    await session.publish(SMALL);
    await session.save(customModel);
    const before = readFileSync(session.path, "utf8");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await session.play();
    const printed = stderr.mock.calls.map(([text]) => String(text)).join("");
    stderr.mockRestore();

    expect(printed).toBe(
      [
        "Virtual models:",
        "  auto: My rule (my-rule) · Enabled · Available",
        "Routing rules:",
        "  Static: Not used",
        "  Decision: Not used",
        "  My rule (my-rule): Used by auto",
        "Run /router in interactive Pi to change them.",
        "",
      ].join("\n"),
    );
    expect(session.screens).toStrictEqual([]);
    expect(readFileSync(session.path, "utf8")).toBe(before);
  });
});

describe("the /router rewrite rules page", () => {
  test("shows a rule's source, users, priority and earlier versions", async () => {
    const session = await commandSession();
    const draftRule = {
      rule_id: "redact",
      name: "Redact",
      description: "Redacts text.",
      source: "old source",
      priority: 10,
    };
    assert(Result.isSuccess(await session.store.publishRewrite(draftRule)));
    assert(
      Result.isSuccess(await session.store.publishRewrite({ ...draftRule, source: "new source" })),
    );
    assert(
      Result.isSuccess(
        await session.store.createModel({
          ...staticModel,
          rewrite_rules: [{ kind: "custom", rule_id: draftRule.rule_id }],
        }),
      ),
    );
    await session.play(
      pick("Rewrite rules"),
      pick("Redact"),
      pick("View source"),
      back,
      pick("Earlier versions"),
      pick("Version 1"),
      back,
      back,
      pick("Change priority"),
      write("-5"),
    );

    expect(session.screens.join("\n")).toContain(`Used by: ${staticModel.id}`);
    expect(session.screens.join("\n")).toContain("Priority -5");
    expect(session.screens.join("\n")).toContain("Priority 10");
    expect(session.screens.join("\n")).toContain("new source");
    expect(session.screens.join("\n")).toContain("old source");
    expect(session.store.readRewrite(draftRule.rule_id)).toMatchObject({
      success: { priority: -5, version: 2 },
    });
  });

  test("shows the last rewrite effect recorded on the session branch", async () => {
    const router = await commandSession();
    const { sessionManager } = router.session;
    sessionManager.appendMessage(user("original"));
    sessionManager.appendMessage({
      ...failedMessage("failed"),
      diagnostics: [
        {
          type: "pi_messages_rewrite",
          timestamp: 0,
          details: { tokenCountChange: -12, messageCountChange: 1 },
        },
      ],
    });
    sessionManager.appendMessage(failedMessage("unrelated"));
    await router.play();

    expect(router.screens.join("\n")).toContain(
      "Last rewrite in this session: -12 estimated input tokens, 1 messages (change).",
    );
  });

  test("a rewrite selected through /router works on the first request", async () => {
    const { play, session, registry, streamUpstream } = await commandSession({
      extensionFactories: [routerExtension],
    });
    expect(registry.getProvider(REWRITE_PROVIDER)).toBeUndefined();
    await play(
      ...CREATE_STATIC,
      pick("Rewrite rules"),
      pick("Add a rule"),
      find("Compact large grep results"),
      pick("Done"),
      pick("Save"),
    );
    expect(registry.getProvider(REWRITE_PROVIDER)).toBeDefined();
    const virtual = registry.find("router", "quick");
    assert(virtual !== undefined);
    await session.setModel(virtual);
    await session.prompt("First request");
    expect(streamUpstream).toHaveBeenCalledTimes(1);
    expect(session.messages.at(-1)).toMatchObject({
      stopReason: "stop",
      provider: "small",
      model: "one",
      diagnostics: [{ type: "pi_messages_rewrite" }],
    });
  });

  test("saves a rewrite selection from the model form", async () => {
    const session = await commandSession();
    await session.play(
      ...CREATE_STATIC,
      pick("Rewrite rules"),
      pick("Add a rule"),
      find("Compact large grep results"),
      pick("Done"),
      pick("Save"),
    );

    expect(savedModels(session)).toMatchObject([
      { id: "quick", rewrite_rules: [{ kind: "builtin", rule_id: "compact_grep" }] },
    ]);
  });
});
