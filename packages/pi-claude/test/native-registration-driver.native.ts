import assert from "node:assert/strict";
import { watch } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import { ClaudeUsageQueries } from "../sdk-usage";
import {
  contextFixture,
  drain,
  modelFixture,
  resultMessage,
  streamEvent,
  textDelta,
} from "./fixtures";
import { withClaudeHost } from "./support/host";
import { writeClaudeStub } from "./support/process.native";
import type { ClaudeStubOptions } from "./support/process.native";
import type { Workspace } from "./support/workspace";

const envKeys = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "PI_NATIVE_MARKER",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "DISABLE_PROMPT_CACHING",
  "PI_CLAUDE_CLI_CACHE",
];

const stubOptions = {
  version: "2.1.200 (Claude Code)",
  envKeys,
  usage: {
    subscription_type: "max",
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 12.5, resets_at: "2030-01-01T00:00:00.000Z" },
      extra_usage: { is_enabled: false },
    },
  },
  generation: [
    { type: "system", subtype: "init", claude_code_version: "2.1.317" },
    { type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true } },
    streamEvent({
      type: "message_start",
      message: { model: "claude-opus-4-6", usage: { input_tokens: 8, output_tokens: 0 } },
    }),
    textDelta("spawn-fixture-ok"),
    resultMessage({
      modelUsage: { "claude-opus-4-6": { contextWindow: 1_000_000, maxOutputTokens: 128_000 } },
    }),
  ],
} satisfies ClaudeStubOptions;

function watchSignal(path: string) {
  const seen = Promise.withResolvers<undefined>();
  const watcher = watch(path, () => {
    seen.resolve(undefined);
  });
  watcher.once("error", seen.reject);
  return {
    seen: seen.promise,
    close: () => {
      watcher.close();
    },
  };
}

async function waitForQuit(
  waitingPath: string,
  releasePath: string,
  startUsage: () => Promise<void>,
  quit: () => Promise<void>,
) {
  const waiting = watchSignal(waitingPath);
  const report = startUsage();
  try {
    await Promise.race([
      waiting.seen,
      report.then(() => assert.fail("usage returned before the stand-in held its request")),
    ]);
  } finally {
    waiting.close();
    try {
      await quit();
    } finally {
      await appendFile(releasePath, "release\n");
      await report;
    }
  }
}

async function stageStub(ws: Workspace, options: ClaudeStubOptions) {
  const { executable } = await writeClaudeStub(ws, options);
  const script = await readFile(executable, "utf8");
  const launch = "record({ argv, env:";
  assert(script.includes(launch));
  await writeFile(executable, script.replace(launch, "record({ pid: process.pid, argv, env:"));
  return executable;
}

function registeredTurn(host: Parameters<Parameters<typeof withClaudeHost>[1]>[0]) {
  const command = host.commands.get("claude");
  const provider = host.providers.get("claude");
  assert(command);
  assert(provider);
  const { models, streamSimple } = provider;
  assert(streamSimple);
  const turn = async (id = "claude-opus-5-6") => {
    assert.equal(
      models?.some((model) => model.id === id),
      true,
    );
    host.fire("agent_start", { type: "agent_start" });
    host.fire("turn_start", { type: "turn_start" });
    const events = await drain(
      streamSimple(
        modelFixture({ id }),
        contextFixture({
          systemPrompt: "private-registered-preamble",
          messages: [{ role: "user", content: "private-registered-prompt" }],
        }),
        { cacheRetention: "long" },
      ),
    );
    host.fire("turn_end", { type: "turn_end" });
    const observed: Array<object> = [];
    for (const event of events) {
      if (event.type === "done") {
        observed.push({ type: "done", reason: event.reason, content: event.message.content });
      } else if (event.type === "error") {
        const sourceEntry = {
          type: "message" as const,
          id: "fixture",
          parentId: null,
          timestamp: "",
          message: event.error,
        };
        host.fire(
          "agent_before_settle",
          {
            type: "agent_before_settle",
            entries: [],
            continue: false,
            outcome: "error",
            context: {
              contextEntries: [{ sourceEntry, messages: [event.error] }],
              contextMessages: [event.error],
              llmMessages: [event.error],
              pendingMessages: [],
              canContinue: false,
            },
          },
          { mode: "json" },
        );
        observed.push({
          type: "error",
          reason: event.reason,
          error: event.error.errorMessage,
          content: event.error.content,
        });
      } else if (event.type === "toolcall_end") {
        observed.push({ type: "toolcall_end", content: [event.toolCall] });
      }
    }
    host.fire("agent_settled", { type: "agent_settled", aborted: false });
    return observed;
  };
  return { command, turn };
}

async function checkUsageQueryClose(root: string) {
  const controller = new AbortController();
  try {
    const query = await Effect.runPromise(
      Effect.gen(function* () {
        const queries = yield* ClaudeUsageQueries;
        return yield* queries.start(controller);
      }).pipe(Effect.provide(ClaudeUsageQueries.layer)),
    );
    assert.deepEqual(await query.readUsage(), stubOptions.usage);
    const log = await readFile(join(root, "claude-fixture.jsonl"), "utf8");
    const [launch] = log.split("\n");
    assert(launch !== undefined);
    const { pid } = z.object({ pid: z.int().positive() }).parse(JSON.parse(launch));
    assert.doesNotThrow(() => process.kill(pid, 0));
    await query.close();
    assert.throws(
      () => process.kill(pid, 0),
      { code: "ESRCH" },
      "usage process still running after the query closed",
    );
  } finally {
    controller.abort();
  }
}

async function holdVersionProbe(executable: string, marker: string) {
  const script = await readFile(executable, "utf8");
  const version = String.raw`    process.stdout.write(version + "\n");`;
  assert(script.includes(version));
  await writeFile(
    executable,
    script.replace(
      version,
      `
    process.stdout.write("private-version-stdout\\n");
    process.stderr.write("private-version-stderr\\n");
    appendFileSync(${JSON.stringify(marker)}, "waiting\\n");
    await new Promise((resolve) => setTimeout(resolve, 4500));
  `,
    ),
  );
}

async function duringVersionProbe<T>(
  waitingPath: string,
  runStatus: () => Promise<void>,
  run: () => Promise<T>,
) {
  const waiting = watchSignal(waitingPath);
  const start = performance.now();
  const status = runStatus().then(() => performance.now() - start);
  try {
    await Promise.race([
      waiting.seen,
      status.then(() => assert.fail("status finished before the stand-in held its version probe")),
    ]);
    const result = await Promise.race([
      run(),
      status.then(() => assert.fail("turn did not finish while the version probe was held")),
    ]);
    return { result, probeMs: await status };
  } finally {
    waiting.close();
    await status;
  }
}

async function registrationJourney(ws: Workspace) {
  assert.equal(process.env.PI_CLAUDE_PATH, join(ws.root, "claude-fixture"));
  const executable = await stageStub(ws, stubOptions);
  return withClaudeHost(ws, async (host) => {
    const { command, turn } = registeredTurn(host);
    await checkUsageQueryClose(ws.root);
    await command.handler("usage", host.ctx);
    const usage = host.notices.splice(0);
    const blocked = await turn();
    await command.handler("extra-usage on", host.ctx);
    const switchNotice = host.notices.splice(0);
    const allowed = await turn();
    assert.equal(process.env.PI_CLAUDE_ALLOW_EXTRA_USAGE, "0");
    await command.handler("", host.ctx);
    const status = host.notices.splice(0);
    await stageStub(ws, { ...stubOptions, version: "99.0.0 (Claude Code)" });
    await command.handler("status", host.ctx);
    const newer = host.notices.splice(0);
    await stageStub(ws, {
      ...stubOptions,
      usage: { subscription_type: "max", rate_limits_available: false, rate_limits: null },
      generation: [
        { type: "system", subtype: "init", claude_code_version: "2.1.317" },
        {
          type: "rate_limit_event",
          rate_limit_info: { status: "rejected", resetsAt: 1_792_548_000 },
        },
        resultMessage({ is_error: true, terminal_reason: "blocking_limit" }),
      ],
    });
    const versionWaiting = join(ws.root, "version-waiting");
    await writeFile(versionWaiting, "", { flag: "wx" });
    await holdVersionProbe(executable, versionWaiting);
    const timeout: typeof host.notices = [];
    const statusContext: typeof host.ctx = {
      ...host.ctx,
      ui: { notify: (text, level) => timeout.push({ text, level }) },
    };
    const { result: limited, probeMs } = await duringVersionProbe(
      versionWaiting,
      async () => command.handler("status", statusContext),
      turn,
    );

    const script = await readFile(executable, "utf8");
    await stageStub(ws, {
      ...stubOptions,
      usage: {
        ...stubOptions.usage,
        rate_limits: {
          seven_day_opus: { utilization: 100, resets_at: "2030-01-01T00:00:00.000Z" },
        },
      },
      generation: [textDelta("sonnet-within-plan"), resultMessage()],
    });
    await command.handler("extra-usage off", host.ctx);
    host.notices.splice(0);
    const familyScoped = { blocked: await turn(), allowed: await turn("claude-sonnet-5-6") };

    const usageWaiting = join(ws.root, "usage-waiting");
    const releaseUsage = join(ws.root, "release-usage");
    await writeFile(usageWaiting, "", { flag: "wx" });
    await writeFile(releaseUsage, "", { flag: "wx" });
    const branch = '    if (row.type === "control_request"';
    assert(script.includes(branch));
    await writeFile(
      executable,
      script.replace(
        branch,
        `    if (row.type === "control_request" && row.request.subtype === "get_usage") {
      const watcher = require("node:fs").watch(${JSON.stringify(releaseUsage)}, () => {
        watcher.close();
        send({ type: "control_response", response: { subtype: "success", request_id: row.request_id, response: usage } });
      }).unref();
      appendFileSync(${JSON.stringify(usageWaiting)}, "waiting\\n");
      continue;
    }
${branch}`,
      ),
    );
    await waitForQuit(
      usageWaiting,
      releaseUsage,
      async () => command.handler("usage", host.ctx),
      async () => host.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }),
    );
    const afterQuit = host.notices.splice(0);
    return {
      usage,
      blocked,
      switchNotice,
      allowed,
      status,
      limited,
      familyScoped,
      newer,
      afterQuit,
      timeout,
      probeMs,
      entries: host.appended,
    };
  });
}

async function main() {
  const root = process.env.TMPDIR;
  const home = process.env.HOME;
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  assert(root !== undefined && basename(root).startsWith("pi-claude-support-"));
  assert(home === join(root, "home") && agentDir === join(root, "agent"));
  assert.equal(process.cwd(), join(root, "project"));
  process.umask(0o022);
  const ws = { root, home, agentDir, cwd: process.cwd() };
  const config = join(home, "isolated-account");
  await mkdir(config);
  process.env.CLAUDE_CONFIG_DIR = config;
  const result = await registrationJourney(ws);

  process.env.PI_CLAUDE_ALLOW_EXTRA_USAGE = "1";
  await stageStub(ws, stubOptions);
  const seededOn = await withClaudeHost(ws, async (host) => {
    const { command, turn } = registeredTurn(host);
    await command.handler("extra-usage", host.ctx);
    const initial = host.notices.splice(0);
    await command.handler("extra-usage off", host.ctx);
    const switchNotice = host.notices.splice(0);
    const blocked = await turn();
    assert.equal(process.env.PI_CLAUDE_ALLOW_EXTRA_USAGE, "1");
    return { initial, switchNotice, blocked };
  });
  process.stdout.write(`${JSON.stringify({ ...result, seededOn })}\n`);
}

await main();
