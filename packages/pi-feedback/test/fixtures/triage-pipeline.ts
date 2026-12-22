import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { errnoCode } from "../../../shared/errno.ts";
import { ledgerPath } from "../../ledger.ts";
import { runTriage } from "../../triage-run.ts";
import { signal } from "../events.ts";

const fixture = fileURLToPath(new URL("scripted-model.ts", import.meta.url));
const runner = fileURLToPath(new URL("run-triage.ts", import.meta.url));
const ownExtension = fileURLToPath(new URL("../../index.ts", import.meta.url));
const MODEL = "feedback-e2e/scripted";
const GIT_AUTHOR = [
  "-c",
  "user.name=Triage Test",
  "-c",
  "user.email=triage@example.invalid",
  "-c",
  "commit.gpgsign=false",
];
const PR_URL = "https://github.com/example/repo/pull/7";

const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$1 $2 $3 $4 $5 $6" >> "$FAKE_GH_LOG"
case "$1 $2" in
  "pr create") [ -z "$FAKE_GH_CREATE_FAILS" ] || exit 1; echo "${PR_URL}"
    [ -z "$FAKE_GH_WAIT" ] || until [ -e "$FAKE_GH_WAIT" ] || [ ! -e "$FAKE_GH_LOG" ]; do sleep 0.05; done ;;
  "pr view") cat "$FAKE_GH_VIEW" ;;
  *) exit 1 ;;
esac
`;

const FIXTURE_NPM = `#!/bin/sh
if [ "$1" = ci ]; then
  if [ -n "$FEEDBACK_TEST_SKIP_INSTALL" ]; then exit 0; fi
  if [ -n "$FEEDBACK_TEST_WAIT_IN_INSTALL" ]; then
    "$FEEDBACK_TEST_NODE" "$FEEDBACK_TEST_WAIT_IN_INSTALL" &
    wait
  fi
  if [ -n "$FEEDBACK_TEST_PI_FILE" ]; then
    entry=node_modules/@earendil-works/pi-coding-agent/dist/bundle
    mkdir -p "$entry" || exit 1
    cp "$FEEDBACK_TEST_PI_FILE" "$entry/cli.js" || exit 1
  else
    ln -s "$FEEDBACK_TEST_MODULES" node_modules || exit 1
  fi
  if [ -n "$FEEDBACK_TEST_GATE_TOOLS" ]; then
    mkdir -p node_modules/.bin || exit 1
    for cmd in prek tlc; do ln -s /bin/sh "node_modules/.bin/$cmd" || exit 1; done
    rust=packages/pi-peers/gateway/fixture-rust
    mkdir -p "$rust" || exit 1
    for cmd in cargo cargo-fmt cargo-clippy clippy-driver rustc rustdoc rustfmt; do
      ln -s /bin/sh "$rust/$cmd" || exit 1
    done
  fi
  if [ -n "$FEEDBACK_TEST_APPEND" ]; then
    cat "$FEEDBACK_TEST_APPEND" >> "$FEEDBACK_TEST_LEDGER" || exit 1
  fi
  if [ -n "$FEEDBACK_TEST_INSTALL_EXIT" ]; then
    echo 'fixture install failed after creating node_modules' >&2
    exit "$FEEDBACK_TEST_INSTALL_EXIT"
  fi
  exit 0
fi
exec "$FEEDBACK_TEST_NPM" "$@"
`;

const FAKE_PI = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const { env, argv } = process;
const listing = argv.includes("--list-models");
const at = argv.indexOf("--session-dir");
if (env.FEEDBACK_TEST_INVOCATIONS) {
  appendFileSync(env.FEEDBACK_TEST_INVOCATIONS, JSON.stringify({ agentDir: env.PI_CODING_AGENT_DIR, sessionDir: at < 0 ? undefined : argv[at + 1], listing }) + "\\n");
}
if (env.PI_FEEDBACK_WAIT) {
  writeFileSync(env.PI_FEEDBACK_WAIT, String(process.pid));
  setTimeout(() => process.exit(2), 20000);
} else if (env.FEEDBACK_TEST_HANG_MODEL && !listing) {
  writeFileSync(env.FEEDBACK_TEST_HANG_MODEL, String(process.pid));
  console.log('{"type":"partial"}');
  console.error("fixture model diagnostic");
  setTimeout(() => process.exit(2), 20000);
} else if (listing) {
  if (env.FEEDBACK_TEST_LIST_FAILS) {
    console.error("fixture cannot list models");
    process.exit(31);
  }
  console.log("openai gpt-9999-sol");
} else {
  if (env.FEEDBACK_TEST_EDIT) writeFileSync("fixed.txt", "fixed\\n");
  const [[call] = []] = JSON.parse(readFileSync(env.PI_FEEDBACK_SCRIPT, "utf8"));
  const verdict = env.FEEDBACK_TEST_VERDICT ? JSON.parse(env.FEEDBACK_TEST_VERDICT) : call?.arguments;
  console.log(JSON.stringify({ type: "tool_execution_end", toolName: "triage_verdict", isError: false, result: { details: { valid: true, verdict } } }));
}
`;

const modules = fileURLToPath(new URL("../../../../node_modules", import.meta.url));
function git(cwd: string, ...args: Array<string>): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

async function waitForFile(file: string, child: ChildProcess): Promise<string> {
  return vi.waitUntil(
    async () => {
      const text = await readFile(file, "utf8").catch(() => "");
      const status = child.exitCode ?? child.signalCode;
      if (!text && status !== null) {
        throw new Error(`Triage exited (${String(status)}) before writing ${file}`);
      }
      return text;
    },
    { interval: 100, timeout: LONG },
  );
}

function killPid(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (errnoCode(error) !== "ESRCH") {
      throw error;
    }
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return errnoCode(error) !== "ESRCH";
  }
}

async function present(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

const notOursCall = {
  name: "triage_verdict",
  arguments: { decision: "not-ours", belongsTo: "pi-core", reason: "Pi's read tool" },
};
const LONG = 60_000;

const fix = {
  name: "triage_verdict",
  arguments: { decision: "fix", layer: "test", summary: "cover the failure", files: ["fixed.txt"] },
};

export default function triagePipeline(modelKind: "scripted" | "synthetic" = "scripted") {
  const state = {
    root: "",
    repo: "",
    remote: "",
    agentDir: "",
    ledger: "",
    env: {} as NodeJS.ProcessEnv,
    output: "",
    onOutput: undefined as ((text: string) => void) | undefined,
    workTimeoutMs: undefined as number | undefined,
    model: MODEL as string | undefined,
    ghView: "",
    scratch: "",
  };
  let compileCache: string;
  const savedTmp = process.env.TMPDIR;
  const children: Array<ChildProcess> = [];
  const orphans: Array<number> = [];

  async function cliArgs() {
    const pkg = join(state.repo, "packages", "pi-feedback");
    const shared = join(state.repo, "packages", "shared");
    await mkdir(shared, { recursive: true });
    await cp(
      fileURLToPath(new URL("../../../shared/errno.ts", import.meta.url)),
      join(shared, "errno.ts"),
    );
    await cp(
      fileURLToPath(new URL("../../../shared/node-runtime.ts", import.meta.url)),
      join(shared, "node-runtime.ts"),
    );
    await cp(fileURLToPath(new URL("../..", import.meta.url)), pkg, {
      recursive: true,
      filter: (path) => !path.endsWith("/test"),
    });
    await symlink(modules, join(state.repo, "node_modules"));

    return [join(pkg, "cli.ts"), "triage", "--dry-run", "--model", MODEL];
  }

  async function startWaitingRun(runLedger: string, runAgentDir: string, useCli = false) {
    const marker = join(state.root, `wait-${String(children.length)}.pid`);
    const script = join(state.root, `script-wait-${String(children.length)}.json`);
    await writeFile(script, "[]");
    const args = useCli ? await cliArgs() : [runner, runLedger, runAgentDir, state.repo, MODEL];
    const child = spawn(process.execPath, ["--experimental-strip-types", ...args], {
      env: {
        ...state.env,
        TMPDIR: state.scratch,
        PI_FEEDBACK_SCRIPT: script,
        PI_FEEDBACK_WAIT: marker,
      },
      stdio: "ignore",
    });
    children.push(child);
    const piPid = Number(await waitForFile(marker, child));
    orphans.push(piPid);

    return child;
  }

  async function terminate(child: ChildProcess, kill: NodeJS.Signals): Promise<void> {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill(kill);
      await exited;
    }

    for (const pid of orphans) {
      killPid(pid);
    }
  }

  async function triage(
    steps: ReadonlyArray<
      ReadonlyArray<{
        readonly name: string;
        readonly arguments: Readonly<Record<string, JsonValue>>;
      }>
    >,
    dryRun = false,
  ) {
    const script = join(state.root, `script-${Date.now()}.json`);
    await writeFile(script, JSON.stringify(steps));
    state.output = "";

    return runTriage({
      ledger: state.ledger,
      agentDir: state.agentDir,
      repo: state.repo,
      group: undefined,
      model: state.model,
      dryRun,
      workTimeoutMs: state.workTimeoutMs,
      env: { ...state.env, PI_FEEDBACK_SCRIPT: script },
      out: (text) => {
        state.output += text;
        state.onOutput?.(text);
      },
    });
  }

  async function leftovers() {
    const temps = await readdir(state.scratch);

    return {
      worktrees: git(state.repo, "worktree", "list").trim().split("\n").length,
      branches: git(
        state.repo,
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/heads/feedback-triage",
      ),
      temps: temps.filter((name) => name.startsWith("pi-feedback-triage-")),
    };
  }

  async function ghCalls(): Promise<Array<string>> {
    const text = await readFile(join(state.root, "gh.log"), "utf8").catch(() => "");

    return text.split("\n").filter((line) => line !== "");
  }

  beforeAll(async () => {
    compileCache = await mkdtemp(join(tmpdir(), "pi-feedback-triage-cache-"));
    const seed = join(compileCache, "seed");
    git(compileCache, "init", "-q", "-b", "main", seed);
    await writeFile(
      join(seed, "package.json"),
      `${JSON.stringify({ name: "fixture", private: true, scripts: { check: "test ! -e fail.txt" } })}\n`,
    );
    const extensionDir = join(seed, "packages", "pi-feedback");
    await mkdir(extensionDir, { recursive: true });
    await writeFile(
      join(extensionDir, "index.ts"),
      `export { default } from ${JSON.stringify(ownExtension)};\n`,
    );
    const gateway = join(seed, "packages", "pi-peers", "gateway");
    await mkdir(gateway, { recursive: true });
    await writeFile(join(gateway, ".keep"), "");
    git(seed, "add", ".");
    git(seed, ...GIT_AUTHOR, "commit", "-q", "-m", "init");
  });

  beforeEach(async () => {
    state.model = MODEL;
    state.workTimeoutMs = undefined;
    state.onOutput = undefined;
    state.root = await mkdtemp(join(tmpdir(), "pi-feedback-triage-e2e-"));
    state.repo = join(state.root, "repo");
    state.remote = join(state.root, "remote.git");
    state.agentDir = join(state.root, "agent");
    state.ledger = ledgerPath(state.agentDir);
    const bin = join(state.root, "bin");
    state.scratch = join(state.root, "tmp");
    await Promise.all([mkdir(bin), mkdir(join(state.root, "home")), mkdir(state.scratch)]);
    process.env.TMPDIR = state.scratch;
    await mkdir(join(state.agentDir, "harness-feedback"), { recursive: true });
    await writeFile(join(bin, "gh"), FAKE_GH, { mode: 0o755 });
    await writeFile(join(bin, "npm"), FIXTURE_NPM, { mode: 0o755 });
    const npm = execFileSync("sh", ["-c", "command -v npm"], { encoding: "utf8" }).trim();
    git(state.root, "clone", "-q", "--bare", join(compileCache, "seed"), state.remote);
    git(state.root, "clone", "-q", ...GIT_AUTHOR, state.remote, state.repo);
    await writeFile(
      state.ledger,
      [signal({ n: 1, session: "a" }), signal({ n: 2, session: "b" })]
        .map((row) => `${JSON.stringify(row)}\n`)
        .join(""),
    );
    state.env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: join(state.root, "home"),
      PI_CODING_AGENT_DIR: state.agentDir,
      PI_OFFLINE: "1",
      NODE_COMPILE_CACHE: compileCache,
      FEEDBACK_TEST_MODULES: modules,
      FEEDBACK_TEST_NODE: process.execPath,
      FEEDBACK_TEST_LEDGER: state.ledger,
      FEEDBACK_TEST_NPM: npm,
      PI_FEEDBACK_TRIAGE_EXTENSIONS: fixture,
      FAKE_GH_LOG: join(state.root, "gh.log"),
      FAKE_GH_VIEW: join(state.root, "gh-view.json"),
    };
    state.ghView = join(state.root, "gh-view.json");

    if (modelKind === "synthetic") {
      const path = join(state.root, "fake-pi.mjs");
      await writeFile(path, FAKE_PI);
      state.env.FEEDBACK_TEST_PI_FILE = path;
    }
  });

  afterEach(async () => {
    await Promise.all(children.splice(0).map(async (child) => terminate(child, "SIGKILL")));

    for (const pid of orphans.splice(0)) {
      killPid(pid);
    }

    if (savedTmp === undefined) {
      Reflect.deleteProperty(process.env, "TMPDIR");
    } else {
      process.env.TMPDIR = savedTmp;
    }

    await rm(state.root, { recursive: true, force: true });
  });

  afterAll(async () => {
    await rm(compileCache, { recursive: true, force: true });
  });

  return {
    state,
    triage,
    leftovers,
    startWaitingRun,
    terminate,
    ghCalls,
    present,
    running,
    git,
    fixture,
    model: MODEL,
    prUrl: PR_URL,
    fix,
    notOursCall,
    timeout: LONG,
    modelPid: () => Number(orphans.at(-1)),
  };
}
