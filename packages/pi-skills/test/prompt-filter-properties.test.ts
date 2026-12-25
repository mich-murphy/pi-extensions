import assert from "node:assert/strict";
import type { BuildSystemPromptOptions, Skill } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, text as textGen } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { hideResources } from "../prompt-filter";
import { assertProperty } from "./hegel-property";

const text = textGen({ alphabet: "ab \n<>&\"'", maxSize: 10 });

function skillAt(index: number, description: string): Skill {
  const filePath = `/s/${index}/SKILL.md`;

  return {
    name: `skill${index}`,
    description,
    filePath,
    baseDir: `/s/${index}`,
    sourceInfo: { path: filePath, source: "local", scope: "user", origin: "top-level" },
    disableModelInvocation: false,
  };
}

function assertHidden(tc: TestCase): void {
  const files = tc
    .draw(arrays(text, { maxSize: 4 }))
    .map((content, index) => ({ path: `/work/${index}/AGENTS.md`, content }));
  const skills = tc
    .draw(arrays(text, { maxSize: 4 }))
    .map((description, index) => skillAt(index, description));
  const paths = [...files.map(({ path }) => path), ...skills.map(({ filePath }) => filePath)];
  const hidden = new Set(paths.filter(() => tc.draw(booleans())));
  const options: BuildSystemPromptOptions = {
    cwd: "/work",
    sections: {},
    contextFiles: [...files],
    skills: [...skills],
  };

  hideResources(options, (path) => hidden.has(path));

  assert.deepEqual(
    options.contextFiles,
    files.filter(({ path }) => !hidden.has(path)),
  );
  assert.deepEqual(
    options.skills,
    skills.filter(({ filePath }) => !hidden.has(filePath)),
  );
}

describe("prompt-filter properties", () => {
  test("removes hidden resources and keeps the rest in order", () => {
    assertProperty(
      "prompt-filter",
      "removes hidden resources and keeps the rest in order",
      assertHidden,
    );
  });
});
