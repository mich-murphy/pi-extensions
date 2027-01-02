import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { resourcePathId } from "../resource-path.ts";
import { ToggleStateFile } from "../state.ts";
import { workspace, writeFile } from "./support/files.ts";

const good = { version: 7, files: {}, repositories: {} };
const oldVersions = [4, 5, 6];
const malformedV7: ReadonlyArray<readonly [string, unknown, string | undefined]> = [
  ["missing files", { version: 7, repositories: {} }, undefined],
  ["an array of files", { ...good, files: [] }, undefined],
  ["null files", { ...good, files: null }, undefined],
  ["missing repositories", { version: 7, files: {} }, undefined],
  ["an array of repositories", { ...good, repositories: [] }, undefined],
  ["null repositories", { ...good, repositories: null }, undefined],
  ["an array in a repository", { ...good, repositories: { "/r": [] } }, "/r"],
  ["null in a repository", { ...good, repositories: { "/r": null } }, "/r"],
  ["a relative repository key", { ...good, repositories: { r: {} } }, "r"],
  [
    "a file key collision",
    { ...good, files: { "/x/SKILL.md": "enabled", "/x/./SKILL.md": "disabled" } },
    "/x/./SKILL.md",
  ],
  [
    "a repository key collision",
    { ...good, repositories: { "/x/.git": {}, "/x/.git/": {} } },
    "/x/.git/",
  ],
  [
    "a relative key collision",
    { ...good, repositories: { "/r": { "AGENTS.md": "disabled", "AGENTS.md/": "enabled" } } },
    "AGENTS.md/",
  ],
  ...["__proto__", "rel", "", "/a\0b"].map(
    (key) =>
      [
        `absolute field key ${JSON.stringify(key)}`,
        { ...good, files: { [key]: "enabled" } },
        key,
      ] as const,
  ),
  ...["", ".", "./x", "a/./b", "a//b", "a/../b", "../x", "..", "/abs", "a\0b"].map(
    (key) =>
      [
        `relative field key ${JSON.stringify(key)}`,
        { ...good, repositories: { "/r": { [key]: "enabled" } } },
        key,
      ] as const,
  ),
  ...["default", "", 1].flatMap(
    (value) =>
      [
        [`absolute choice ${JSON.stringify(value)}`, { ...good, files: { "/x": value } }, "/x"],
        [
          `relative choice ${JSON.stringify(value)}`,
          { ...good, repositories: { "/r": { x: value } } },
          "x",
        ],
      ] as const,
  ),
];

const booleanChoices = [
  null,
  5,
  "enabled",
  true,
  [],
  [true],
  {},
  { enabled: "yes" },
  { enabled: 1 },
  { Enabled: true },
];
const stringChoices = [
  null,
  true,
  5,
  "default",
  "",
  "Enabled",
  {},
  [],
  { enabled: true },
  ["enabled"],
];
const validEntry = (v: number) => (v === 6 ? "enabled" : { enabled: true });

function oldDocument(version: number, entries: unknown) {
  return version === 6
    ? { version, overrides: entries, resources: 5 }
    : { version, resources: entries, overrides: 5 };
}

const malformedLegacy = oldVersions.flatMap((version) => [
  ...[undefined, null, 5, "x", true, []].map(
    (container) =>
      [
        version,
        `container ${JSON.stringify(container) ?? "missing"}`,
        oldDocument(version, container),
        undefined,
      ] as const,
  ),
  ...["rel", "a/b", "", "./x", "~", "/a\0b"].map(
    (key) =>
      [
        version,
        `key ${JSON.stringify(key)}`,
        oldDocument(version, { "/valid": validEntry(version), [key]: validEntry(version) }),
        key,
      ] as const,
  ),
  ...(version === 6 ? stringChoices : booleanChoices).map(
    (value) =>
      [
        version,
        `value ${JSON.stringify(value)}`,
        oldDocument(version, { "/valid": validEntry(version), "/bad": value }),
        "/bad",
      ] as const,
  ),
]);

function expectRejection(raw: string, fields: (path: string) => object) {
  using w = workspace();
  const path = writeFile(join(w.agentDir, "pi-skills.json"), raw);
  const kept = writeFile(join(w.root, "kept", "SKILL.md"), "kept");
  const legacy = `{"version":7,"files":{${JSON.stringify(kept)}:"disabled"},"repositories":{}}`;
  const legacyPath = writeFile(join(w.agentDir, "pi-skill-toggle.json"), legacy);
  const store = new ToggleStateFile(path, legacyPath);
  const added = resourcePathId(writeFile(join(w.cwd, "added.md"), "added"), "/");
  for (const result of [store.load(), store.set(added, "enabled")]) {
    expect(result._tag).toBe("Failure");
    const error = Result.isFailure(result) ? result.failure : undefined;
    expect(error).toBeInstanceOf(Error);
    expect(error?.name).toBe(error?._tag);
    expect(error).toMatchObject({ path, ...fields(path) });
  }
  expect(readFileSync(path, "utf8")).toBe(raw);
  expect(readFileSync(legacyPath, "utf8")).toBe(legacy);
  expect(readdirSync(w.agentDir).toSorted()).toStrictEqual([
    "pi-skill-toggle.json",
    "pi-skills.json",
  ]);
}

function expectMigration(version: number, mixed: boolean) {
  using w = workspace();
  const path = join(w.agentDir, "pi-skills.json");
  const first = writeFile(join(w.cwd, "a", "SKILL.md"), "a");
  const third = writeFile(join(w.cwd, "c", "SKILL.md"), "c");
  const fifth = writeFile(join(w.cwd, "e", "SKILL.md"), "e");
  const spare = resourcePathId(writeFile(join(w.cwd, "spare", "SKILL.md"), "spare"), "/");
  const old =
    version === 6
      ? { [first]: "disabled", [third]: "enabled", [fifth]: "disabled" }
      : {
          [first]: { enabled: false, name: "x" },
          [third]: { enabled: true, mtime: 1 },
          [fifth]: { enabled: false },
        };
  const raw = JSON.stringify(oldDocument(version, mixed ? old : {}));
  const files = mixed
    ? new Map([
        [first, "disabled"],
        [third, "enabled"],
        [fifth, "disabled"],
      ])
    : new Map<string, string>();
  const expected = { files, repositories: new Map() };
  writeFile(path, raw);
  const store = new ToggleStateFile(path);
  expect(Result.getOrThrow(store.load())).toStrictEqual(expected);
  expect(readFileSync(path, "utf8")).toBe(raw);
  const withSpare = { ...expected, files: new Map([...files, [spare, "enabled"]]) };
  expect(Result.getOrThrow(store.set(spare, "enabled"))).toStrictEqual(withSpare);
  expect(Result.getOrThrow(store.load())).toStrictEqual(withSpare);
  expect(Result.getOrThrow(new ToggleStateFile(path).load())).toStrictEqual(withSpare);
  expect(Result.getOrThrow(store.set(spare, "default"))).toStrictEqual(expected);
  expect(readFileSync(path, "utf8")).toBe(
    mixed
      ? `{\n  "version": 7,\n  "files": {\n    ${JSON.stringify(first)}: "disabled",\n    ${JSON.stringify(third)}: "enabled",\n    ${JSON.stringify(fifth)}: "disabled"\n  },\n  "repositories": {}\n}\n`
      : '{\n  "version": 7,\n  "files": {},\n  "repositories": {}\n}\n',
  );
  expect(Result.getOrThrow(store.load())).toStrictEqual(expected);
  expect(Result.getOrThrow(new ToggleStateFile(path).load())).toStrictEqual(expected);
}

describe("Reading the saved choice formats", () => {
  test.each(["{", '{"version":7,', "[invalid]", "{broken"])(
    "reports corrupt current bytes %j instead of reading or overwriting legacy choices",
    (raw) => {
      const syntaxError: unknown = expect.any(SyntaxError);
      expectRejection(raw, (path) => ({
        _tag: "ToggleStateInvalidJson",
        cause: syntaxError,
        message: `pi-skills state at ${path} is not valid JSON. Fix the file, or remove it to reset all toggles.`,
      }));
    },
  );

  test.each(malformedV7)(
    "rejects version seven with %s without rewriting either file",
    (_, body, entry) => {
      expectRejection(JSON.stringify(body), () => ({ _tag: "ToggleStateMalformed", entry }));
    },
  );

  test("normalizes absolute keys and only strips trailing slashes from valid relative keys", () => {
    using w = workspace();
    const raw =
      '{"version":7,"files":{"/global-5.md":"disabled","/a//b":"enabled","/a/../b":"disabled","/":"enabled","/__proto__":"disabled"},"repositories":{"/repo-5/.git/":{"café/SKILL.md":"enabled","web/AGENTS.md":"disabled","x///":"enabled","__proto__":"disabled"}}}';
    const path = writeFile(join(w.agentDir, "pi-skills.json"), raw);
    expect(Result.getOrThrow(new ToggleStateFile(path).load())).toStrictEqual({
      files: new Map([
        ["/global-5.md", "disabled"],
        ["/a/b", "enabled"],
        ["/b", "disabled"],
        ["/", "enabled"],
        ["/__proto__", "disabled"],
      ]),
      repositories: new Map([
        [
          "/repo-5/.git",
          new Map([
            ["café/SKILL.md", "enabled"],
            ["web/AGENTS.md", "disabled"],
            ["x", "enabled"],
            ["__proto__", "disabled"],
          ]),
        ],
      ]),
    });
    expect(readFileSync(path, "utf8")).toBe(raw);
  });

  test.each(["", "/", "///", "dir/../file", "../AGENTS.md", ".."])(
    "rejects repository-relative key %j outside the normalized nonempty domain",
    (key) => {
      const raw = JSON.stringify({
        version: 7,
        files: {},
        repositories: { "/repo/.git": { [key]: "disabled" } },
      });
      expectRejection(raw, () => ({ _tag: "ToggleStateMalformed", entry: key }));
    },
  );

  test.each([-100_000, 0, 3])(
    "treats integer version %i as empty despite an irrelevant body",
    (version) => {
      using w = workspace();
      const raw = JSON.stringify({ version, resources: 5, overrides: { relative: null } });
      const path = writeFile(join(w.agentDir, "pi-skills.json"), raw);
      expect(Result.getOrThrow(new ToggleStateFile(path).load())).toStrictEqual({
        files: new Map(),
        repositories: new Map(),
      });
      expect(readFileSync(path, "utf8")).toBe(raw);
    },
  );

  test.each([
    [7.5, { ...good, version: 7.5 }],
    [8, { ...good, version: 8 }],
    [9, { version: 9, overrides: {} }],
    [100_000, { version: 100_000 }],
  ] as const)("reports version %s as too new without rescuing it from legacy", (version, body) => {
    expectRejection(JSON.stringify(body), (path) => ({
      _tag: "ToggleStateTooNew",
      version,
      message: `pi-skills state at ${path} is from a newer pi-skills (version ${version}; this reads up to 7). Update pi-skills, or remove the file to reset toggles.`,
    }));
  });

  test.each([
    ...[-3.5, 3.5, 6.5, "7", "4", null, true, [], {}].map((version) =>
      JSON.stringify({ ...good, version }),
    ),
    "null",
    "5",
    '"x"',
    "true",
    "[]",
    "{}",
    JSON.stringify(oldDocument(4.5, { "/valid": { enabled: true } })),
    '{"version":6}',
  ])("reports malformed structure for %s", (raw) => {
    expectRejection(raw, (path) => ({
      _tag: "ToggleStateMalformed",
      entry: undefined,
      message: `pi-skills state at ${path} does not have the expected structure. Fix the file, or remove it to reset all toggles.`,
    }));
  });

  test.each(malformedLegacy)(
    "rejects all of version %i with invalid %s",
    (_, _label, body, entry) => {
      expectRejection(JSON.stringify(body), () => ({ _tag: "ToggleStateMalformed", entry }));
    },
  );

  test.each(
    oldVersions.flatMap(
      (v) =>
        [
          [v, "empty", false],
          [v, "mixed", true],
        ] as const,
    ),
  )("migrates version %i with %s choices only when a choice is saved", (version, _, mixed) => {
    expectMigration(version, mixed);
  });

  test.each([
    ["plain key", "/skill", "/skill"],
    [
      "unsafe key",
      "/skill\u001b\u202e https://example.invalid/private",
      String.raw`/skill\u001b\u202e [URL omitted]`,
    ],
    ["512-unit key", `/${"x".repeat(511)}`, `/${"x".repeat(511)}`],
    ["513-unit key", `/${"x".repeat(512)}`, `/${"x".repeat(508)}...`],
  ])("provides exact advice for an invalid choice at a %s", (_, entry, shown) => {
    expectRejection(JSON.stringify({ ...good, files: { [entry]: "sometimes" } }), (path) => ({
      _tag: "ToggleStateMalformed",
      entry,
      message: `pi-skills state at ${path} has an invalid entry for ${shown}. Fix or remove that entry, or remove the file to reset all toggles.`,
    }));
  });
});
