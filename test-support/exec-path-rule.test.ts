import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import plugin from "../config/oxlint/exec-path.ts";

RuleTester.describe = (text, fn) => {
  void describe(text, fn);
};

RuleTester.it = (text, fn) => {
  void it(text, fn);
};

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });

const execPathError = {
  message:
    "process.execPath is the pi binary itself when pi is compiled with Bun, and it rejects Node flags such as --experimental-strip-types. Use an explicit Node executable instead.",
};

tester.run("no-process-exec-path", plugin.rules["no-process-exec-path"], {
  valid: [
    "const version = process.version;\nconst bun = process.versions.bun;",
    'const runtime = { execPath: "node" };\nconst bin = runtime.execPath;',
    "const { env, pid } = process;\nconst path = env.PATH;\nconst id = pid;",
    'const runtime = { execPath: "node" };\nconst { execPath } = runtime;',
    'import { env } from "node:process";\nconst path = env.PATH;',
  ],
  invalid: [
    {
      filename: "packages/shared/node-runtime.ts",
      code: 'export function nodeEvenWhenPiIsBunCompiled(): string {\n  return process.versions.bun === undefined ? process.execPath : "node";\n}',
      errors: [execPathError],
    },
    {
      filename: "/repo/packages/shared/node-runtime.ts",
      code: 'export function nodeEvenWhenPiIsBunCompiled(): string {\n  return process.versions.bun === undefined ? process.execPath : "node";\n}',
      errors: [execPathError],
    },
    {
      code: "const bin = process.execPath;",
      errors: [execPathError],
    },
    {
      code: 'const bin = process["execPath"];',
      errors: [execPathError],
    },
    {
      code: "const bin = process[`execPath`];",
      errors: [execPathError],
    },
    {
      code: "const bin = process?.execPath;",
      errors: [execPathError],
    },
    {
      code: 'const bin = process?.["execPath"];',
      errors: [execPathError],
    },
    {
      code: 'const bin = (process as typeof process)[("execPath" as const)];',
      errors: [execPathError],
    },
    {
      code: "const bin = process[(`execPath` satisfies string)!];",
      errors: [execPathError],
    },
    {
      code: "const bin = globalThis.process.execPath;",
      errors: [execPathError],
    },
    {
      code: "const bin = globalThis?.process?.execPath;",
      errors: [execPathError],
    },
    {
      code: 'const bin = globalThis["process"]["execPath"];',
      errors: [execPathError],
    },
    {
      code: "const { execPath } = process;",
      errors: [execPathError],
    },
    {
      code: "const { execPath: bin } = process;",
      errors: [execPathError],
    },
    {
      code: 'const { ["execPath"]: bin } = process;',
      errors: [execPathError],
    },
    {
      code: "const { execPath } = globalThis.process;",
      errors: [execPathError],
    },
    {
      code: "const { process: { execPath } } = globalThis;",
      errors: [execPathError],
    },
    {
      code: 'let bin = "";\n({ execPath: bin } = process);',
      errors: [execPathError],
    },
    {
      code: "function spawnWith({ execPath } = process) { return execPath; }",
      errors: [execPathError],
    },
    {
      code: 'import { execPath } from "node:process";\nconst bin = execPath;',
      errors: [execPathError],
    },
    {
      code: 'import proc from "node:process";\nconst bin = proc.execPath;',
      errors: [execPathError],
    },
    {
      filename: "packages/pi-feedback/index.ts",
      code: 'function nodeEvenWhenPiIsBunCompiled(): string {\n  return process.versions.bun === undefined ? process.execPath : "node";\n}',
      errors: [execPathError],
    },
    {
      filename: "packages/shared/node-runtime.ts",
      code: "export function otherHelper(): string {\n  return process.execPath;\n}",
      errors: [execPathError],
    },
    {
      filename: "packages/shared/node-runtime.ts",
      code: "const cached = process.execPath;",
      errors: [execPathError],
    },
    {
      filename: "packages/shared/node-runtime.ts",
      code: "export function nodeEvenWhenPiIsBunCompiled(bin = process.execPath): string {\n  return bin;\n}",
      errors: [execPathError],
    },
  ],
});
