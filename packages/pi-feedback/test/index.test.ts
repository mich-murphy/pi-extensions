import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { Result, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import piFeedback from "../index.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import { decodeVerdict } from "../triage-verdict.ts";
import { fakePi } from "./fake-pi.ts";
import { FEEDBACK_TOOL } from "./names.ts";

const PACKAGES_DIR = fileURLToPath(new URL("../..", import.meta.url));

describe("extension factory", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-index-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test("registers the tool and writes to the agent directory's ledger", async () => {
    const pi = fakePi(PACKAGES_DIR);
    piFeedback(pi.pi);
    expect(pi.tools.map((tool) => tool.name)).toStrictEqual([FEEDBACK_TOOL]);

    await pi.end(
      "pi_claude_sdk_validation_error",
      true,
      "The SDK tried to call an undeclared tool.",
    );
    const { events } = await readLedger(ledgerPath(root));
    expect(events).toMatchObject([
      {
        type: "signal",
        tool: "pi_claude_sdk_validation_error",
        owner: "pi-claude",
        piVersion: VERSION,
      },
    ]);
  });
});

const Enum = Schema.Struct({ enum: Schema.Array(Schema.String) });
const decodeEnums = Schema.decodeUnknownSync(
  Schema.Struct({ properties: Schema.Struct({ belongsTo: Enum, layer: Enum }) }),
);

describe("/feedback triage in the extension", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-index-triage-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test("stops the triage child when the session shuts down", async () => {
    const pi = fakePi(PACKAGES_DIR);
    const release = pi.holdExec();
    piFeedback(pi.pi);
    const triage = pi.command("triage");
    await vi.waitFor(() => {
      expect(pi.execs).toHaveLength(1);
    });

    await pi.shutdown();
    const aborted = pi.execs[0]?.signal?.aborted;
    release();
    await triage;

    expect(aborted).toBe(true);
  });

  test.each([
    { runtime: "Node", bun: undefined, command: process.execPath },
    { runtime: "Bun", bun: "1.3.0", command: "node" },
  ])("starts the triage CLI with Node when pi runs on $runtime", async ({ bun, command }) => {
    onTestFinished(() => {
      Reflect.deleteProperty(process.versions, "bun");
    });
    Object.defineProperty(process.versions, "bun", { value: bun, configurable: true });
    const pi = fakePi(PACKAGES_DIR);
    piFeedback(pi.pi);
    await pi.command("triage");

    expect(pi.execs[0]?.command).toBe(command);
    expect(pi.execs[0]?.args[0]).toBe("--experimental-strip-types");
  });
});

describe("triage-only mode", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("registers only triage_verdict, whose enums the verdict schema accepts", () => {
    vi.stubEnv("PI_FEEDBACK_TRIAGE", "1");
    const pi = fakePi(PACKAGES_DIR);
    piFeedback(pi.pi);
    expect(pi.tools).toStrictEqual([]);
    const [tool] = pi.triageTools;
    expect(tool?.name).toBe("triage_verdict");
    const { properties } = decodeEnums(tool?.parameters);
    const belongsTo = properties.belongsTo.enum;
    const layers = properties.layer.enum;
    expect(belongsTo).toHaveLength(3);
    expect(layers).toHaveLength(5);
    const decoded = [
      ...belongsTo.map((place) =>
        decodeVerdict({ decision: "not-ours", belongsTo: place, reason: "r" }),
      ),
      ...layers.map((layer) =>
        decodeVerdict({ decision: "fix", layer, summary: "s", files: ["a"] }),
      ),
    ];
    expect(decoded.every((result) => Result.isSuccess(result))).toBe(true);
  });
});
