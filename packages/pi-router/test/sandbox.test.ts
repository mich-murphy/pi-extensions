import { execFileSync } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from "vitest";
import { applyBuiltinRewriteRules } from "../builtin-rewrite-rules.ts";
import type { RuleCall, RuleInput } from "../contract";
import { runRewriteRule } from "../rewrite.ts";
import { runRule } from "../sandbox";
import { bashExchange } from "./router-fixture.ts";

const input: RuleInput = {
  version: 1,
  profile: {
    id: "auto",
    routing: { componentId: "rule", config: { model: "example/strong" } },
    contextRewritingComponents: [],
  },
  request: {
    model: "auto",
    estimatedInputTokens: 10,
    messageCount: 1,
    hasImages: false,
    hasTools: false,
    toolNames: [],
    reasoningRequested: false,
    hasSessionId: true,
    lastUserText: "naïve 🦊",
    context: { messages: [{ role: "user", content: "naïve 🦊" }] },
  },
  candidates: [],
  defaultCandidateId: "candidate-1",
};

const route: RuleCall = { method: "route", input };

const afterClassify: RuleCall = {
  method: "afterClassify",
  input,
  classification: { ok: false, model: "jev", code: "unavailable", message: "No answer" },
};

const anyNumber: unknown = expect.any(Number);
const requiresRewrite: unknown = expect.stringContaining("rewrite method");

const realExecPath = process.execPath;

const temporaryDirectories: Array<string> = [];

function ruleReturning(body: string): string {
  return `export default { route(input) { ${body} } };`;
}

function livingChildren(): Array<string> {
  return execFileSync("ps", ["-A", "-o", "ppid=,stat=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.trim().startsWith(`${process.pid} `) && line.includes("rule-child"));
}

function expectNoLivingChildren(): void {
  expect(livingChildren()).toStrictEqual([]);
}

function startSandboxWith(executable: string): void {
  process.execPath = executable;
}

function fakeRuntime(script: string): string {
  const directory = mkdtempSync(join(tmpdir(), "pi-router-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "runtime");
  writeFileSync(path, script);
  chmodSync(path, 0o755);

  return path;
}

function slowRuntime(): string {
  return fakeRuntime(`#!${realExecPath}
const replies = [{ step: "started" }, { step: "ready" }, { step: "loaded", loadMs: 1 }];
process.on("message", () => {
  if (replies.length > 0) process.send(replies.shift());
  else setTimeout(() => process.send({ step: "returned", json: "1", runMs: 1 }), 700);
});
process.send(replies.shift());`);
}

function countStartedChildren(): { readonly count: () => number } {
  let started = 0;
  const count = (): void => {
    started += 1;
  };
  subscribe("child_process", count);
  onTestFinished(() => {
    unsubscribe("child_process", count);
  });

  return { count: () => started };
}

describe("runRule", () => {
  afterEach(() => {
    process.execPath = realExecPath;
    vi.unstubAllEnvs();

    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true });
    }

    expectNoLivingChildren();
  });

  test("the child check sees a sandbox while it runs", async () => {
    const running = runRule(ruleReturning("return 1"), route);

    expect(livingChildren()).toHaveLength(1);

    await running;
  });

  test.each([
    { kind: "sync", source: "export default { route(input) { return input } }" },
    { kind: "async", source: "export default { async route(input) { return await input } }" },
    {
      kind: "top-level await",
      source: "const x = await 1; export default { route: (input) => input }",
    },
  ])("gives a $kind rule its exact input and returns its result", async ({ source }) => {
    await expect(runRule(source, route)).resolves.toStrictEqual({
      ok: true,
      value: input,
      loadMs: anyNumber,
      runMs: anyNumber,
    });
  });

  test("calls afterClassify on the rule object with the input and classification", async () => {
    const source = `export default {
      name: "mine",
      route() {},
      async afterClassify(input, classification) {
        return [this.name, input.defaultCandidateId, classification.code];
      },
    }`;

    await expect(runRule(source, afterClassify)).resolves.toMatchObject({
      ok: true,
      value: ["mine", "candidate-1", "unavailable"],
    });
  });

  test("resolves only after the child has exited", async () => {
    const children: Array<unknown> = [];
    const remember = (message: unknown): void => {
      children.push(message);
    };
    subscribe("child_process", remember);

    try {
      await runRule(ruleReturning("return 1"), route);

      expect(children).toMatchObject([{ process: { signalCode: "SIGKILL" } }]);
    } finally {
      unsubscribe("child_process", remember);
    }
  });

  test("starts every call with fresh top-level variables", async () => {
    const source = "let calls = 0; export default { route() { return ++calls } }";

    await expect(runRule(source, route)).resolves.toMatchObject({ value: 1 });
    await expect(runRule(source, route)).resolves.toMatchObject({ value: 1 });
  });

  test.each([
    { problem: "a syntax error", source: "export default {", message: /SyntaxError/u },
    { problem: "a top-level throw", source: "throw new Error('no')", message: /^no$/u },
    { problem: "no default export", source: "export const a = 1", message: /default-export/u },
    { problem: "no route method", source: "export default {}", message: /no route method/u },
    { problem: "a static import", source: "import 'node:fs'", message: /could not load/u },
    { problem: "a top-level loop", source: "for (;;) {}", message: /more than 50 ms of CPU/u },
    {
      problem: "top-level await that never settles",
      source: "await new Promise(() => {})",
      message: /never settles/u,
    },
  ])("reports $problem in the load phase", async ({ source, message }) => {
    const expectedMessage: unknown = expect.stringMatching(message);

    await expect(runRule(source, route)).resolves.toStrictEqual({
      ok: false,
      phase: "load",
      message: expectedMessage,
    });
  });

  test("requires afterClassify only when it is called", async () => {
    const source = ruleReturning("return 1");

    await expect(runRule(source, route)).resolves.toMatchObject({ ok: true });
    await expect(runRule(source, afterClassify)).resolves.toMatchObject({
      phase: "load",
      message: "The rule's default export has no afterClassify method.",
    });
  });

  test.each([
    { problem: "a throw", body: "throw new Error('no')", message: /^no$/u },
    { problem: "a rejection", body: "return Promise.reject(new Error('no'))", message: /^no$/u },
    {
      problem: "a thrown value that throws when shown",
      body: "throw { toString() { throw 1 } }",
      message: /./u,
    },
    { problem: "undefined", body: "", message: /isn't JSON/u },
    { problem: "a function", body: "return () => 1", message: /isn't JSON/u },
    { problem: "a BigInt", body: "return 1n", message: /BigInt/iu },
    {
      problem: "a circular result",
      body: "const a = {}; a.a = a; return a",
      message: /circular/iu,
    },
    { problem: "a plain loop", body: "for (;;) {}", message: /more than 50 ms of CPU/u },
    {
      problem: "a loop that catches its interruption",
      body: "for (;;) { try { for (;;) {} } catch {} }",
      message: /more than 50 ms of CPU/u,
    },
    {
      problem: "a microtask loop",
      body: "const f = () => Promise.resolve().then(f); return f()",
      message: /more than 50 ms of CPU/u,
    },
    {
      problem: "a loop while showing its error",
      body: "throw { toString() { for (;;) {} } }",
      message: /more than 50 ms of CPU/u,
    },
    {
      problem: "a promise that never settles",
      body: "return new Promise(() => {})",
      message: /never settles/u,
    },
    {
      problem: "repeated sorting",
      body: "const a = Array.from({ length: 3e5 }, (_, i) => (i * 7919) % 1e6); for (;;) a.sort()",
      message: /more than 50 ms of CPU|longer than 1000 ms/u,
    },
    {
      problem: "one indexOf that can't be interrupted",
      body: "return 'a'.repeat(5e6).indexOf('a'.repeat(2e6) + 'b')",
      message: /longer than 1000 ms/u,
    },
    {
      problem: "source nested too deeply",
      body: "return eval('['.repeat(1e5) + ']'.repeat(1e5))",
      message: /call stack/u,
    },
    {
      problem: "runaway recursion",
      body: "const f = () => f() + 1; return f()",
      message: /call stack/u,
    },
    { problem: "a huge string", body: "return 'a'.repeat(2 ** 29)", message: /out of memory/u },
    {
      problem: "a huge reply",
      body: "return 'a'.repeat(300_000)",
      message: /longer than 262144 characters/u,
    },
  ])("reports $problem in the execute phase", async ({ body, message }) => {
    const expectedMessage: unknown = expect.stringMatching(message);

    await expect(runRule(ruleReturning(body), route)).resolves.toStrictEqual({
      ok: false,
      phase: "execute",
      message: expectedMessage,
    });
  });

  test.each([
    ["parsing", "JSON.parse('['.repeat(1e5) + ']'.repeat(1e5))"],
    ["recursion", "(function f() { return f() + 1; })()"],
  ])("lets a rule catch too much %s and carry on", async (_name, expression) => {
    const source = ruleReturning(
      `try { ${expression} } catch (error) { return [error.name, 1 + 1] }`,
    );

    await expect(runRule(source, route)).resolves.toMatchObject({
      ok: true,
      value: ["RangeError", 2],
    });
  });

  test("runs at most four children, without charging the wait to the time limit", async () => {
    startSandboxWith(slowRuntime());
    const started = countStartedChildren();
    const runs = Array.from({ length: 9 }, async () => runRule("", route));

    expect(started.count()).toBe(4);
    await expect(Promise.all(runs)).resolves.toMatchObject(
      Array.from({ length: 9 }, () => ({ ok: true, value: 1 })),
    );
    expect(started.count()).toBe(9);
  }, 15_000);

  test("cancels a waiting rule at once, without starting it or losing its place", async () => {
    startSandboxWith(slowRuntime());
    const started = countStartedChildren();
    const running = Promise.all(Array.from({ length: 4 }, async () => runRule("", route)));
    const controller = new AbortController();
    const waiting = runRule("", route, controller.signal);
    const next = runRule("", route);
    controller.abort();
    const first = await Promise.race([waiting, running]);

    expect(first).toStrictEqual({
      ok: false,
      phase: "aborted",
      message: "The request was cancelled.",
    });
    await expect(running).resolves.toHaveLength(4);
    await expect(next).resolves.toMatchObject({ ok: true });
    expect(started.count()).toBe(5);
  }, 15_000);

  test("lets a rule use most of its CPU allowance", async () => {
    const source = ruleReturning(
      "const end = Date.now() + 40; while (Date.now() < end) {} return 1",
    );

    await expect(runRule(source, route)).resolves.toMatchObject({ ok: true, value: 1 });
  });

  test("shares one CPU allowance between loading and running", async () => {
    let rounds = 200_000;
    const work = () => `for (let i = 0; i < ${rounds}; i += 1) {}`;

    await vi.waitFor(
      async () => {
        rounds = Math.ceil(rounds * 1.3);

        await expect(
          runRule(`${work()} ${ruleReturning(`${work()} return 1`)}`, route),
        ).resolves.toMatchObject({
          phase: "execute",
          message: "The rule used more than 50 ms of CPU time.",
        });
      },
      { timeout: 15_000, interval: 1 },
    );

    await expect(runRule(ruleReturning(`${work()} return 1`), route)).resolves.toMatchObject({
      ok: true,
    });
  }, 20_000);

  test("limits the length of a rule's error message", async () => {
    const run = await runRule(ruleReturning("throw new Error('a'.repeat(1e6))"), route);

    expect(run).toMatchObject({ phase: "execute", message: "a".repeat(1000) });
  });

  test("offers no host globals and no working import", async () => {
    const source = `export default { async route() {
      const names = ["process", "require", "fetch", "setTimeout", "setInterval", "Bun", "std",
        "os", "console", "WebAssembly", "XMLHttpRequest", "module"];
      const load = async (name) => import(name).then(() => name, () => "refused");
      return {
        found: names.filter((name) => name in globalThis),
        imports: await Promise.all(["node:fs", "fs", "bun", "./contract.ts"].map(load)),
      };
    } }`;

    await expect(runRule(source, route)).resolves.toMatchObject({
      ok: true,
      value: { found: [], imports: ["refused", "refused", "refused", "refused"] },
    });
  });

  test("treats a result shaped like a sandbox reply as an ordinary result", async () => {
    const forged = { step: "failed", message: "forged" };
    const source = ruleReturning(`return ${JSON.stringify(forged)}`);

    await expect(runRule(source, route)).resolves.toMatchObject({ ok: true, value: forged });
  });

  test("still reads the real result after a rule patches the built-ins", async () => {
    const source = `
      JSON.stringify = () => "forged";
      Reflect.apply = () => "forged";
      Promise.prototype.then = () => "forged";
      String.prototype.toString = () => "forged";
      ${ruleReturning("return { candidateId: 'real' }")}`;

    await expect(runRule(source, route)).resolves.toMatchObject({
      ok: true,
      value: { candidateId: "real" },
    });
  });

  test("doesn't start a cancelled request", async () => {
    await expect(
      runRule(ruleReturning("return 1"), route, AbortSignal.abort()),
    ).resolves.toMatchObject({
      phase: "aborted",
    });
  });

  test("stops an uninterruptible rule when the request is cancelled", async () => {
    const controller = new AbortController();
    const source = ruleReturning("return 'a'.repeat(5e6).indexOf('a'.repeat(2e6) + 'b')");
    const running = runRule(source, route, controller.signal);
    setTimeout(() => {
      controller.abort();
    }, 400);

    await expect(running).resolves.toStrictEqual({
      ok: false,
      phase: "aborted",
      message: "The request was cancelled.",
    });
  });

  test("runs many rules at once without leaking listeners", async () => {
    const before = process.listenerCount("exit");
    const runs = Array.from({ length: 12 }, async (_, index) =>
      runRule(ruleReturning(`return ${index}`), route),
    );

    expect(process.listenerCount("exit")).toBe(before + 1);
    await expect(Promise.all(runs)).resolves.toMatchObject(
      Array.from({ length: 12 }, (_, value) => ({ ok: true, value })),
    );
    expect(process.listenerCount("exit")).toBe(before);
  });

  test("reports a missing runtime in the setup phase", async () => {
    startSandboxWith("/missing/pi");
    const shellExitCode: unknown = expect.stringMatching(/stopped early \(exit code 12[67]\)/u);

    await expect(runRule(ruleReturning("return 1"), route)).resolves.toMatchObject({
      phase: "setup",
      message: shellExitCode,
    });
  });

  test("has the kernel stop a spinning rule even if Pi is killed", async () => {
    startSandboxWith(
      fakeRuntime(`#!${realExecPath}
const message = require("node:child_process").execSync("ulimit -t", { encoding: "utf8" }).trim();
process.send({ step: "failed", message });
setInterval(() => {}, 1e3);`),
    );

    await expect(runRule(ruleReturning("return 1"), route)).resolves.toMatchObject({
      message: "6",
    });
  });

  test("reports a runtime that exits at once in the setup phase", async () => {
    startSandboxWith(fakeRuntime("#!/bin/sh\nexit 3\n"));

    await expect(runRule(ruleReturning("return 1"), route)).resolves.toMatchObject({
      phase: "setup",
      message: "The sandbox stopped early (exit code 3).",
    });
  });

  test("includes a short, cleaned part of what the runtime printed before it exited", async () => {
    startSandboxWith(
      fakeRuntime(
        `#!${realExecPath}\nprocess.stderr.write("\\u001B[31mno types\\n" + "x".repeat(1e5), () => process.exit(1));`,
      ),
    );

    await expect(runRule(ruleReturning("return 1"), route)).resolves.toStrictEqual({
      ok: false,
      phase: "setup",
      message: `The sandbox stopped early (exit code 1): [31mno types ${"x".repeat(486)}`,
    });
  });

  test("starts the runtime outside the project and without Pi's environment", async () => {
    vi.stubEnv("PI_ROUTER_TEST_SECRET", "secret");
    startSandboxWith(
      fakeRuntime(`#!${realExecPath}
const message = [process.cwd(), process.env.PI_ROUTER_TEST_SECRET, process.env.HOME].join("|");
process.send({ step: "failed", message });
setInterval(() => {}, 1e3);`),
    );

    await expect(runRule(ruleReturning("return 1"), route)).resolves.toMatchObject({
      message: `${realpathSync(join(import.meta.dirname, ".."))}||`,
    });
  });

  test("reports an unreadable reply", async () => {
    startSandboxWith(
      fakeRuntime(
        `#!${realExecPath}\nprocess.send({ step: "other" }); setInterval(() => {}, 1e3);`,
      ),
    );

    await expect(runRule(ruleReturning("return 1"), route)).resolves.toMatchObject({
      phase: "setup",
      message: "The sandbox sent a reply that can't be read.",
    });
  });

  test("gives up on a runtime that never replies", { timeout: 15_000 }, async () => {
    startSandboxWith(fakeRuntime("#!/bin/sh\nexec /bin/sleep 60\n"));

    await expect(runRule(ruleReturning("return 1"), route)).resolves.toMatchObject({
      phase: "setup",
      message: "The sandbox didn't start within 5000 ms.",
    });
  });
});

const rewrite = {
  method: "rewrite",
  input: {
    request: {
      model: "auto",
      context: {
        systemPrompt: "original",
        messages: [{ role: "user", content: "original", timestamp: 0 }],
      },
      options: {},
    },
  },
} satisfies RuleCall;

describe("rewrite sandbox", () => {
  test.each([
    "rewrite(input) { return { systemPrompt: input.request.context.systemPrompt + ' changed' }; }",
    "async rewrite(input) { return await { systemPrompt: input.request.context.systemPrompt + ' changed' }; }",
  ])("C1: loads and runs %s", async (method) => {
    await expect(runRule(`export default { ${method} };`, rewrite)).resolves.toMatchObject({
      ok: true,
      value: { systemPrompt: "original changed" },
    });
  });

  test("C1: a route-only export fails to load as a rewrite rule", async () => {
    await expect(runRule(ruleReturning("return 1"), rewrite)).resolves.toMatchObject({
      ok: false,
      phase: "load",
      message: requiresRewrite,
    });
  });

  test.each(["null", "undefined"])(
    "C9: returning %s keeps mutations to messages and prompt",
    async (value) => {
      const source = `export default { rewrite(input) {
      input.request.context.messages[0].content = 'mutated';
      input.request.context.systemPrompt = 'changed';
      return ${value};
    } };`;
      await expect(runRule(source, rewrite)).resolves.toMatchObject({
        ok: true,
        value: {
          systemPrompt: "changed",
          messages: [{ role: "user", content: "mutated", timestamp: 0 }],
        },
      });
    },
  );

  test("C10: a prompt-only return discards directly mutated messages", async () => {
    const source = `export default { rewrite(input) {
      input.request.context.messages[0].content = 'mutated';
      return { systemPrompt: 'changed' };
    } };`;
    const { context } = Result.getOrThrow(
      await runRewriteRule({ rule: { kind: "inline", source }, input: rewrite.input, runRule }),
    );
    expect(context).toStrictEqual({
      systemPrompt: "changed",
      messages: rewrite.input.request.context.messages,
    });
  });

  test.each([
    { body: "while (true) {}", expected: "CPU time" },
    { body: "return new Promise(() => {});", expected: "never settles" },
    { body: "return fetch('https://example.invalid');", expected: "fetch" },
    {
      body: "return { messages: Object.assign([], { toJSON() { const end = Date.now() + 2000; while (Date.now() < end) {} return []; } }) };",
      expected: "longer than 1000 ms",
    },
  ])("C15: rejects $body without leaving a child process", async ({ body, expected }) => {
    const message: unknown = expect.stringContaining(expected);
    await expect(
      runRule(`export default { rewrite() { ${body} } };`, rewrite),
    ).resolves.toMatchObject({
      ok: false,
      phase: "execute",
      message,
    });
    expectNoLivingChildren();
  });

  test("C15: parses a 10 MB input outside the rule CPU budget", async () => {
    const payload = `a"\\`.repeat(17);
    const messages = Array.from({ length: 64_000 }, (_, index) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text: payload }],
      timestamp: index,
    }));
    const huge = {
      ...rewrite,
      input: { request: { ...rewrite.input.request, context: { messages } } },
    } satisfies RuleCall;
    const source = `export default { rewrite(input) { return { systemPrompt: String(input.request.context.messages.length) }; } };`;
    await expect(runRule(source, huge)).resolves.toMatchObject({
      ok: true,
      value: { systemPrompt: "64000" },
    });
  });

  test("C15: converts an almost 10 MB returned conversation outside the rule CPU budget", async () => {
    const huge = {
      ...rewrite,
      input: {
        request: {
          ...rewrite.input.request,
          context: { messages: [{ role: "user", content: "x".repeat(9_999_999), timestamp: 0 }] },
        },
      },
    } satisfies RuleCall;
    const source = `export default { rewrite(input) { return input.request.context.messages; } };`;
    const outcome = await runRule(source, huge);
    expect(outcome).toMatchObject({
      ok: true,
      value: { messages: huge.input.request.context.messages },
    });
  });

  test("C16: module state never carries over to the next rule call", async () => {
    const source =
      "let count = 0; export default { rewrite() { return { systemPrompt: String(++count) }; } };";
    await expect(runRule(source, rewrite)).resolves.toMatchObject({
      ok: true,
      value: { systemPrompt: "1" },
    });
    await expect(runRule(source, rewrite)).resolves.toMatchObject({
      ok: true,
      value: { systemPrompt: "1" },
    });
  });

  test("C17/C18: imports all helpers and applies the built-in rules through the documented module", async () => {
    const { assistant, result } = bashExchange(
      "git status",
      "On branch main\nUntracked files:\n\tfile",
    );
    const ruleInput = {
      request: { ...rewrite.input.request, context: { messages: [assistant, result] } },
    };
    const source = `import { stripAnsi, truncateText, analyzeBashInvocation, rewriteBashToolResults, rewriteBashResultText } from '#radius/rewriter-helpers';
      import { applyBuiltinRewriteRules } from '#radius/rewrite-rules/v1';
      export default { rewrite(input) {
        const command = 'git status';
        const change = () => truncateText(stripAnsi('\u001b[31mon demand\u001b[0m'), 3);
        const direct = rewriteBashResultText(input.request.context.messages[1], command, change);
        const paired = rewriteBashToolResults(input, change).messages[1];
        return {
          ...applyBuiltinRewriteRules(input, { enabled: ['compact_git_diff', 'compact_git_status'] }),
          systemPrompt: JSON.stringify([analyzeBashInvocation(command), direct.content[0].text, paired.content[0].text]),
        };
      } };`;
    const { context } = Result.getOrThrow(
      await runRewriteRule({ rule: { kind: "inline", source }, input: ruleInput, runRule }),
    );
    expect(context.messages).toStrictEqual(
      applyBuiltinRewriteRules(ruleInput, { enabled: ["compact_git_diff", "compact_git_status"] })
        .messages,
    );
    assert(context.systemPrompt !== undefined);
    expect(JSON.parse(context.systemPrompt)).toStrictEqual([
      { pipelines: [[["git", "status"]]], noProcess: false },
      "on…",
      "on…",
    ]);
  });

  test("C17: imports outside the two documented modules fail to load", async () => {
    const source = `import 'node:fs'; export default { rewrite() { return { systemPrompt: 'new' }; } };`;
    await expect(runRule(source, rewrite)).resolves.toMatchObject({ ok: false, phase: "load" });
  });
});
