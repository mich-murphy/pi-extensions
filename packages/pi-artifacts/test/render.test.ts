import { describe, expect, test } from "vitest";
import { canRender, render } from "../render.ts";

const MERMAID_URL = "/live/assets/mermaid.js";

function page(path: string, text: string, rendered: ReadonlyArray<string> = []): string {
  return (
    render({ path, text, rendered: new Set(rendered), mermaidUrl: MERMAID_URL })?.html ??
    "not rendered"
  );
}

describe("rendering files as pages", () => {
  test("takes the title from the first heading, without its formatting", () => {
    const result = render({
      path: "docs/a.md",
      text: "# The **big** `plan`\n\n## Next\n",
      rendered: new Set(),
      mermaidUrl: MERMAID_URL,
    });

    expect(result?.title).toBe("The big plan");
    expect(result?.html).toContain('<h2 id="next">Next</h2>');
  });

  test("points links at rendered pages and leaves other links alone", () => {
    const html = page(
      "docs/index.md",
      "[a](b%20c.md#part) [b](../top.csv) [c](image.png) [d](https://example.com/x.md)",
      ["docs/b c.md", "top.csv"],
    );

    expect(html).toContain('href="b%20c.md.html#part"');
    expect(html).toContain('href="../top.csv.html"');
    expect(html).toContain('href="image.png"');
    expect(html).toContain('href="https://example.com/x.md"');
  });

  test("loads Mermaid only for pages with a diagram", () => {
    const diagram = page("a.md", "```mermaid\nflowchart TD\n  a[<b>] --> c\n```\n");

    expect(diagram).toContain('<pre class="mermaid">flowchart TD\n  a[&lt;b&gt;] --&gt; c</pre>');
    expect(diagram).toContain(`<script src="${MERMAID_URL}">`);
    expect(page("a.mmd", "flowchart TD")).toContain(MERMAID_URL);
    expect(page("a.md", "```js\n1\n```\n")).not.toContain(MERMAID_URL);
  });

  test("shows CSV and TSV as escaped tables", () => {
    expect(page("a.csv", '\uFEFFname,note\nx,"<script>1</script>, ok"\n')).toContain(
      "<tr><th>name</th><th>note</th></tr></thead><tbody><tr><td>x</td><td>&lt;script&gt;1&lt;/script&gt;, ok</td></tr>",
    );
    expect(page("a.tsv", "a\tb\n1\t2\n")).toContain("<td>1</td><td>2</td>");
  });

  test("says when a table is cut short", () => {
    expect(page("a.csv", `n\n${"1\n".repeat(5001)}`)).toContain(
      "Showing the first 5000 of 5001 rows",
    );
  });

  test("formats JSON without changing its numbers or strings", () => {
    const html = page(
      "a.json",
      String.raw`{"id":12345678901234567890,"s":"a, {b}: \"c\"","e":[],"n":[1.0]}`,
    );

    expect(html).toContain(
      [
        "<pre>{",
        "  &quot;id&quot;: 12345678901234567890,",
        String.raw`  &quot;s&quot;: &quot;a, {b}: \&quot;c\&quot;&quot;,`,
        "  &quot;e&quot;: [],",
        "  &quot;n&quot;: [",
        "    1.0",
        "  ]",
        "}</pre>",
      ].join("\n"),
    );
  });

  test("formats each line of JSON Lines", () => {
    expect(page("a.jsonl", '{"a":1}\n\n[]\n')).toContain(
      "<pre>{\n  &quot;a&quot;: 1\n}</pre><pre>[]</pre>",
    );
  });

  test("does not render content that fails to parse", () => {
    expect(page("a.json", "{nope")).toBe("not rendered");
    expect(page("a.txt", "text")).toBe("not rendered");
  });

  test("recognises extensions in any case", () => {
    expect(["A.MD", "a.CSV", "a.html", "a.png"].map((path) => canRender(path))).toStrictEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});
