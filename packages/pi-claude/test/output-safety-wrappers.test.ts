import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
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

const wrapperFamilies = {
  command: ["command -p --", "command --"],
  env: ["env --unset cat -- FIXTURE=1", "env -i --unset=cat FIXTURE=1"],
  sudo: ["sudo -n -u cat --", "sudo -g cat -H --"],
  exec: ["exec -a cat --", "exec -c -l --"],
  nohup: ["nohup", "nohup --"],
  time: ["time --", "time -p --"],
};
type WrapperFamily = keyof typeof wrapperFamilies;
const wrapperLabels = Object.keys(wrapperFamilies).filter((name): name is WrapperFamily =>
  Object.hasOwn(wrapperFamilies, name),
);

function checkWrapperChain(tc: TestCase, hit: (label: WrapperFamily) => void) {
  const family = tc.draw(sampledFrom(wrapperLabels), "inner wrapper family");
  const wrapper = tc.draw(sampledFrom(wrapperFamilies[family]), "inner option form");
  const outer = tc.draw(
    arrays(sampledFrom(["command --", "env -i", "nohup --", "time -p"]), {
      minSize: 1,
      maxSize: 4,
    }),
    "outer wrapper chain",
  );
  const middle = tc.draw(
    sampledFrom(["", "exec -a cat --", "env -u cat --"]),
    "transparent intermediate wrapper",
  );
  const opaque = tc.draw(sampledFrom(["command -V", "env -S", "sudo -l"]), "opaque mode");
  const space = tc.draw(sampledFrom([" ", "\t", "  "]), "word separator");
  const marker = tc.draw(sampledFrom(["__pi_fixture_x", "__pi_fixture_y"]), "lookup token");
  const prefix = [...outer, wrapper, middle].filter(Boolean).join(space);
  const operand = `"$(command -v ${marker})"`;
  const source = `${prefix} cat ${operand}`;
  tc.note(source);
  expect(inspectBashCommand(source)).toBeDefined();
  expect(inspectBashCommand(`${prefix} ${opaque} cat ${operand}`)).toBeUndefined();
  expect(inspectBashCommand(`${prefix} printf '%s' ${operand}`)).toBeUndefined();
  expect(inspectBashCommand(`printf '%s' '${source}'`)).toBeUndefined();
  hit(family);
}

describe("composition of wrapper options", () => {
  test("consumes option operands and -- at the right level of a nested chain", async () => {
    await reachRun(propertySettings(), wrapperLabels, checkWrapperChain);
  });
});
