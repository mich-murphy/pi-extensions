import { Hegel } from "@hegeldev/hegel";
import { arrays, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { propertySettings } from "../../../test-support/hegel-settings";
import { inspectBashCommand } from "../output-safety";

const WRAPPERS = [
  "command -p --",

  "env --ignore-environment --",
  "env -u cat",
  "env --unset=cat",
  "env --unset cat -- X=1",

  "sudo -n -u cat",
  "sudo -g cat --",
  "sudo -E -H --",
  "/bin/env -i",

  "exec -a cat --",
  "exec -c -l",
];

const DISCOVERY = ['"$(which node)"', '"$(command -v node)"', "`which node`"];

const UNSUPPORTED = ["env -S"];

describe("explicit executable wrapper semantics", () => {
  test.each(WRAPPERS)("blocks supported wrapper: %s", (wrapper) => {
    expect(inspectBashCommand(`${wrapper} cat "$(which node)"`)).toBeDefined();
  });

  test.each(UNSUPPORTED)("does not guess through modes or unknown syntax: %s", (wrapper) => {
    expect(inspectBashCommand(`${wrapper} cat "$(which node)"`)).toBeUndefined();
  });

  test.each(['cat "$(command -V node)"'])(
    "option values and lookup modes are not executable cat: %s",
    (source) => {
      expect(inspectBashCommand(source)).toBeUndefined();
    },
  );

  test.each(['cat "$(env -i command -v node)"', 'cat "$(command -p -v node)"'])(
    "preserves discovery and independently executable substitutions: %s",
    (source) => {
      expect(inspectBashCommand(source)).toBeDefined();
    },
  );

  test.each(["time -p ! env -i", "time -p X=1 command -- env -i"])(
    "reserved shell time preserves prefixes: %s",
    (prefix) => {
      expect(inspectBashCommand(`${prefix} cat "$(which node)"`)).toBeDefined();
      expect(inspectBashCommand(`${prefix} cat notes.txt`)).toBeUndefined();
      expect(inspectBashCommand(`printf '%s' '${prefix} cat "$(which node)"'`)).toBeUndefined();
      expect(inspectBashCommand(`cat <<'EOF'\n${prefix} cat "$(which node)"\nEOF`)).toBeUndefined();
    },
  );

  test.each([
    String.raw`ti\me -p X="1"`,

    "time -p command -- time X=1",
  ])("nonreserved time and unknown options do not promote shell prefixes: %s", (prefix) => {
    expect(inspectBashCommand(`${prefix} cat "$(which node)"`)).toBeUndefined();
  });

  test("bounded nested wrappers retain positive and negative oracles", () => {
    new Hegel((tc) => {
      const wrappers = tc.draw(
        arrays(sampledFrom(["env -i", "/usr/bin/env --", "nohup --"]), {
          minSize: 1,
          maxSize: 3,
        }),
      );

      const prefix = wrappers.join(tc.draw(sampledFrom([" ", "\t", "  "])));
      const discovery = tc.draw(sampledFrom(DISCOVERY));
      expect(inspectBashCommand(`${prefix} cat ${discovery}`)).toBeDefined();
      expect(inspectBashCommand(`${prefix} cat notes.txt`)).toBeUndefined();
      expect(inspectBashCommand(`${prefix} printf '%s' ${discovery}`)).toBeUndefined();
      expect(inspectBashCommand(`cat <<'DOC'\n${prefix} cat ${discovery}\nDOC`)).toBeUndefined();
    })
      .settings(propertySettings(200))
      .runSync();
  });
});
