import { text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.ts";
import { instructionHeading } from "../instruction-heading.ts";

describe("Malformed instruction markup", () => {
  test("returns only trimmed printable titles distinct from the filename", () => {
    assertHegel(propertySettings(60), (tc) => {
      const content = tc.draw(
        text({ maxSize: 60, alphabet: "#=- \t\r\n`~<!>ab.mdreREADM\u0001\u001B\u007F" }),
      );
      const heading = instructionHeading(content, "/repo/README.md");
      expect(heading).toBe(heading.trim());
      expect(heading).not.toMatch(/\p{Cc}/u);
      expect(heading.toLowerCase()).not.toBe("readme.md");
    });
  });
});
