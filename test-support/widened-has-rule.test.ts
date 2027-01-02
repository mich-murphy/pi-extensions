import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import plugin from "../config/oxlint/widened-has.ts";

RuleTester.describe = (text, fn) => {
  void describe(text, fn);
};

RuleTester.it = (text, fn) => {
  void it(text, fn);
};

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
const widened = {
  message:
    /^Widening a Set of literal values.*call isOneOf\(values, value\) from packages\/shared\/is-one-of\.ts/u,
};

const invalid = [
  'import { retiredOps } from "./schema.js"; const routed = new Set(["send", ...retiredOps] as const); export const known = (value: string) => (routed as ReadonlySet<string>).has(value);',

  'const ACTIONS: ReadonlySet<string> = new Set(["status", "usage"]);\nexport const known = (value: string) => ACTIONS.has(value);',
  "const CODES: Set<number> = new Set([1, -2]);\nexport const known = (value: number) => CODES.has(value);",
  'const RETIRED: ReadonlySet<string | undefined> = new Set(["verdict", "owner"]);\nexport const known = (value: string | undefined) => RETIRED.has(value);',
  'const ACTIONS = new Set<string>(["status", "usage"]);\nexport const known = (value: string) => ACTIONS.has(value);',
  "const CODES = new Set<number>([1, 2]);\nexport const known = (value: number) => CODES.has(value);",
  'export const known = (value: string) => new Set<string>(["status"]).has(value);',
  'const ACTIONS = ["status", "usage"] as const;\nconst lookup = new Set(ACTIONS);\nexport const known = (value: string) => (lookup as ReadonlySet<string>).has(value);',
  'const lookup = new Set(["status", "usage"] as const);\nexport const known = (value: string) => (lookup as Set<string>).has(value);',
  "const lookup = new Set([1, 2] as const);\nexport const known = (value: number) => (<ReadonlySet<number>>lookup).has(value);",
  'const lookup = new Set(["status", "usage"] as const);\nconst copy: ReadonlySet<string> = lookup;\nexport const known = (value: string) => copy.has(value);',
  'const lookup = new Set(["status", "usage"] as const);\nconst copy = new Set<string>(lookup);\nexport const known = (value: string) => copy.has(value);',
  'const ACTIONS = ["status"] as const;\nconst lookup = new Set(ACTIONS) as ReadonlySet<string>;\nconst alias = lookup;\nexport const known = (value: string) => alias.has(value);',
  'const FIRST = "first";\nconst SECOND = "second";\nconst lookup: ReadonlySet<string> = new Set([FIRST, SECOND]);\nexport const known = (value: string) => lookup.has(value);',
  'import { FIRST, SECOND } from "./constants";\nconst lookup: ReadonlySet<string> = new Set([FIRST, SECOND]);\nexport const known = (value: string) => lookup.has(value);',
  'const GROUPS = { a: ["one"], b: ["two", "three"] } as const;\nconst lookup: ReadonlySet<string> = new Set(Object.values(GROUPS).flat());\nexport const known = (value: string) => lookup.has(value);',
  "const GROUPS = { one: 1, two: 2 };\nconst lookup: ReadonlySet<string> = new Set(Object.keys(GROUPS));\nexport const known = (value: string) => lookup.has(value);",
  'type Names = ReadonlySet<string>;\nconst lookup: Names = new Set(["one", "two"]);\nexport const known = (value: string) => lookup["has"](value);',
  'const routed = new Set(["send", "receive"]);\nconst roles: Record<"a" | "b", ReadonlySet<string>> = { a: routed, b: new Set(["read", ...routed]) };\nexport const known = (role: "a" | "b", value: string) => roles[role].has(value);',
  'const lookup: ReadonlySet<string> = new Set(["one", "two"]);\nexport function known(a: string, b: string) { return lookup.has(a) || lookup.has(b); }',
];

tester.run("no-widened-has", plugin.rules["no-widened-has"], {
  valid: [
    'import { isOneOf } from "../packages/shared/is-one-of.ts";\nconst ACTIONS = new Set(["status", "usage"] as const);\nexport const known = (value: string) => isOneOf(ACTIONS, value);',
    'const ACTIONS: ReadonlySet<"status" | "usage"> = new Set(["status", "usage"]);\nexport const known = (value: "status" | "usage") => ACTIONS.has(value);',
    "const names = new Set<string>();\nexport const known = (value: string) => { names.add(value); return names.has(value); };",
    "export function known(values: ReadonlyArray<string>, value: string) { const names: ReadonlySet<string> = new Set(values); return names.has(value); }",
    "export function known(settings: { names: ReadonlyArray<string> }, value: string) { const names: ReadonlySet<string> = new Set(settings.names); return names.has(value); }",
    'export function known(name: string, value: string) { const names: ReadonlySet<string> = new Set(["all", name]); return names.has(value); }',
    'const names = new Set<string>(["root"]);\nexport function known(value: string) { names.add(value.toLowerCase()); return names.has(value); }',
    "const CODES: ReadonlySet<number> = new Set([1, 2]);\nexport const count = CODES.size;",
    'const ACTIONS: ReadonlySet<string> = new Set(["one"]);\nexport function known(ACTIONS: ReadonlySet<string>, value: string) { return ACTIONS.has(value); }',
    "const lookup = new Map<string, string>();\nexport const known = (value: string) => lookup.has(value);",
    'const lookup = new Set(["one", "two"] as const);\nexport const known = (value: "one" | "two") => (lookup as ReadonlySet<"one" | "two">).has(value);',
    'const imported = new Map<string, string>();\nexport const names = (value: string) => [...new Set(["a", "b", value])].length > 0 && imported.has(value);',
  ],
  invalid: invalid.map((code) => ({ code, errors: [widened] })),
});
