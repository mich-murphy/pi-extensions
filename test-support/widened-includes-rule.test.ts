import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import plugin from "../config/oxlint/widened-includes.ts";

RuleTester.describe = (text, fn) => {
  void describe(text, fn);
};

RuleTester.it = (text, fn) => {
  void it(text, fn);
};

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const widened = {
  message: /^Widening an array to string\[\] or ReadonlyArray<string>/u,
};

tester.run("no-widened-includes", plugin.rules["no-widened-includes"], {
  valid: [
    'const ACTIONS = ["status", "usage"] as const;\nfunction isAction(value: string) {\n  return ACTIONS.some((action) => action === value);\n}',
    'import { isOneOf } from "../shared/is-one-of.ts";\nconst ACTIONS = ["status", "usage"] as const;\nexport const ok = (value: string) => isOneOf(ACTIONS, value);',
    'const names: Array<string> = [];\nnames.push("a");\nexport const has = (value: string) => names.includes(value);',
    'const names: ReadonlyArray<string> = ["a", "b"];\nexport const has = (value: string) => names.includes(value);',
    "const names: ReadonlyArray<string> = load();\nexport const has = (value: string) => names.includes(value);\ndeclare function load(): ReadonlyArray<string>;",
    'const ACTIONS = ["status", "usage"] as const;\nexport const has = (value: "status") => ACTIONS.includes(value);',
    "const areas: ReadonlyArray<string> = FIXED;\nexport const list = areas.map((area) => area.trim());\ndeclare const FIXED: ReadonlyArray<string>;",
  ],
  invalid: [
    {
      code: 'const CLAUDE_ACTIONS = ["status", "usage"] as const;\nfunction isClaudeAction(value: string) {\n  const actions: ReadonlyArray<string> = CLAUDE_ACTIONS;\n  return actions.includes(value);\n}',
      errors: [widened],
    },
    {
      code: 'const LAYERS = ["lint", "test"] as const;\nfunction isLayer(value: string | undefined) {\n  const layers: ReadonlyArray<string | undefined> = LAYERS;\n  return layers.includes(value);\n}',
      errors: [widened],
    },
    {
      code: "const winners = [1, 2] as const;\nexport const rest = (i: number) => {\n  const managed: ReadonlyArray<number> = winners;\n  return !managed.includes(i);\n};",
      errors: [widened],
    },
    {
      code: 'const COMMANDS = [{ value: "status" }] as const;\nconst ACTIONS: ReadonlyArray<string> = COMMANDS.map((command) => command.value);\nexport const known = (action: string) => ACTIONS.includes(action);',
      errors: [widened],
    },
    {
      code: 'const ACTIONS = ["status"] as const;\nexport const known = (action: string) => (ACTIONS as ReadonlyArray<string>).includes(action);',
      errors: [widened],
    },
    {
      code: 'const ACTIONS = ["status"] as const;\nexport const known = (action: string) => (ACTIONS as readonly string[]).includes(action);',
      errors: [widened],
    },
    {
      code: 'const ACTIONS = ["status"] as const;\nconst actions = ACTIONS as ReadonlyArray<string>;\nexport const known = (action: string) => actions.includes(action);',
      errors: [widened],
    },
    {
      code: 'const ACTIONS = ["status"] as const;\nfunction outer() {\n  const actions: readonly string[] = ACTIONS;\n  return (action: string) => actions.indexOf(action);\n}\nexport { outer };',
      errors: [widened],
    },
  ],
});
