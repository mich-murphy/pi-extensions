import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { startChild } from "../../child-process.ts";
import { childSessions } from "../../child-session.ts";
import { CHILD_RPC, messageText } from "../../contract.ts";
import type { ChildRequest, ChildRun, StartChildInput } from "../../contract.ts";
import { childInput } from "./child-input.ts";
import { wireLines } from "./wire-lines.ts";

const invocation = Schema.Struct({
  task: Schema.JsonObject,
  selectors: Schema.NullOr(Schema.Array(Schema.String)),
  reply: Schema.optionalKey(Schema.Boolean),
  retry: Schema.optionalKey(Schema.Boolean),
  resume: Schema.optionalKey(Schema.Boolean),
  update: Schema.optionalKey(Schema.Boolean),
  duplicateSteers: Schema.optionalKey(Schema.Boolean),
  stopRetry: Schema.optionalKey(Schema.Boolean),
  badBatch: Schema.optionalKey(Schema.Boolean),
  batch: Schema.optionalKey(Schema.Boolean),
});

async function runScenario(
  input: StartChildInput,
  launch: (plan: StartChildInput) => ChildRun,
  resume: boolean,
) {
  const reason = await launch(input).exited;
  if (!resume) {
    return { last: input, first: "first", reason };
  }
  const run = randomUUID();
  const last = {
    ...input,
    first: messageText(
      { kind: "main", conversation: input.bootstrap.parentSession },
      JSON.stringify({ mode: "resumed" }),
    ),
    agent: { ...input.agent, run: { id: run, first: "second", stop: null } },
    bootstrap: { ...input.bootstrap, run },
  };
  return { last, first: "second", reason: await launch(last).exited };
}

const settledEvent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literal("agent_settled") })),
);

async function stopAfterFirstTurn(child: ReturnType<typeof spawn>, stop: () => Promise<void>) {
  if (child.stdout === null) {
    throw new Error("Missing child RPC stream");
  }
  for await (const line of wireLines(child.stdout.pipe(new PassThrough()))) {
    if (settledEvent(line)._tag === "Some") {
      await stop();
      return;
    }
  }
}

export default function testDriver(pi: ExtensionAPI) {
  pi.registerCommand("exercise", {
    description: "Run a scripted subagent test case",
    async handler(raw, ctx) {
      try {
        const args = Schema.decodeUnknownSync(Schema.fromJsonString(invocation))(raw);
        const reply =
          args.reply === true
            ? ({
                type: "object",
                required: ["value"],
                properties: { value: { type: "number" } },
              } as const)
            : undefined;
        const input = await childInput(ctx.cwd, JSON.stringify(args.task), args.selectors, reply);
        const requests: Array<ChildRequest> = [];
        const errors: Array<string> = [];
        const stops: Array<Promise<void>> = [];
        const launch = (plan: StartChildInput) => {
          const run: ChildRun = startChild(
            new URL("./child-entry.ts", import.meta.url),
            {
              ...plan,
              bootstrap: { ...plan.bootstrap, askReply: args.retry === true },
              error(error) {
                errors.push(String(error));
              },
              async onRequest(request) {
                requests.push(request);
                if (args.update === true) {
                  await run.setModel({ provider: "fixture", model: "two", thinking: "high" });
                }
                if (args.duplicateSteers === true) {
                  run.steer({ id: "steer-one", text: "same message" });
                  run.steer({ id: "steer-two", text: "same message" });
                }
                switch (request.action) {
                  case "send": {
                    return { action: "send", answer: { sent: true } };
                  }
                  case "answer": {
                    return { action: "answer", answer: { state: "idle", text: "from sibling" } };
                  }
                  case "list": {
                    return { action: "list", answer: { agents: [] } };
                  }
                }
                throw new Error("Unexpected child action");
              },
            },
            (executable, argv, options) => {
              const child = spawn(executable, argv, {
                ...options,
                env: {
                  ...Object.fromEntries(
                    Object.entries(options.env ?? {}).filter(([key]) => !key.startsWith("PI_")),
                  ),
                  PI_CODING_AGENT_DIR: options.env?.PI_CODING_AGENT_DIR,
                  PI_OFFLINE: "1",
                  [CHILD_RPC.bootstrapEnv]: options.env?.[CHILD_RPC.bootstrapEnv],
                },
              });
              if (args.stopRetry === true) {
                stops.push(stopAfterFirstTurn(child, async () => run.stop()));
              }
              return child;
            },
          );
          if (args.batch === true || args.badBatch === true) {
            run.steer({ id: "queued-one", text: "queued first" });
            run.steer({
              id: args.badBatch === true ? "queued-one" : "queued-two",
              text: "queued second",
            });
          }
          return run;
        };
        const { last, first, reason } = await runScenario(input, launch, args.resume ?? false);
        await Promise.all(stops);
        const { outcomes, taken, ended } = childSessions.readRun(
          last.agent.sessionFile,
          last.bootstrap.run,
          first,
        );
        ctx.ui.notify(
          JSON.stringify({
            reason,
            ended,
            taken: [...taken.keys()],
            outcomes,
            requests,
            reported: input.tools.reported,
            errors,
          }),
        );
      } catch (error) {
        ctx.ui.notify(JSON.stringify({ error: String(error) }));
      } finally {
        ctx.shutdown();
      }
    },
  });
}
