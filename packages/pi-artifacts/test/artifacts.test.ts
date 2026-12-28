import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Value } from "typebox/value";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { registerArtifacts } from "../artifacts.ts";
import type { ArtifactsRegistration } from "../artifacts.ts";
import { createSignIn } from "../sign-in.ts";
import type { Exec } from "../snapshot.ts";
import { openTokens } from "../tokens.ts";
import { fakeUi } from "./fake-ui.ts";
import { startService } from "./local-service.ts";
import { runCommand } from "./run-command.ts";

type Tool = Parameters<ArtifactsRegistration["registerTool"]>[0];
type Command = Parameters<ArtifactsRegistration["registerCommand"]>[1];

const SETUP_TIMEOUT_MS = 30_000;
const ana = { id: "ana", name: "Ana", role: "member" } as const;
const NOTHING_FOUND: ReadonlyArray<string> = [];

let service: Awaited<ReturnType<typeof startService>>;
let approve: (page: string) => Promise<void>;
let root = "";

function write(files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function finished(code: number, stderr = "") {
  return { stdout: "", stderr, code, killed: false, truncated: false };
}

function commands(secretsIn = NOTHING_FOUND, exportCode = 0): Exec {
  return async (command, args, options) => {
    const report = args.find((arg) => arg.startsWith("--report-path="))?.slice(14);

    if (command === "git") {
      return runCommand(command, args, options);
    }

    if (report !== undefined) {
      const found = secretsIn.map((path) => ({
        RuleID: "token",
        File: join(args[1] ?? "", "named", path),
        StartLine: 1,
      }));
      writeFileSync(report, JSON.stringify(found));

      return finished(found.length === 0 ? 0 : 3);
    }

    if (args[0] === "--export") {
      writeFileSync(args[2] ?? "", `exported ${readFileSync(args[1] ?? "", "utf8")}`);

      return finished(exportCode, "bad session");
    }

    return finished(0);
  };
}

async function load({ exec = commands(), sessionFile = "" } = {}) {
  const tools = new Map<string, Tool>();
  const handlers = new Map<string, Command["handler"]>();
  const signIns: Array<string> = [];
  const opened: Array<string> = [];
  const copied: Array<string> = [];
  await registerArtifacts(
    {
      registerTool: (tool) => {
        tools.set(tool.name, tool);
      },
      registerCommand: (name, { handler }) => {
        handlers.set(name, handler);
      },
      exec,
    },
    {
      settingsFile: join(root, "settings.json"),
      home: root,
      signIn: createSignIn(openTokens(join(root, "tokens")), async (page) => {
        signIns.push(page);
        await approve(page);
      }),
      openPage: async (url) => {
        opened.push(url);
      },
      copy: async (text) => {
        copied.push(text);
      },
    },
  );

  return {
    signIns,
    opened,
    copied,
    call: async (name: string, params: object, screen = fakeUi(), hasUI = true, cwd = "acme") => {
      const tool = tools.get(name);
      const result = await tool?.execute("call", params, undefined, undefined, {
        cwd: join(root, cwd),
        hasUI,
        ui: screen.ui,
        sessionManager: { getSessionFile: () => (sessionFile === "" ? undefined : sessionFile) },
      });
      expect(Value.Check(tool?.outputSchema ?? {}, result?.structuredContent)).toBe(true);

      return result?.content[0]?.text ?? "";
    },
    command: async (args: string, screen = fakeUi(), hasUI = true) => {
      await handlers.get("artifacts")?.(args, { hasUI, ui: screen.ui });

      return screen.notices;
    },
  };
}

async function waitForListed(
  pi: Awaited<ReturnType<typeof load>>,
  search: string,
  hasUI = true,
): Promise<string> {
  return vi.waitFor(
    async () => {
      const text = await pi.call("artifacts_list", { search }, fakeUi(), hasUI);
      expect(text).toContain("/a/");

      return text;
    },
    { timeout: 5000, interval: 50 },
  );
}

function idIn(text: string): string {
  return /\/a\/(?<id>[\w-]{22})/u.exec(text)?.groups?.id ?? "";
}

function stored(): ReadonlyArray<string> {
  return [...service.objects.values()].map(String);
}

function choosing(...wanted: ReadonlyArray<string>) {
  return (_title: string, options: ReadonlyArray<string>) =>
    options.find((option) => wanted.some((start) => option.startsWith(start)));
}

describe("the artifacts extension", () => {
  beforeAll(async () => {
    service = await startService();
    approve = await service.approveAs(ana);
  }, SETUP_TIMEOUT_MS);

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-artifacts-test-")));
    write({
      "settings.json": JSON.stringify({
        version: 2,
        destinations: [{ name: "Acme", url: service.url, roots: ["~/acme"] }],
      }),
      "acme/plan.md": "# Plan one\n",
      "other/plan.md": "# Not Acme's\n",
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    await service.stop();
  });

  test("signs in once, then publishes, updates, lists and deletes", async () => {
    const pi = await load();
    const screen = fakeUi();
    const first = await pi.call("artifacts_publish", { path: "plan.md" }, screen);
    const id = idIn(first);

    expect(first).toContain("Published Plan one (version 1, private, expires in 30 days)");
    expect(screen.questions).toStrictEqual([
      [
        "Publish to Acme?",
        "New artifact: Plan one",
        "Who can see it: only the owner and admins",
        "Expires in: 30 days",
        `From: ${join(root, "acme/plan.md")}`,
        "Files (1, 1 KB): index.md",
      ].join("\n"),
    ]);

    write({ "acme/plan.md": "# Plan two\n" });
    const again = fakeUi();
    const second = await pi.call(
      "artifacts_publish",
      { path: "~/acme/plan.md", id, notes: "Newer" },
      again,
    );
    expect(second).toContain("version 2");
    expect(again.questions[0]).toContain("Version 2 of Plan one\n");
    expect(stored()).toStrictEqual(expect.arrayContaining(["# Plan one\n", "# Plan two\n"]));
    await expect(waitForListed(pi, "plan ONE")).resolves.toContain("Plan one (version 2, private");
    const versions = await pi.call("artifacts_list", { id });
    expect(versions.split("\n")).toHaveLength(2);
    expect(versions).toContain(`, Newer: ${service.url}/a/${id}?version=2`);

    await expect(pi.call("artifacts_delete", { id })).resolves.toBe("Deleted Plan one.");
    await expect(pi.call("artifacts_list", { id })).rejects.toThrow("does not exist");
    expect(pi.signIns).toHaveLength(1);
  });

  test("changes nothing when the person says no", async () => {
    const pi = await load();
    const id = idIn(await pi.call("artifacts_publish", { path: "plan.md", title: "Kept" }));
    const before = service.objects.size;
    const refusing = fakeUi({ confirm: () => false });
    write({ "acme/plan.md": "# Refused\n" });

    for (const [name, params] of [
      ["artifacts_publish", { path: "plan.md" }],
      ["artifacts_publish", { path: "plan.md", id }],
      ["artifacts_update", { id, visibility: "organization" }],
      ["artifacts_delete", { id }],
    ] as const) {
      await expect(pi.call(name, params, refusing)).rejects.toThrow("The user didn't agree");
    }

    expect(service.objects.size).toBe(before);
    await expect(waitForListed(pi, "Kept")).resolves.toContain("Kept (version 1, private");
  });

  test("needs a person for every change, but can list without one once signed in", async () => {
    const pi = await load();
    const silent = fakeUi();
    await expect(pi.call("artifacts_list", {}, silent, false)).rejects.toThrow("isn't signed in");
    const id = idIn(await pi.call("artifacts_publish", { path: "plan.md", title: "Alone" }));

    for (const [name, params] of [
      ["artifacts_publish", { path: "plan.md" }],
      ["artifacts_update", { id, title: "x" }],
      ["artifacts_delete", { id }],
    ] as const) {
      await expect(pi.call(name, params, silent, false)).rejects.toThrow("A person has to confirm");
    }

    await expect(waitForListed(pi, "Alone", false)).resolves.toContain(id);
    await expect(pi.command("", silent, false)).rejects.toThrow("A person has to confirm");
  });

  test("asks before publishing a possible secret, and before signing in", async () => {
    const pi = await load({ exec: commands(["plan.md"]) });
    const refusing = fakeUi({ confirm: () => false });

    await expect(pi.call("artifacts_publish", { path: "plan.md" }, refusing)).rejects.toThrow(
      "didn't agree",
    );
    expect(refusing.questions).toStrictEqual([
      "Publish possible secrets?\nGitleaks found: plan.md:1 (token)",
    ]);
    expect(pi.signIns).toStrictEqual([]);

    const agreeing = fakeUi();
    await pi.call("artifacts_publish", { path: "plan.md" }, agreeing);
    expect(agreeing.questions).toHaveLength(2);
  });

  test("refuses files outside the company's folders", async () => {
    const pi = await load();

    await expect(pi.call("artifacts_publish", { path: "../other/plan.md" })).rejects.toThrow(
      "isn't in a folder",
    );
    await expect(pi.call("artifacts_list", {}, fakeUi(), true, "other")).rejects.toThrow(
      "isn't in a folder",
    );
    expect(pi.signIns).toStrictEqual([]);
  });

  test("publishes the current session for the company that owns its folder", async () => {
    write({
      ".pi/sessions/now.jsonl": '{"type":"session","id":"now"}\n',
      ".pi/sessions/old.jsonl": '{"type":"session","id":"old"}\n',
    });
    const sessionFile = join(root, ".pi/sessions/now.jsonl");
    const pi = await load({ sessionFile });
    const screen = fakeUi();
    await pi.call("artifacts_publish", { path: sessionFile }, screen);

    expect(screen.questions[0]).toContain("Warning: a Pi session includes tool output");
    expect(stored()).toContain('exported {"type":"session","id":"now"}\n');
    await expect(
      pi.call("artifacts_publish", { path: sessionFile }, fakeUi(), true, "other"),
    ).rejects.toThrow("isn't in a folder");
    await expect(
      pi.call("artifacts_publish", { path: "~/.pi/sessions/old.jsonl" }),
    ).rejects.toThrow("isn't in a folder");
    const broken = await load({ sessionFile, exec: commands([], 1) });
    await expect(broken.call("artifacts_publish", { path: sessionFile })).rejects.toThrow(
      "Pi could not export the session. bad session",
    );
  });

  test("keeps an artifact's other files unless told to remove them", async () => {
    write({ "acme/site/index.html": "<title>Site</title>", "acme/site/a.css": "a{}" });
    write({ "acme/new/a.css": "b{}" });
    const pi = await load();
    const id = idIn(await pi.call("artifacts_publish", { path: "site" }));
    const screen = fakeUi();
    await pi.call("artifacts_publish", { path: "new", id }, screen);
    await pi.call("artifacts_publish", { path: "site", id, remove: ["a.css"] }, screen);
    await pi.call("artifacts_publish", { path: "plan.md", id, replaceAll: true }, screen);
    const [kept, removed, replaced] = screen.questions;

    expect(kept).toContain(
      "Keeps from the current version: index.html\nStill opens first: index.html",
    );
    expect(removed).toContain(
      "Files (1, 1 KB): index.html\nRemoves from the current version: a.css",
    );
    expect(replaced).toContain(
      "Files (1, 1 KB): index.md\nRemoves from the current version: index.html",
    );
    await expect(
      pi.call("artifacts_publish", { path: "new", id, replaceAll: true }),
    ).rejects.toThrow("needs a page to open first");
    await expect(
      pi.call("artifacts_publish", { path: "site", id, remove: ["none.txt"] }),
    ).rejects.toThrow("isn't in the artifact");
    await expect(pi.call("artifacts_publish", { path: "site", replaceAll: true })).rejects.toThrow(
      "needs the id",
    );
    await expect(
      pi.call("artifacts_publish", { path: "site", id, visibility: "organization" }),
    ).rejects.toThrow("Use artifacts_update");
  });

  test("drops a session's old page when other data replaces the session", async () => {
    write({ "acme/data.jsonl": '{"total":1}\n', ".pi/now.jsonl": '{"type":"session"}\n' });
    const sessionFile = join(root, ".pi/now.jsonl");
    const pi = await load({ sessionFile });
    const id = idIn(await pi.call("artifacts_publish", { path: sessionFile }));
    const screen = fakeUi();
    await pi.call("artifacts_publish", { path: "data.jsonl", id }, screen);

    expect(screen.questions[0]).toContain("Removes from the current version: index.jsonl.html");
  });

  test("downloads the original files, and adds an edited copy to newer changes", async () => {
    write({
      "acme/site/index.html": "<title>Site</title>",
      "acme/site/css/a.css": "a{}",
      "acme/site/b.txt": "one",
    });
    const pi = await load();
    const id = idIn(await pi.call("artifacts_publish", { path: "site" }));
    const saved = await pi.call("artifacts_download", { id, folder: "copy" }, fakeUi(), false);
    expect(saved).toContain(`Saved version 1 in ${join(root, "acme/copy")} (3 files)`);
    expect(readFileSync(join(root, "acme/copy/css/a.css"), "utf8")).toBe("a{}");
    await expect(
      pi.call("artifacts_publish", { path: "copy", id, baseVersion: 1 }),
    ).rejects.toThrow("Nothing has changed since version 1");

    write({ "acme/site/css/a.css": "newer{}", "acme/site/b.txt": "two" });
    await pi.call("artifacts_publish", { path: "site", id });
    write({ "acme/copy/index.html": "<title>Edited</title>", "acme/copy/b.txt": "three" });
    const screen = fakeUi();
    await expect(
      pi.call("artifacts_publish", { path: "copy", id, baseVersion: 1 }, screen),
    ).resolves.toContain("version 3");
    expect(screen.questions[0]).toContain("Files (2, 1 KB): b.txt, index.html\n");
    expect(screen.questions[0]).toContain("Warning: this replaces newer changes to b.txt.");

    await pi.call("artifacts_download", { id, folder: "merged" });
    const merged = ["index.html", "css/a.css", "b.txt"].map((path) =>
      readFileSync(join(root, "acme/merged", path), "utf8"),
    );
    expect(merged).toStrictEqual(["<title>Edited</title>", "newer{}", "three"]);
    await pi.call("artifacts_download", { id, version: 1, folder: "first" });
    expect(readFileSync(join(root, "acme/first/b.txt"), "utf8")).toBe("one");
    await expect(pi.call("artifacts_list", { scope: "private" })).rejects.toThrow("Only an admin");
  });

  test("changes the title, audience and lifetime after showing them", async () => {
    const pi = await load();
    const id = idIn(await pi.call("artifacts_publish", { path: "plan.md" }));
    const screen = fakeUi();
    const changes = { title: "Budget", visibility: "organization", lifetimeDays: 365 };

    await expect(pi.call("artifacts_update", { id, ...changes }, screen)).resolves.toContain(
      "Changed Budget (version 1, organization",
    );
    expect(screen.questions).toStrictEqual([
      "Change Plan one in Acme?\nNew title: Budget\nWho can see it: everyone in Acme\nExpires in: 365 days",
    ]);
  });

  test("shows and uses the company's defaults, unless told otherwise", async () => {
    const admin = await service.browseAs({ id: "ada", name: "Ada", role: "admin" });
    onTestFinished(async () => {
      await admin.post("/defaults", { visibility: "private", lifetimeDays: "30" });
    });
    await admin.post("/defaults", { visibility: "organization", lifetimeDays: "90" });
    const pi = await load();
    const screen = fakeUi();

    await expect(pi.call("artifacts_publish", { path: "plan.md" }, screen)).resolves.toContain(
      "organization, expires in 90 days",
    );
    expect(screen.questions[0]).toContain("Who can see it: everyone in Acme\nExpires in: 90 days");
    await expect(
      pi.call("artifacts_publish", { path: "plan.md", visibility: "private", lifetimeDays: 7 }),
    ).resolves.toContain("private, expires in 7 days");
  });

  test("shows names that try to disguise the question as plain text", async () => {
    write({
      "acme/site/index.html": "x",
      "acme/site/a\u202Eb\u2028Who can see it: nobody.txt": "x",
      "acme/site/.c\nWho can see it: nobody": "x",
    });
    const pi = await load();
    const screen = fakeUi();
    await pi.call("artifacts_publish", { path: "site", title: "A\nB\u001B[2J" }, screen);
    const [question = ""] = screen.questions;

    expect(question).toContain("New artifact: A B [2J\n");
    expect(question).toContain("a b Who can see it: nobody.txt");
    expect(question).toContain("Left out: .c Who can see it: nobody");
    expect(question.split("\n")).toHaveLength(7);
  });

  test("warns about outside content and files that Git ignores", async () => {
    write({
      "acme/app/.gitignore": "dist\n",
      "acme/app/dist/index.html": '<script src="https://cdn.example/a.js"></script>',
      "acme/app/dist/.env": "x",
    });
    await runCommand("git", ["-C", join(root, "acme/app"), "init", "--quiet"]);
    const pi = await load();
    const screen = fakeUi();
    const text = await pi.call("artifacts_publish", { path: "app/dist" }, screen);

    expect(text).toContain("Left out hidden, linked and Git-ignored files: .env.");
    expect(screen.questions[0]).toContain("Left out: .env");
    expect(screen.questions[0]).toContain("Warning: Git ignores this file or folder.");
    expect(screen.questions[0]).toContain("Warning: the viewer blocks content from cdn.example.");
  });

  test("signs in again after a sign-in ends, and keeps the token private", async () => {
    const tokens = openTokens(join(root, "tokens"));
    await tokens.write(service.url, "x".repeat(43));
    const pi = await load();
    await pi.call("artifacts_list", {});
    const file = join(root, "tokens", `${encodeURIComponent(service.url)}.token`);

    expect(pi.signIns).toHaveLength(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).not.toBe("x".repeat(43));
  });

  test("opens, copies, shows and deletes from the menu", async () => {
    const pi = await load();
    const text = await pi.call("artifacts_publish", { path: "plan.md", title: "From the menu" });
    const url = `${service.url}/a/${idIn(text)}`;
    await waitForListed(pi, "From the menu");
    const pick = async (action: string, agree = true) =>
      pi.command(
        "from the menu",
        fakeUi({ choose: choosing("From the menu", action), confirm: () => agree }),
      );

    await pick("Open");
    await pick("Copy link");
    expect([pi.opened, pi.copied]).toStrictEqual([[url], [url]]);
    await expect(pick("Show to", false)).resolves.toStrictEqual([]);
    await expect(pick("Show to")).resolves.toStrictEqual([
      "info: Now everyone in Acme can see From the menu.",
    ]);
    await expect(pick("Delete", false)).resolves.toStrictEqual([]);
    await expect(pick("Delete")).resolves.toStrictEqual(["info: Deleted From the menu."]);
    await expect(pick("Open")).resolves.toStrictEqual([
      "info: No artifacts found. Ask Pi to publish a file.",
    ]);
  });

  test("asks which company to browse when there are several", async () => {
    const acme = { name: "Acme", url: service.url, roots: ["~/acme"] };
    const globex = { name: "Globex", url: "https://artifacts.globex.example", roots: ["~/globex"] };
    write({ "settings.json": JSON.stringify({ version: 2, destinations: [globex, acme] }) });
    const pi = await load();

    await expect(pi.command("nothing like it", fakeUi())).resolves.toStrictEqual([]);
    expect(pi.signIns).toStrictEqual([]);
    await pi.command("nothing like it", fakeUi({ choose: choosing("Acme") }));
    expect(pi.signIns).toHaveLength(1);
  });

  test("says how to add a destination, and what is wrong with a broken one", async () => {
    rmSync(join(root, "settings.json"));
    const pi = await load();
    const [missing] = await pi.command("");
    write({ "settings.json": "{broken" });
    const [broken] = await pi.command("");

    expect(missing).toContain("info: Add a destination to");
    expect(broken).toContain("is not valid");
  });
});
