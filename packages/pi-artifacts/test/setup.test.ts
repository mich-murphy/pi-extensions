import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { Config } from "../config.ts";
import { setUp } from "../setup.ts";
import { fakeCloudflare } from "./fake-cloudflare.ts";
import type { CloudflareState } from "./fake-cloudflare.ts";
import { fakeUi } from "./fake-ui.ts";

const EXPIRY = {
  name: "pi-artifacts-expiry",
  prefix: "artifacts/",
  action: "Expire objects after 30 days",
};

async function run(
  state: Partial<CloudflareState> = {},
  answers: Parameters<typeof fakeUi>[0] = {},
  current?: Config,
) {
  const cloudflare = fakeCloudflare(state);
  const screen = fakeUi(answers);
  const outcome = await setUp({
    exec: cloudflare.exec,
    ui: screen.ui,
    workerEntry: "/worker/index.ts",
    current,
  }).catch(String);

  return { ...cloudflare, ...screen, outcome };
}

describe("setting up Cloudflare", () => {
  test("creates the bucket and the 30-day rule before deploying the Worker", async () => {
    const { calls, deployed, outcome, state, statuses } = await run();

    expect(outcome).toMatchObject({ version: 1, url: "https://pi-artifacts.mich.workers.dev" });
    expect(state.rules).toContainEqual(EXPIRY);
    expect(state.rules).toHaveLength(2);
    expect(calls).toStrictEqual([
      "npx: whoami --json",
      "npx: r2 bucket create",
      "npx: r2 bucket lifecycle list",
      "npx: r2 bucket lifecycle add",
      "npx: r2 bucket lifecycle list",
      "npx: deploy",
    ]);
    expect(deployed).toMatchObject([{ main: "/worker/index.ts", account_id: "a".repeat(32) }]);
    expect(statuses.at(-1)).toBeUndefined();
  });

  test("keeps the token when run again, and sends Cloudflare only its hash", async () => {
    const token = "k".repeat(43);
    const { calls, deployed, outcome } = await run(
      { bucket: true, rules: [EXPIRY] },
      {},
      { version: 1, url: "https://old.example", token },
    );

    expect(outcome).toMatchObject({ token });
    expect(deployed[0]?.vars.TOKEN_SHA256).toBe(createHash("sha256").update(token).digest("hex"));
    expect(calls).not.toContain("npx: r2 bucket lifecycle add");
  });

  test("replaces its own rule when the period is wrong", async () => {
    const { state } = await run({
      bucket: true,
      rules: [{ ...EXPIRY, action: "Expire objects after 90 days" }],
    });

    expect(state.rules).toStrictEqual([EXPIRY]);
  });

  test("does not deploy when the cleanup rule did not take effect", async () => {
    const { deployed, outcome } = await run({ ignoresNewRules: true });

    expect(outcome).toContain("could not set the 30-day cleanup rule");
    expect(deployed).toStrictEqual([]);
  });

  test("signs in when needed", async () => {
    const { calls, outcome } = await run({ loggedIn: false });

    expect(outcome).toMatchObject({ version: 1 });
    expect(calls.slice(0, 3)).toStrictEqual([
      "npx: whoami --json",
      "npx: login",
      "npx: whoami --json",
    ]);
  });

  test("uses Nix when npx is missing", async () => {
    const { calls } = await run({ runners: ["nix"] });

    expect(calls.at(-1)).toBe("nix: deploy");
  });

  test("asks which account to use when there are several", async () => {
    const accounts = [
      { id: "1".repeat(32), name: "Work" },
      { id: "2".repeat(32), name: "Home" },
    ];
    const { deployed } = await run(
      { accounts },
      { choose: (_title, options) => options.find((option) => option.startsWith("Home")) },
    );

    expect(deployed[0]?.account_id).toBe("2".repeat(32));
  });

  test("changes nothing when the user cancels", async () => {
    const { calls, outcome } = await run({}, { confirm: false });

    expect(outcome).toBeUndefined();
    expect(calls).toStrictEqual(["npx: whoami --json"]);
  });

  test.each<[string, Partial<CloudflareState>, string]>([
    ["R2 is off", { r2: false }, `https://dash.cloudflare.com/${"a".repeat(32)}/r2`],
    ["sign-in fails", { loggedIn: false, loginWorks: false }, "could not sign in to Cloudflare"],
    ["the deploy fails", { deployWorks: false }, "The Worker is broken. [code: 10021]"],
    ["Wrangler cannot run", { runners: [] }, "Install Node.js or Nix first."],
  ])("explains what to do when %s", async (_case, state, message) => {
    const { outcome } = await run(state);

    expect(outcome).toContain(message);
  });
});
